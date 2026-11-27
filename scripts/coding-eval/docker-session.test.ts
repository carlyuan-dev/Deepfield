import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, chmod, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDockerCodingFactory, DOCKER_CODING_ENVIRONMENT } from './docker-session.js';
import { openCodingExecution } from '../../apps/desktop/src/main/coding/execution-task.js';
import { prepareWorkspaceSnapshot } from '../../apps/desktop/src/main/coding/workspace-snapshot.js';
import { buildCodingChangeSet } from '../../apps/desktop/src/main/coding/change-set.js';
import { mergeWorkspaceCheckpoints, workspaceDigest } from '../../apps/desktop/src/main/execution/workspace-checkpoint.js';
import { WorkspaceContentStore } from '../../apps/desktop/src/main/execution/workspace-content-store.js';
import { createReadStream } from 'node:fs';
import { EXECUTION_MAX_BYTES, EXECUTION_MAX_FILE, EXECUTION_MAX_FILES } from '../../apps/desktop/src/main/execution/limits.js';
import { createHash } from 'node:crypto';
import { createWorkspaceManifest } from '../../apps/desktop/src/main/execution/workspace-transfer.js';
import { prepareCodingImage } from './prepare-image.js';

const host = process.env.CODING_DOCKER_HOST ?? process.env.DOCKER_HOST ?? 'unix:///var/run/docker.sock';
const factory = createDockerCodingFactory({ image: 'deepfield-coding-eval-fixture:local', dockerHost: host });
const run = promisify(execFile);
const docker = (...args: string[]) => run('docker', args, { env: { PATH: process.env.PATH, DOCKER_HOST: host }, maxBuffer: 4 * 1024 * 1024 });

it('advertises streaming and preflights metadata without reading source bodies or launching Docker', async () => {
  const backend = createDockerCodingFactory({ image: 'unused', dockerHost: 'unused', docker: '/must-not-launch' });
  expect(backend.supportsWorkspaceStreaming).toBe(true); expect(backend.childRuntime).toBeTypeOf('function');
  const manifest = createWorkspaceManifest([{ path: 'file', kind: 'file', bytes: 1, mode: 0o644, sha256: createHash('sha256').update('x').digest('hex') }]);
  const request = { files: [], workspaceSource: { manifest, async *read(): AsyncGenerator<Uint8Array> { throw new Error('preflight must not read body'); } } };
  expect(await backend.prepare(request, new AbortController().signal)).toBe(request);
  await expect(backend.prepare({ ...request, workspaceSource: { ...request.workspaceSource, manifest: { ...manifest, digest: '0'.repeat(64) } } }, new AbortController().signal)).rejects.toMatchObject({ message: 'workspace_manifest_changed', receipt: { stop: 'stopped', started: false } });
});

