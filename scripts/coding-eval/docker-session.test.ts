import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, chmod, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDockerCodingFactory } from './docker-session.js';
import { openCodingExecution } from '../../apps/desktop/src/main/coding/execution-task.js';
import { prepareWorkspaceSnapshot } from '../../apps/desktop/src/main/coding/workspace-snapshot.js';
import { buildCodingChangeSet } from '../../apps/desktop/src/main/coding/change-set.js';

const host = process.env.CODING_DOCKER_HOST ?? process.env.DOCKER_HOST ?? 'unix:///var/run/docker.sock';
const factory = createDockerCodingFactory({ image: 'deepfield-coding-eval-fixture:local', dockerHost: host });
const run = promisify(execFile);
const docker = (...args: string[]) => run('docker', args, { env: { PATH: process.env.PATH, DOCKER_HOST: host }, maxBuffer: 4 * 1024 * 1024 });

it('rejects oversized complete source and unsafe paths during preparation, before Docker dispatch', async () => {
  const prepare = (files: { path: string; contentBase64: string }[]) => factory.prepare({ files }, new AbortController().signal);
  await expect(prepare(Array.from({ length: 1001 }, (_, index) => ({ path: `file-${index}`, contentBase64: '' })))).rejects.toMatchObject({ message: 'artifact_capacity', receipt: { stop: 'stopped', started: false } });
  await expect(prepare([{ path: 'file', contentBase64: Buffer.alloc(1024 * 1024 + 1).toString('base64') }])).rejects.toThrow('artifact_capacity');
  await expect(prepare([{ path: '../outside', contentBase64: '' }])).rejects.toThrow('artifact_manifest');
  await expect(prepare([{ path: '.git/config', contentBase64: '' }])).rejects.toThrow('execution_import_invalid');
});