it('rejects runtime environment overrides of execution controls before launching Docker', () => {
  for (const key of ['HOME', 'PATH', 'TMPDIR', 'GIT_CONFIG_COUNT', 'PYTHONPATH', 'LD_PRELOAD', 'BASH_ENV']) {
    expect(() => createDockerCodingFactory({ image: 'unused', dockerHost: 'unused', runtimeEnvironment: { [key]: '/untrusted' } })).toThrow('evaluation_environment_invalid');
  }
  expect(() => createDockerCodingFactory({ image: 'unused', dockerHost: 'unused', runtimeEnvironment: { CACHE: 'bad\0value' } })).toThrow('evaluation_environment_invalid');
});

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
    const dockerfile = `FROM swebench/sweb.eval.x86_64.sympy_1776_sympy-20590:latest\nUSER root\nRUN mkdir -p /opt/deepfield-eval-runtime && printf seeded > /opt/deepfield-eval-runtime/public.txt\nRUN rm -rf /testbed && mkdir /testbed && /usr/bin/python3 -I -c 'from pathlib import Path; import base64; Path("/testbed/calc.py").write_bytes(base64.b64decode("${content}")); Path("/testbed/keep.txt").write_bytes(base64.b64decode("${keep}"))' && chmod 755 /testbed/calc.py && cd /testbed && git init && git -c user.name=fixture -c user.email=fixture@example.invalid add . && git -c user.name=fixture -c user.email=fixture@example.invalid commit -m baseline\n`;
    await new Promise<void>((resolve, reject) => {
      const child = spawn('docker', ['build', '--platform=linux/amd64', '--network=none', '--pull=false', '-t', 'deepfield-coding-eval-fixture:local', '-'], { env: { PATH: process.env.PATH, DOCKER_HOST: host }, stdio: ['pipe', 'pipe', 'pipe'] });
      let diagnostic = ''; child.stdout.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4000); }); child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4000); });
      child.on('error', reject); child.on('close', code => code === 0 ? resolve() : reject(new Error(diagnostic))); child.stdin.end(dockerfile);
    });
    const baseCommit = (await docker('run', '--rm', '--network=none', '--entrypoint', 'git', 'deepfield-coding-eval-fixture:local', '-C', '/testbed', 'rev-parse', 'HEAD')).stdout.trim();
    const prepared = await prepareCodingImage({ officialImage: 'deepfield-coding-eval-fixture:local', baseCommit, storage: join(root, 'prepared'), dockerHost: host });
    await docker('image', 'tag', prepared.agentImageId, 'deepfield-coding-eval-fixture:local');
    await docker('image', 'rm', prepared.agentImageTag);
  }, 120_000);
  afterAll(async () => {
    async function writable(path: string) {
      await chmod(path, 0o700);
      for (const item of await readdir(path, { withFileTypes: true })) if (item.isDirectory()) await writable(join(path, item.name));
    }
    if (root) { await writable(root); await rm(root, { recursive: true, force: true }); }
  });
  async function session(deadlineMs?: number, beforeSnapshot?: (source: string) => Promise<void>, backend = factory) {
    const directory = await mkdtemp(join(root, 'task-')), source = join(directory, 'source'), storage = join(directory, 'private');
    await mkdir(source); await mkdir(storage);
    await writeFile(join(source, 'calc.py'), 'def answer():\n    return 1\n'); await chmod(join(source, 'calc.py'), 0o755); await writeFile(join(source, 'keep.txt'), 'unchanged\n');
    await beforeSnapshot?.(source);
    const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    const controller = new AbortController();
    const task = await openCodingExecution({ snapshot, signal: controller.signal, factory: backend, runtime: { executable: '/must-not-launch', runtimeRoot: '/unused', kernel: '/unused', supervisor: '/unused', storage, ...(deadlineMs ? { deadlineMs } : {}) } });
    return { task, snapshot, source, controller };
  }
  async function linkSession() {
    const name = 'deepfield-coding-links-fixture:local';
    await new Promise<void>((resolve, reject) => {
      const child = spawn('docker', ['build', '--platform=linux/amd64', '--network=none', '--pull=false', '-t', name, '-'], { env: { PATH: process.env.PATH, DOCKER_HOST: host }, stdio: ['pipe', 'pipe', 'pipe'] });
      let output = ''; child.stdout.on('data', c => { output = (output + c).slice(-4000); }); child.stderr.on('data', c => { output = (output + c).slice(-4000); });
      child.on('error', reject); child.on('close', code => code === 0 ? resolve() : reject(new Error(output)));
      child.stdin.end('FROM deepfield-coding-eval-fixture:local\nRUN mkdir -p /testbed/pkg && printf old > /testbed/pkg/value.txt && ln -s pkg/value.txt /testbed/alias && ln -s pkg /testbed/tree && cd /testbed && git add . && git -c user.name=fixture -c user.email=fixture@example.invalid commit -m links\n');
    });
    return session(undefined, async source => {
      await mkdir(join(source, 'pkg')); await writeFile(join(source, 'pkg/value.txt'), 'old');
      await symlink('pkg/value.txt', join(source, 'alias')); await symlink('pkg', join(source, 'tree'));
    }, createDockerCodingFactory({ image: name, dockerHost: host }));
  }
  it('does not publish a candidate when the original deadline expires during export', async () => {
    const { task } = await session(2000);
    const receive = WorkspaceContentStore.prototype.withWriteReservation;
    let exportStarted = false;
    let exportAborted = false;
    // Simulate slow host storage while keeping the real transfer and byte checks.
    const delayed = vi.spyOn(WorkspaceContentStore.prototype, 'withWriteReservation').mockImplementation(function (this: WorkspaceContentStore, bytes, work, signal, authorization) {
      return receive.call(this, bytes, async put => {
        exportStarted = true;
        await new Promise(resolve => setTimeout(resolve, 2500));
        exportAborted = signal?.aborted === true;
        return work(put);
      }, signal, authorization);
    });
    try {
      await task.close();
      expect(exportStarted).toBe(true);
      expect(exportAborted).toBe(true);
      expect(task.terminal).toMatchObject({ status: 'failed', stop: 'stopped', error: 'execution_deadline' });
      expect(task.terminal!.artifact).toBeUndefined();
      const receipt = JSON.parse(await readFile(join(task.terminal!.storagePath, 'receipt.json'), 'utf8'));
      for (const id of [receipt.workerId, receipt.keeperId]) await expect(docker('inspect', id)).rejects.toThrow();
    } finally { delayed.mockRestore(); await task.cancel(); }
  }, 30_000);
  it('preserves baseline links through child edits, integration and candidate export', async () => {
    const { task, snapshot } = await linkSession();
    let child: Awaited<ReturnType<typeof task.openChild>> | undefined;
    try {
      expect(await task.list('.')).toEqual(expect.arrayContaining([{ path: 'alias', kind: 'symlink', bytes: 0, target: 'pkg/value.txt' }]));
      const base = await task.checkpoint(); child = await task.openChild(base, new AbortController().signal);
      const value = await child.read('pkg/value.txt'); await child.write('edit-target', 'pkg/value.txt', 'new', value.version);
      expect(await child.exec('read-alias', 'test "$(cat alias)" = new && test "$(cat tree/value.txt)" = new', 3)).toMatchObject({ exitCode: 0 });
      expect(await task.exec('parent-isolated', 'test "$(cat alias)" = old', 3)).toMatchObject({ exitCode: 0 });
      const next = await child.checkpoint(), current = await task.checkpoint();
      expect(await task.integrate('merge-target', current, mergeWorkspaceCheckpoints(base, next, current))).toMatchObject({ outcome: 'committed' });
      await child.cancel(); await task.close();
      expect(task.terminal).toMatchObject({ status: 'completed', stop: 'stopped' });
      expect((await buildCodingChangeSet(snapshot, task.terminal!)).changes.map(row => row.path)).toEqual(['pkg/value.txt']);
      expect(task.terminal!.artifact!.workspace!.entries.filter(row => row.kind === 'symlink')).toHaveLength(2);
    } finally { await child?.cancel(); await task.cancel(); }
  }, 120_000);
  it('rejects a baseline link retarget after a command instead of publishing a candidate', async () => {
    const { task } = await linkSession();
    try {
      await task.exec('retarget', 'rm alias && ln -s keep.txt alias', 3);
      await task.close();
      expect(task.terminal?.status).toBe('failed'); expect(task.terminal?.artifact).toBeUndefined();
    } finally { await task.cancel(); }
  }, 120_000);
  it('preserves pipeline failures and explicit shell recovery without poisoning the session', async () => {
    const { task, source } = await session();
    try {
      const cases = [
        { command: "(printf 'diagnostic\\n'; exit 7) | tail -1", code: 7, output: 'diagnostic\n' },
        { command: "printf 'verified\\n' | cat", code: 0, output: 'verified\n' },
        { command: "(exit 7) | cat || printf recovered", code: 0, output: 'recovered' },
        { command: "printf 'failed is ordinary data'", code: 0, output: 'failed is ordinary data' },
        { command: "(exit 7) | cat; printf subsequent", code: 0, output: 'subsequent' },
        { command: 'yes diagnostic | head -1', code: 141, output: 'diagnostic\n' },
      ];
      for (const [index, test] of cases.entries()) {
        expect(await task.exec(`pipeline-${index}`, test.command, 5)).toMatchObject({ exitCode: test.code, output: test.output, timedOut: false });
      }
      expect(await task.exec('after-pipelines', 'printf still-usable', 5)).toMatchObject({ exitCode: 0, output: 'still-usable' });
      await task.close();
      expect(task.terminal).toMatchObject({ status: 'completed', stop: 'stopped' });
      expect(await readFile(join(source, 'calc.py'), 'utf8')).toBe('def answer():\n    return 1\n');
    } finally { await task.cancel(); }
  }, 120_000);
  it('rejects an image baseline permission mismatch before a worker is launched', async () => {
    await expect(session(undefined, source => chmod(join(source, 'calc.py'), 0o644))).rejects.toThrow('execution_image_baseline_mismatch');
  }, 120_000);
  it('retains container identities and session pins when trusted stop inspection is unavailable', async () => {
    const wrapper = join(root, 'docker-without-stop-inspect');
    await writeFile(wrapper, '#!/bin/sh\nif [ "$1" = inspect ] && [ "$2" = --format ]; then exit 77; fi\nexec docker "$@"\n', { mode: 0o755 });
    const backend = createDockerCodingFactory({ image: 'deepfield-coding-eval-fixture:local', dockerHost: host, docker: wrapper });
    const { task, snapshot } = await session(undefined, undefined, backend);
    try {
      await task.close();
      expect(task.terminal).toMatchObject({ status: 'failed', stop: 'unknown', error: 'execution_stop_unconfirmed' });
      expect(task.terminal!.artifact).toBeUndefined();
      const receipt = JSON.parse(await readFile(join(task.terminal!.storagePath, 'receipt.json'), 'utf8'));
      expect(receipt.workerId).toMatch(/^[a-f0-9]{64}$/u); expect(receipt.keeperId).toMatch(/^[a-f0-9]{64}$/u);
      expect((await docker('inspect', '--format', '{{.State.Status}}', receipt.workerId)).stdout.trim()).toBe('exited');
      const referenceRoot = join(snapshot.storagePath, 'workspace-content', 'references');
      const references = await readdir(referenceRoot);
      const owners = await Promise.all(references.map(async name => JSON.parse(await readFile(join(referenceRoot, name), 'utf8')).owner));
      expect(owners).toContainEqual({ kind: 'session', id: task.taskId, generation: task.generation });
    } finally {
      const receipt = JSON.parse(await readFile(join(task.terminal!.storagePath, 'receipt.json'), 'utf8'));
      // Test cleanup is authorized only after obtaining the stop proof that the
      // deliberately restricted adapter could not obtain.
      expect((await docker('inspect', '--format', '{{.State.Running}} {{.State.Pid}}', receipt.workerId)).stdout.trim()).toBe('false 0');
      await docker('rm', '-f', receipt.workerId, receipt.keeperId); await docker('volume', 'rm', receipt.workspace, receipt.git);
    }
  }, 120_000);
  it('real execution retains prior reads across checks and still enforces content CAS and path types', async () => {
    const { task, source } = await session();
    try {
      let version = (await task.read('calc.py')).version;
      for (const [id, command, timeout, expected] of [
        ['no-change', 'true', 3, { exitCode: 0, timedOut: false }],
        ['failed-check', 'exit 7', 3, { exitCode: 7, timedOut: false }],
        ['stopped-timeout', 'sleep 5', 0.1, { timedOut: true }],
      ] as const) {
        expect(await task.exec(id, command, timeout)).toMatchObject(expected);
        const written = await task.write(`write-${id}`, 'calc.py', `verified after ${id}`, version);
        if (!('version' in written)) throw new Error('expected write version');
        version = written.version;
      }
      expect(await task.exec('change-content', 'printf command-change > calc.py', 3)).toMatchObject({ exitCode: 0 });
      await expect(task.write('stale-content', 'calc.py', 'must not overwrite', version)).rejects.toMatchObject({ message: 'execution_version_conflict' });
      const actual = await task.read('calc.py');
      expect(actual.text).toBe('command-change');
      expect(await task.exec('create-unread', 'printf command-created > generated.txt', 3)).toMatchObject({ exitCode: 0 });
      await expect(task.write('blind-created', 'generated.txt', 'must not overwrite', null)).rejects.toMatchObject({ message: 'execution_version_conflict' });
      expect((await task.read('generated.txt')).text).toBe('command-created');
      expect(await task.exec('replace-with-link', 'rm calc.py && ln -s keep.txt calc.py', 3)).toMatchObject({ exitCode: 0 });
      await expect(task.write('reject-link', 'calc.py', 'must not follow target', actual.version)).rejects.toMatchObject({ message: 'execution_unsafe_workspace_entry' });
      expect(await task.exec('verify-link-target', 'test -L calc.py && test "$(cat keep.txt)" = unchanged', 3)).toMatchObject({ exitCode: 0 });
      expect(await readFile(join(source, 'calc.py'), 'utf8')).toBe('def answer():\n    return 1\n');
      expect(await readFile(join(source, 'keep.txt'), 'utf8')).toBe('unchanged\n');
    } finally { await task.cancel(); }
    expect(task.terminal).toMatchObject({ status: 'cancelled', stop: 'stopped' });
  }, 120_000);
  it('final delivery projects new runtime links while preserving new source and confirmed writeback', async () => {
    const { lstat } = await import('node:fs/promises');
    const { applyFrozenCodingChanges } = await import('../../apps/desktop/src/main/coding/apply.js');
    const { randomUUID } = await import('node:crypto');
    const { task, snapshot, source } = await session();
    try {
      const after = 'def answer():\n    return 42\n';
      expect(await task.exec('test-outputs', `python -c "from pathlib import Path; Path('calc.py').write_bytes(bytes.fromhex('${Buffer.from(after).toString('hex')}')); Path('new.py').write_text('new source'); Path('absolute').symlink_to('/private/must-not-be-read'); Path('dangling').symlink_to('missing'); Path('.pytest_cache').mkdir(); Path('.pytest_cache/state').write_text('cache')"`, 5)).toMatchObject({ exitCode: 0 });
      await expect(task.checkpoint()).rejects.toMatchObject({ name: 'ExecutionRejectedError', message: 'execution_unsafe_workspace_entry' });
      await task.close();
      const terminal = task.terminal!;
      expect(terminal, terminal.error).toMatchObject({ status: 'completed', stop: 'stopped' });
      const review = await buildCodingChangeSet(snapshot, terminal);
      expect(review.changes.map(row => [row.path, row.after])).toEqual([['calc.py', after], ['new.py', 'new source']]);
      expect(review.excluded).toEqual([{ path: 'absolute', reason: 'unsupported_symlink' }, { path: 'dangling', reason: 'unsupported_symlink' }, { path: '.pytest_cache/state', reason: 'generated_cache' }]);
      expect(terminal.artifact!.workspace!.entries.some(row => row.path === 'absolute' || row.path === 'dangling')).toBe(false);
      const manifest = JSON.parse(await readFile(join(terminal.artifact!.storagePath, 'manifest.json'), 'utf8'));
      expect(manifest.delivery).toEqual(terminal.artifact!.delivery);
      expect(await readFile(join(source, 'calc.py'), 'utf8')).toBe('def answer():\n    return 1\n');
      await expect(lstat(join(source, 'new.py'))).rejects.toMatchObject({ code: 'ENOENT' });
      if (process.env.DEEPFIELD_APPLY_HELPER) {
        expect((await applyFrozenCodingChanges({ helperPath: process.env.DEEPFIELD_APPLY_HELPER, storage: snapshot.storagePath, snapshot, changeSet: review, operationId: randomUUID() })).status).toBe('applied');
        expect(await readFile(join(source, 'calc.py'), 'utf8')).toBe(after);
        expect(await readFile(join(source, 'new.py'), 'utf8')).toBe('new source');
        for (const path of ['absolute', 'dangling', '.pytest_cache']) await expect(lstat(join(source, path))).rejects.toMatchObject({ code: 'ENOENT' });
      }
    } finally { await task.cancel(); }
  }, 120_000);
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
      const protection = await task.exec('git', 'test "$(id -u)" = 1000 && GIT_CONFIG_COUNT=0 git status --short && GIT_CONFIG_COUNT=0 git show HEAD:calc.py && ! touch .git/forbidden && ! touch /etc/forbidden', 5);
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
  it('declares same-copy paths that reflect real mounts in working and baseline executions', async () => {
    const { task } = await session();
    try {
      // Preserve the prepared project's installation path, so CLI/plugin
      // discovery still works after a process removes cwd from sys.path.
      const paths = { workingDirectory: '/testbed', sameCopyPaths: ['/workspace', '/testbed'] };
      const command = 'pwd; printf alias-check > /testbed/keep.txt; cat /workspace/keep.txt';
      const working = await task.exec('alias-working', command, 3);
      expect(working).toMatchObject({ output: '/testbed\nalias-check', exitCode: 0, workspacePaths: paths });
      const baseline = await task.execBaseline('alias-baseline', 'pwd; cat /testbed/keep.txt; cat /workspace/keep.txt', 3);
      expect(baseline).toMatchObject({ output: '/testbed\nunchanged\nunchanged\n', exitCode: 0, workspacePaths: paths, workspace: 'baseline' });
      expect((await task.read('keep.txt')).text).toBe('alias-check');
    } finally { await task.cancel(); }
  }, 120_000);
  it('keeps a workspace usable after a missing-path read and exports the subsequent verified edit', async () => {
    const { task, snapshot, source } = await session();
    try {
      await expect(task.read('missing-parent/calc.py')).rejects.toThrow('execution_file_operation_failed');
      await expect(task.read('calc.py/child')).rejects.toThrow('execution_file_operation_failed');
      const value = await task.read('calc.py');
      await task.write('after-rejection', 'calc.py', 'def answer():\n    return 42\n', value.version);
      expect(await task.exec('verify-after-rejection', 'python -c "from calc import answer; assert answer() == 42"', 5)).toMatchObject({ exitCode: 0 });
      await task.close();
      expect(task.terminal).toMatchObject({ status: 'completed', stop: 'stopped' });
      const changes = await buildCodingChangeSet(snapshot, task.terminal!);
      expect(changes.changes.map(change => [change.path, change.after])).toEqual([['calc.py', 'def answer():\n    return 42\n']]);
      expect(await readFile(join(source, 'calc.py'), 'utf8')).toBe('def answer():\n    return 1\n');
    } finally { await task.cancel(); }
  }, 120_000);
  it.each([['chmod 644 calc.py', 'calc.py', 0o644], ['chmod 755 keep.txt', 'keep.txt', 0o755]] as const)('preserves candidate executable-mode changes: %s', async (command, path, mode) => {
    const { task, snapshot, source } = await session();
    try {
      expect(await task.exec('change-mode', command, 5)).toMatchObject({ exitCode: 0 });
      await task.close();
      expect(task.terminal).toMatchObject({ status: 'completed', stop: 'stopped' });
      expect(task.terminal!.artifact!.workspace!.entries.find(row => row.path === path)?.mode).toBe(mode);
      expect((await stat(join(source, 'calc.py'))).mode & 0o777).toBe(0o755);
      expect((await stat(join(source, 'keep.txt'))).mode & 0o777).toBe(0o644);
    } finally { await task.cancel(); }
  }, 120_000);
  it('forks two private children, incrementally checkpoints and integrates independent changes', async () => {
    const backend = createDockerCodingFactory({ image: 'deepfield-coding-eval-fixture:local', dockerHost: host, runtimeEnvironment: { DEEPFIELD_EVAL_CACHE: '/testbed', HOME: '/opt/evaluation-home' } });
    const { task, source } = await session(undefined, undefined, backend);
    let one: Awaited<ReturnType<typeof task.openChild>> | undefined, two: typeof one;
    try {
      const base = await task.checkpoint(), repeated = await task.checkpoint();
      expect(repeated.digest).toBe(base.digest);
      expect(JSON.stringify(base)).not.toContain('contentBase64');
      one = await task.openChild(base, new AbortController().signal);
      two = await task.openChild(base, new AbortController().signal);
      const readConfiguredResource = 'test "$HOME" = /opt/evaluation-home && test "$TMPDIR" = /tmp && test "$(cat "$DEEPFIELD_EVAL_CACHE/keep.txt")" = unchanged';
      expect(await task.exec('parent-cache', readConfiguredResource, 3)).toMatchObject({ exitCode: 0 });
      expect(await one.exec('child-cache', readConfiguredResource, 3)).toMatchObject({ exitCode: 0 });
      const cache = '/tmp/deepfield-eval-runtime/public.txt';
      expect(await task.exec('cache-original', `test "$(cat ${cache})" = seeded`, 3)).toMatchObject({ exitCode: 0 });
      expect(await one.exec('cache-private', `printf child > ${cache} && test "$(cat ${cache})" = child`, 3)).toMatchObject({ exitCode: 0 });
      expect(await task.exec('cache-isolation', `test "$(cat ${cache})" = seeded`, 3)).toMatchObject({ exitCode: 0 });
      expect(await two.exec('cache-other-child', `test "$(cat ${cache})" = seeded`, 3)).toMatchObject({ exitCode: 0 });
      await one.exec('one', 'printf one > one.txt; mkdir empty; chmod 750 empty', 3);
      await two.exec('two', 'printf two > two.txt', 3);
      expect(await task.exec('independent', 'test ! -e one.txt && test ! -e two.txt', 3)).toMatchObject({ exitCode: 0 });
      const parent = await task.checkpoint(), first = await one.checkpoint(), second = await two.checkpoint();
      const desired = mergeWorkspaceCheckpoints(base, first, parent);
      expect(await task.integrate('merge-one', parent, desired)).toMatchObject({ outcome: 'committed' });
      const current = await task.checkpoint();
      expect(await task.integrate('merge-two', current, mergeWorkspaceCheckpoints(base, second, current))).toMatchObject({ outcome: 'committed' });
      expect(await task.exec('verify-both', 'test "$(cat one.txt)" = one && test "$(cat two.txt)" = two && test -d empty && test "$(stat -c %a calc.py)" = 755', 3)).toMatchObject({ exitCode: 0 });
      await one.cancel(); await two.cancel(); await task.close();
      expect(task.terminal).toMatchObject({ status: 'completed', stop: 'stopped' });
      expect(task.terminal!.artifact!.workspace!.entries.some(row => row.path.includes('public.txt'))).toBe(false);
      expect(task.terminal!.artifact!.workspace!.entries.find(row => row.path === 'empty')).toMatchObject({ kind: 'directory', mode: 0o750 });
      expect(await readFile(join(source, 'keep.txt'), 'utf8')).toBe('unchanged\n');
    } finally { await one?.cancel(); await two?.cancel(); await task.cancel(); }
  }, 120_000);
  it('integrates four different 64MiB replacements at the complete 256MiB workspace boundary', async () => {
    const { task, snapshot, source } = await session();
    const bytes = 64 * 1024 * 1024, chunkBytes = 64 * 1024;
    const chunks = (seed: number) => ({ async *[Symbol.asyncIterator]() { const chunk = Buffer.alloc(chunkBytes, seed); for (let offset = 0; offset < bytes; offset += chunk.length) yield chunk; } });
    const hash = async (data: AsyncIterable<Uint8Array>) => { const digest = createHash('sha256'); for await (const chunk of data) digest.update(chunk); return digest.digest('hex'); };
    try {
      const generated = await task.exec('full-baseline', `python3 - <<'PY'\nfrom pathlib import Path\nPath('calc.py').unlink(); Path('keep.txt').unlink()\nfor index in range(4):\n p=Path('file-%s.bin'%index)\n chunk=bytes([index+1])*65536\n with p.open('wb') as output:\n  for _ in range(1024): output.write(chunk)\n p.chmod(0o644)\nPY`, 30);
      expect(generated).toMatchObject({ exitCode: 0 });
      const baseline = await task.checkpoint();
      expect(baseline.entries.map(row => row.bytes)).toEqual([bytes, bytes, bytes, bytes]);
      const oldHashes = await Promise.all([1, 2, 3, 4].map(seed => hash(chunks(seed))));
      expect(baseline.entries.map(row => row.sha256)).toEqual(oldHashes);
      const store = new WorkspaceContentStore(snapshot.storagePath); await store.initialize();
      const entries = await Promise.all([5, 6, 7, 8].map(async (seed, index) => ({ path: `file-${index}.bin`, kind: 'file' as const, mode: 0o644, bytes, sha256: await hash(chunks(seed)) })));
      const metadata = { revision: baseline.revision, digest: workspaceDigest(entries), entries };
      const hold = await store.hold(metadata, { kind: 'transfer', id: 'boundary-desired', generation: task.generation });
      for (let index = 0; index < entries.length; index++) await store.put(entries[index]!, chunks(index + 5));
      const reference = await store.pin(metadata, { kind: 'checkpoint', id: 'boundary-desired', generation: task.generation });
      await store.release(hold, true);
      const desired = await store.load(reference);
      const started = Date.now();
      expect(await task.integrate('full-replacement', baseline, desired)).toMatchObject({ outcome: 'committed', digest: desired.digest, revision: baseline.revision + 1 });
      const integratedMs = Date.now() - started;
      const metrics = JSON.parse((await docker('exec', '--user', '0:0', `deepfield-eval-${task.taskId}-worker`, '/usr/bin/python3', '-I', '-S', '-c', "import json;from pathlib import Path; print(json.dumps({key:int(Path('/sys/fs/cgroup/'+name).read_text()) for key,name in [('peakBytes','memory.peak'),('currentBytes','memory.current'),('limitBytes','memory.max')]}))")).stdout);
      expect(metrics.limitBytes).toBe(DOCKER_CODING_ENVIRONMENT.containerMemoryBytes);
      // This fixture exercises the tmpfs staging peak that exceeded the old
      // 1GiB worker limit; no whole-file Buffer is retained by the test host.
      expect(metrics.peakBytes).toBeGreaterThan(1024 ** 3);
      const container = JSON.parse((await docker('inspect', `deepfield-eval-${task.taskId}-worker`, `deepfield-eval-${task.taskId}-keeper`)).stdout);
      for (const value of container) { expect(value.State.OOMKilled).toBe(false); expect(value.HostConfig.Memory).toBe(DOCKER_CODING_ENVIRONMENT.containerMemoryBytes); expect(value.HostConfig.MemorySwap).toBe(value.HostConfig.Memory); }
      await task.close(); expect(task.terminal).toMatchObject({ status: 'completed', stop: 'stopped' });
      const artifact = task.terminal!.artifact!;
      expect(artifact.files).toHaveLength(4);
      for (const file of artifact.files) {
        expect(file.bytes).toBe(bytes);
        expect(await hash(createReadStream(join(artifact.storagePath, file.object), { highWaterMark: chunkBytes }))).toBe(entries.find(row => row.path === file.path)!.sha256);
      }
      const receipt = JSON.parse(await readFile(join(task.terminal!.storagePath, 'receipt.json'), 'utf8'));
      expect(receipt.backendEnvironment).toEqual(DOCKER_CODING_ENVIRONMENT);
      expect(await readFile(join(source, 'keep.txt'), 'utf8')).toBe('unchanged\n');
      console.info('Docker 256MiB boundary', { integratedMs, ...metrics, backendEnvironment: receipt.backendEnvironment });
    } finally { await task.cancel(); }
  }, 300_000);
  it.runIf(EXECUTION_MAX_BYTES >= 12 * 1024 * 1024 && EXECUTION_MAX_FILE >= 9 * 1024 * 1024 && EXECUTION_MAX_FILES > 1002)('streams a complete source beyond every legacy limit through paging, checkpoints and frozen export', async () => {
    const image = 'deepfield-coding-eval-stream-fixture:local';
    const script = "from pathlib import Path; p=Path('/testbed'); (p/'resource.bin').write_bytes(bytes(range(256))*36864); (p/'large.txt').write_text('€'*700000+'\\nneedle\\n'); (p/'empty').mkdir(); (p/'empty').chmod(0o750); (p/'items').mkdir(); [(p/'items'/str(i).zfill(4)).write_bytes(b'') for i in range(1002)]";
    const dockerfile = `FROM deepfield-coding-eval-fixture:local\nRUN /usr/bin/python3 -I -c ${JSON.stringify(script)}\n`;
    await new Promise<void>((resolve, reject) => {
      const child = spawn('docker', ['build', '--platform=linux/amd64', '--network=none', '--pull=false', '-t', image, '-'], { env: { PATH: process.env.PATH, DOCKER_HOST: host }, stdio: ['pipe', 'pipe', 'pipe'] });
      let diagnostic = ''; child.stdout.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4000); }); child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4000); });
      child.on('error', reject); child.on('close', code => code === 0 ? resolve() : reject(new Error(diagnostic))); child.stdin.end(dockerfile);
    });
    const binary = Buffer.alloc(9 * 1024 * 1024); for (let index = 0; index < binary.length; index++) binary[index] = index % 256;
    const text = '€'.repeat(700000) + '\nneedle\n';
    const backend = createDockerCodingFactory({ image, dockerHost: host });
    const { task, source } = await session(undefined, async source => {
      await writeFile(join(source, 'resource.bin'), binary); await writeFile(join(source, 'large.txt'), text);
      await mkdir(join(source, 'empty'), { mode: 0o750 }); await mkdir(join(source, 'items'));
      for (let index = 0; index < 1002; index++) await writeFile(join(source, 'items', String(index).padStart(4, '0')), '');
    }, backend);
    try {
      const page = await task.readPage('large.txt'); expect(page.kind).toBe('text');
      if (page.kind !== 'text') throw new Error('text expected');
      expect(page.bytes).toBe(Buffer.byteLength(text)); expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(51200);
      expect(await task.readPage('large.txt', { cursor: page.nextCursor! })).toMatchObject({ startByte: page.endByte });
      expect(await task.readPage('resource.bin')).toMatchObject({ kind: 'binary', bytes: binary.length, version: createHash('sha256').update(binary).digest('hex') });
      expect((await task.searchPage('large.txt', 'needle')).matches[0]?.byteOffset).toBe(2100001);
      const listing = await task.listPage('items'); expect(listing.entries).toHaveLength(200); expect(listing.complete).toBe(false);
      const tree = await task.checkpoint(); expect(tree.entries.filter(row => row.kind === 'file')).toHaveLength(1006);
      expect((await task.checkpoint()).digest).toBe(tree.digest);
      const state = JSON.parse((await docker('inspect', `deepfield-eval-${task.taskId}-worker`)).stdout)[0];
      expect(state.Mounts.every((mount: { Type: string }) => mount.Type === 'volume')).toBe(true);
      expect(await task.exec('private-storage', 'test ! -r /volume/state.json && test ! -r /volume/objects && printf changed > keep.txt', 3)).toMatchObject({ exitCode: 0 });
      await task.close(); expect(task.terminal).toMatchObject({ status: 'completed', stop: 'stopped' });
      const artifact = task.terminal!.artifact!, resource = artifact.files.find(row => row.path === 'resource.bin')!;
      expect(createHash('sha256').update(await readFile(join(artifact.storagePath, resource.object))).digest('hex')).toBe(createHash('sha256').update(binary).digest('hex'));
      expect(artifact.workspace!.entries.find(row => row.path === 'empty')).toMatchObject({ kind: 'directory', mode: 0o750 });
      expect(artifact.workspace!.entries.find(row => row.path === 'calc.py')?.mode).toBe(0o755);
      expect(await readFile(join(source, 'keep.txt'), 'utf8')).toBe('unchanged\n');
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
      expect(await task.exec('after-timeout', 'printf next-command-ready', 5)).toMatchObject({ exitCode: 0, timedOut: false, output: 'next-command-ready', truncated: false });
      await task.cancel(); expect(task.terminal).toMatchObject({ stop: 'stopped', status: 'cancelled' });
    } finally { await task.cancel(); }
  }, 120_000);
  it('captures the complete chunked pipe output and keeps the next command and export usable', async () => {
    const { task, source } = await session();
    try {
      const program = "import os,time\nfor index in range(32):\n os.write(1, (('row-%d|' % index) * 100 + '\\n').encode()); time.sleep(.003)\nos.write(1,b'final-tail\\n')";
      const quotedProgram = "'" + program.replaceAll("'", "'\\''") + "'";
      const result = await task.exec('chunked-output', `/usr/bin/python3 -I -c ${quotedProgram}`, 5);
      expect(result.exitCode, result.output).toBe(0);
      const expected = Array.from({ length: 32 }, (_, index) => `row-${index}|`.repeat(100) + '\n').join('') + 'final-tail\n';
      expect(result).toMatchObject({ exitCode: 0, timedOut: false, output: expected, truncated: false,
        outputBytes: Buffer.byteLength(expected), retainedBytes: Buffer.byteLength(expected) });
      expect(await task.exec('after-chunked-output', 'printf still-usable', 5)).toMatchObject({ exitCode: 0, output: 'still-usable' });
      await task.close();
      expect(task.terminal).toMatchObject({ status: 'completed', stop: 'stopped' });
      expect(task.terminal!.artifact!.files.map(file => file.path)).toEqual(['calc.py', 'keep.txt']);
      expect(await readFile(join(source, 'keep.txt'), 'utf8')).toBe('unchanged\n');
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