describe.skipIf(process.env.CODING_DOCKER_INTEGRATION !== '1')('real isolated Docker execution (no LLM)', () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'coding-docker-real-'));
    const content = Buffer.from('def answer():\n    return 1\n').toString('base64');
    const keep = Buffer.from('unchanged\n').toString('base64');
    const dockerfile = `FROM swebench/sweb.eval.x86_64.sympy_1776_sympy-20590:latest\nUSER root\nRUN rm -rf /testbed && mkdir /testbed && /usr/bin/python3 -I -c 'from pathlib import Path; import base64; Path("/testbed/calc.py").write_bytes(base64.b64decode("${content}")); Path("/testbed/keep.txt").write_bytes(base64.b64decode("${keep}"))' && chmod 755 /testbed/calc.py && cd /testbed && git init && git -c user.name=fixture -c user.email=fixture@example.invalid add . && git -c user.name=fixture -c user.email=fixture@example.invalid commit -m baseline\n`;
    await new Promise<void>((resolve, reject) => {
      const child = spawn('docker', ['build', '--platform=linux/amd64', '--network=none', '--pull=false', '-t', 'deepfield-coding-eval-fixture:local', '-'], { env: { PATH: process.env.PATH, DOCKER_HOST: host }, stdio: ['pipe', 'pipe', 'pipe'] });
      let diagnostic = ''; child.stdout.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4000); }); child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4000); });
      child.on('error', reject); child.on('close', code => code === 0 ? resolve() : reject(new Error(diagnostic))); child.stdin.end(dockerfile);
    });
  }, 120_000);
  afterAll(async () => {
    async function writable(path: string) {
      await chmod(path, 0o700);
      for (const item of await readdir(path, { withFileTypes: true })) if (item.isDirectory()) await writable(join(path, item.name));
    }
    if (root) { await writable(root); await rm(root, { recursive: true, force: true }); }
  });
  async function session(deadlineMs?: number) {
    const directory = await mkdtemp(join(root, 'task-')), source = join(directory, 'source'), storage = join(directory, 'private');
    await mkdir(source); await mkdir(storage);
    await writeFile(join(source, 'calc.py'), 'def answer():\n    return 1\n'); await chmod(join(source, 'calc.py'), 0o755); await writeFile(join(source, 'keep.txt'), 'unchanged\n');
    const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    const controller = new AbortController();
    const task = await openCodingExecution({ snapshot, signal: controller.signal, factory, runtime: { executable: '/must-not-launch', runtimeRoot: '/unused', kernel: '/unused', supervisor: '/unused', storage, ...(deadlineMs ? { deadlineMs } : {}) } });
    return { task, snapshot, source, controller };
  }
  it('edits, executes real assertions, kills detached writers, confirms stop and freezes the full tree with immutable baseline', async () => {
    const { task, snapshot, source } = await session();
    try {
      const value = await task.read('calc.py');
      await task.write('edit', 'calc.py', 'def answer():\n    return 42\n', value.version);
      const mode = await task.exec('preserved-mode', 'test "$(stat -c %a calc.py)" = 755 && test "$(stat -c %a keep.txt)" = 644', 5);
      expect(mode, JSON.stringify(mode)).toMatchObject({ exitCode: 0 });
      const command = 'python -c "from calc import answer; assert answer() == 42; print(\'verified-42\')"; setsid sh -c \'sleep 1; echo polluted > keep.txt\' >/dev/null 2>&1 &';
      const result = await task.exec('verify', command, 5);
      expect(result).toMatchObject({ exitCode: 0, timedOut: false }); expect('output' in result && result.output).toContain('verified-42');
      const protection = await task.exec('git', 'test "$(id -u)" = 1000 && git status --short && git show HEAD:calc.py && ! touch .git/forbidden && ! touch /etc/forbidden', 5);
      expect(protection, JSON.stringify(protection)).toMatchObject({ exitCode: 0 });
      expect('output' in protection && protection.output).toContain('return 1');
      await task.close();
      expect(task.terminal).toMatchObject({ status: 'completed', stop: 'stopped' });
      const changes = await buildCodingChangeSet(snapshot, task.terminal!);
      expect(changes.changes.map(change => [change.path, change.after])).toEqual([['calc.py', 'def answer():\n    return 42\n']]);
      expect(task.terminal!.artifact!.files.map(file => file.path)).toEqual(['calc.py', 'keep.txt']);
      expect(await readFile(join(source, 'calc.py'), 'utf8')).toBe('def answer():\n    return 1\n');
      expect(await readFile(join(source, 'keep.txt'), 'utf8')).toBe('unchanged\n');
      expect((await docker('ps', '-a', '--filter', `name=deepfield-eval-${task.taskId}`, '--format', '{{.ID}}')).stdout.trim()).toBe('');
    } finally { await task.cancel(); }
  }, 120_000);
  it.each(['chmod 644 calc.py', 'chmod 755 keep.txt'])('rejects explicit executable-mode changes: %s', async command => {
    const { task, snapshot, source } = await session();
    try {
      expect(await task.exec('change-mode', command, 5)).toMatchObject({ exitCode: 0 });
      await task.close();
      expect(task.terminal).toMatchObject({ status: 'failed', stop: 'stopped', error: expect.stringContaining('execution_mode_changed') });
      expect(task.terminal!.artifact).toBeUndefined();
      await expect(buildCodingChangeSet(snapshot, task.terminal!)).rejects.toThrow('candidate_not_frozen');
      expect((await stat(join(source, 'calc.py'))).mode & 0o777).toBe(0o755);
      expect((await stat(join(source, 'keep.txt'))).mode & 0o777).toBe(0o644);
    } finally { await task.cancel(); }
  }, 120_000);
  it('cancels an executing detached writer with a trusted stopped receipt and no candidate', async () => {
    const { task, snapshot } = await session();
    const operation = task.exec('long', "setsid sh -c 'while true; do echo pollution >> keep.txt; sleep .05; done' >/dev/null 2>&1 & echo ready > ready.txt; sleep 20", 30);
    const rejected = operation.catch(error => error);
    const worker = `deepfield-eval-${task.taskId}-worker`;
    try {
      let ready = false;
      for (let index = 0; index < 60 && !ready; index++) {
        try { await docker('exec', '--user', '1000:1000', worker, 'test', '-f', '/testbed/ready.txt'); ready = true; }
        catch { await new Promise(resolve => setTimeout(resolve, 50)); }
      }
      expect(ready).toBe(true);
      expect(await task.cancel()).toEqual({ stop: 'stopped' }); await rejected;
      expect(task.terminal).toMatchObject({ status: 'cancelled', stop: 'stopped' });
      expect(task.terminal!.artifact).toBeUndefined();
      const result = JSON.parse(await readFile(join(snapshot.storagePath, 'execution-result.json'), 'utf8'));
      expect(result.artifact).toBeUndefined();
      expect(await readdir(task.terminal!.storagePath)).not.toContain('manifest.json');
      await expect(buildCodingChangeSet(snapshot, task.terminal!)).rejects.toThrow('candidate_not_frozen');
      expect((await docker('ps', '-a', '--filter', `name=deepfield-eval-${task.taskId}`, '--format', '{{.ID}}')).stdout.trim()).toBe('');
    } finally { await task.cancel(); }
  }, 120_000);
  it('fails an owner deadline with trusted stopped evidence and no candidate', async () => {
    const { task } = await session(300);
    try {
      await expect(task.exec('deadline', 'echo changed > keep.txt; sleep 5', 10)).rejects.toThrow();
      await task.close();
      expect(task.terminal).toMatchObject({ status: 'failed', stop: 'stopped' });
      expect(task.terminal!.artifact).toBeUndefined();
      expect((await docker('ps', '-a', '--filter', `name=deepfield-eval-${task.taskId}`, '--format', '{{.ID}}')).stdout.trim()).toBe('');
    } finally { await task.cancel(); }
  }, 120_000);
  it('bounds command output and timeout and rejects a command above 30 seconds', async () => {
    const { task } = await session();
    try {
      await expect(task.exec('oversize-time', 'true', 31)).rejects.toMatchObject({ code: 'execution_command_limit' });
      expect(await task.exec('bounded', 'python -c "print(\'x\' * 100000)"; sleep 5', .3)).toMatchObject({ timedOut: true, truncated: true, retainedBytes: 65536 });
      await task.cancel(); expect(task.terminal).toMatchObject({ stop: 'stopped', status: 'cancelled' });
    } finally { await task.cancel(); }
  }, 120_000);
  it('stops a detached late writer whose legitimate process name contains a fake zombie state', async () => {
    const { task } = await session();
    try {
      const program = 'import ctypes,time; from pathlib import Path; assert ctypes.CDLL(None).prctl(15,b"x) Z",0,0,0)==0; Path("named-ready").touch(); time.sleep(.5); Path("keep.txt").write_text("late pollution\\n")';
      const result = await task.exec('named-writer', `python -c '${program}' >/dev/null 2>&1 & while [ ! -f named-ready ]; do sleep .01; done`, 5);
      expect(result).toMatchObject({ exitCode: 0, timedOut: false });
      // Leave the worker alive beyond the malicious write deadline. Closing the
      // container immediately would hide a missed per-command stop boundary.
      await new Promise(resolve => setTimeout(resolve, 750));
      expect((await task.read('keep.txt')).text).toBe('unchanged\n');
    } finally { await task.cancel(); }
  }, 120_000);
  it('reaps background children across repeated commands instead of accumulating zombies against the PID limit', async () => {
    const { task } = await session();
    const worker = `deepfield-eval-${task.taskId}-worker`;
    const probe = `import json
from pathlib import Path
found = []
for p in Path('/proc').iterdir():
    if p.name.isdigit():
        try:
            if p.stat().st_uid == 1000 and (p/'stat').read_text().rsplit(') ', 1)[1].split()[0] == 'Z':
                found.append(p.name)
        except FileNotFoundError:
            pass
print(json.dumps(found))`;
    try {
      for (let index = 0; index < 6; index++) expect(await task.exec(`background-${index}`, 'sleep 20 & sleep .05', 5)).toMatchObject({ exitCode: 0 });
      let zombies: string[] = [];
      for (let index = 0; index < 20; index++) {
        zombies = JSON.parse((await docker('exec', '--user', '0:0', worker, '/usr/bin/python3', '-I', '-S', '-c', probe)).stdout) as string[];
        if (!zombies.length) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      expect(zombies).toEqual([]);
      expect(await task.exec('after-reaping', 'echo still-usable', 5)).toMatchObject({ exitCode: 0, output: 'still-usable\n' });
    } finally { await task.cancel(); }
  }, 120_000);
});
