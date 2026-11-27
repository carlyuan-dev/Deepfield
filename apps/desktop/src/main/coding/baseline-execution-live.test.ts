import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { CodingWorkspaceHost } from './workspace-host.js';
import { openCodingExecution } from './execution-task.js';
import { createDockerCodingFactory } from '../../../../../scripts/coding-eval/docker-session.js';
import type { ExecutionRuntimeLease } from '../execution/runtime-manager.js';
import { configureTraceCollector, createTraceCollector, startTraceSpan, withTrace } from '@deepfield/base/trace/runtime';

const run = promisify(execFile);
const native = process.env.DEEPFIELD_EXECUTION_INTERACTIVE_ROOT;
const nativeHelper = process.env.DEEPFIELD_EXECUTION_INTERACTIVE_HELPER;
const docker = process.env.CODING_DOCKER_INTEGRATION === '1';
const original = 'def answer():\n    return 1\n';
async function writable(path: string) {
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await writable(join(path, entry.name));
}
async function fixture(backend: 'native' | 'docker') {
  const root = await mkdtemp(join(tmpdir(), `coding-baseline-${backend}-`)), source = join(root, 'source');
  await mkdir(source);
  // The imported value is an uncommitted change; Git HEAD deliberately differs.
  await writeFile(join(source, 'calc.py'), 'def answer():\n    return 0\n'); await chmod(join(source, 'calc.py'), 0o755);
  await writeFile(join(source, 'keep.txt'), 'unchanged\n');
  const git = (...args: string[]) => run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: source });
  await git('init', '-q'); await git('add', '.'); await git('commit', '-qm', 'fixture');
  await writeFile(join(source, 'calc.py'), original);
  const host = new CodingWorkspaceHost(join(root, 'private'), [], id => id === 'conversation');
  const slots = new Set<number>(), stops: string[] = [];
  const runtime = { executable: nativeHelper ?? '/unused',
    runtimeRoot: process.env.DEEPFIELD_EXECUTION_RUNTIME_ROOT ?? '/unused', kernel: join(native ?? '/unused', 'vmlinux'),
    supervisor: resolve('apps/desktop/native/execution/guest-supervisor.py'), storage: root, slotId: 'slot-0' };
  const childRuntime = async (): Promise<ExecutionRuntimeLease> => {
    const slot = [1, 2].find(id => !slots.has(id));
    if (slot === undefined) throw Error('execution_runtime_busy'); slots.add(slot); let released = false;
    return { runtime: { ...runtime, slotId: `slot-${slot}` }, release: stop => { if (released) return; released = true; stops.push(stop ?? 'unknown'); if (stop === 'stopped') slots.delete(slot); } };
  };
  let execution: Awaited<ReturnType<typeof openCodingExecution>> | undefined;
  try {
    await host.initialize(); await host.choose('conversation', async () => source);
    await host.begin('parent', 'conversation', async (snapshot, signal) => { execution = await openCodingExecution({ snapshot, signal, runtime,
      ...(backend === 'native' ? { childRuntime } : { factory: createDockerCodingFactory({ image: 'deepfield-coding-eval-fixture:local', dockerHost: process.env.CODING_DOCKER_HOST ?? process.env.DOCKER_HOST ?? 'unix:///var/run/docker.sock' }) }),
    }); return execution; });
  } catch (error) {
    await host.dispose();
    if (execution?.terminal?.stop === 'stopped' || (error as { receipt?: { stop?: string } }).receipt?.stop === 'stopped') { await writable(root); await rm(root, { recursive: true, force: true }); }
    throw error;
  }
  const command = (id: string, command: string, workspace: 'working' | 'baseline' = 'working', childRunId?: string, timeoutSeconds = 5) =>
    host.call('parent', { operation: 'exec', command, workspace, timeoutSeconds }, id, childRunId);
  const edit = async (id: string, value: number, childRunId?: string) => {
    const read = await host.call('parent', { operation: 'read', path: 'calc.py' }, `${id}-read`, childRunId) as { version: string };
    return host.call('parent', { operation: 'write', path: 'calc.py', text: `def answer():\n    return ${value}\n`, expectedVersion: read.version }, id, childRunId);
  };
  return { host, root, source, stops, command, edit, async cleanup(verified = false) { host.cancel('parent'); await host.dispose(); if (execution?.terminal?.stop !== 'stopped') throw Error('live_baseline_cleanup_stop_unconfirmed'); if (verified) { await writable(root); await rm(root, { recursive: true, force: true }); } } };
}

for (const backend of ['native', 'docker'] as const) {
  const enabled = backend === 'native' ? Boolean(native && nativeHelper && process.env.DEEPFIELD_EXECUTION_RUNTIME_ROOT) : docker;
  it.runIf(enabled)(`${backend}: checks the imported baseline without changing working files, replays receipts, and discards check artifacts`, async () => {
    const f = await fixture(backend); let verified = false;
    try {
      await f.edit('edit', 2);
      const check = 'cat calc.py; printf transient > baseline-only.txt';
      const receipt = await f.command('baseline', check, 'baseline');
      expect(receipt).toMatchObject({ workspace: 'baseline', exitCode: 0, output: original, stop: 'stopped', baselineDigest: expect.stringMatching(/^[a-f0-9]{64}$/), environmentId: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(await f.command('baseline', check, 'baseline')).toEqual(receipt);
      await expect(f.command('baseline', 'true', 'working')).rejects.toThrow('execution_operation_conflict');
      await expect(f.edit('baseline', 9)).rejects.toThrow('execution_operation_conflict');
      expect(await f.command('fresh', 'test ! -e baseline-only.txt && cat calc.py', 'baseline')).toMatchObject({ exitCode: 0, output: original });
      expect(await f.command('current', 'test ! -e baseline-only.txt && python3 -c "from calc import answer; assert answer()==2"')).toMatchObject({ exitCode: 0 });
      expect(await f.command('timeout', 'printf started; sleep 3', 'baseline', undefined, 1)).toMatchObject({ timedOut: true, stop: 'stopped' });
      expect(await f.command('after-timeout', 'python3 -c "from calc import answer; assert answer()==2"')).toMatchObject({ exitCode: 0 });
      await f.host.end('parent');
      expect(f.host.result('conversation')?.changes.map(row => row.path)).toEqual(['calc.py']);
      expect(await readFile(join(f.source, 'calc.py'), 'utf8')).toBe(original);
      expect(f.stops.every(stop => stop === 'stopped')).toBe(true); verified = true;
    } finally { await f.cleanup(verified); }
  }, 300000);

  it.runIf(enabled)(`${backend}: parent cancellation waits for auxiliary stop and publishes no candidate`, async () => {
    const f = await fixture(backend); let verified = false;
    let commandStarted!: () => void;
    const started = new Promise<void>(resolve => { commandStarted = resolve; });
    const events: Array<{ type: string; stage?: string; status?: string; rootTraceId?: string }> = [];
    const collector = createTraceCollector(event => {
      events.push(event);
      if (event.type === 'span.start' && event.stage === 'coding.baseline.command') commandStarted();
    });
    configureTraceCollector(collector);
    const span = startTraceSpan('request', 'parent');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await f.edit('edit-before-cancel', 2);
      const work = withTrace(span.context, () => f.command('cancel-check', 'printf started; sleep 30', 'baseline', undefined, 30));
      work.catch(() => {});
      await Promise.race([started, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('baseline command stage absent')), 60000); })]);
      clearTimeout(timer);
      await new Promise(resolve => setTimeout(resolve, 250));
      f.host.cancel('parent');
      expect(await f.host.end('parent')).toBe(false);
      await expect(work).rejects.toThrow();
      expect(f.host.result('conversation')).toBeNull();
      expect(await readFile(join(f.source, 'calc.py'), 'utf8')).toBe(original);
      span.end('cancelled'); await collector.close();
      expect(events.some(event => event.type === 'span.end' && event.stage === 'coding.baseline.stop' && event.status === 'succeeded' && event.rootTraceId === span.context.rootTraceId)).toBe(true);
      expect(f.stops.every(stop => stop === 'stopped')).toBe(true); verified = true;
    } finally { clearTimeout(timer); await f.cleanup(verified); await collector.close(); configureTraceCollector(undefined); }
  }, 180000);

  it.runIf(enabled)(`${backend}: child continuation retains its branch baseline and a new branch uses the updated parent`, async () => {
    const f = await fixture(backend); let verified = false;
    const child = (operation: 'start' | 'finish' | 'result' | 'integrate', runId: string, extra = {}) => f.host.child('parent', { operation, taskId: 'task', runId, toolCallId: `${operation}:${runId}`, ...extra });
    try {
      await f.edit('parent-edit', 2);
      await child('start', 'one'); await f.edit('one-edit', 3, 'one');
      await f.host.child('parent', { operation: 'start', taskId: 'occupier', runId: 'occupied', toolCallId: 'start-occupier' });
      await expect(f.command('busy-baseline', 'true', 'baseline')).rejects.toThrow('execution_runtime_busy');
      expect(await f.command('sibling-alive', 'python3 -c "from calc import answer; print(answer())"', 'working', 'occupied')).toMatchObject({ output: '2\n' });
      expect(await f.command('child-alive', 'python3 -c "from calc import answer; print(answer())"', 'working', 'one')).toMatchObject({ output: '3\n' });
      await f.host.child('parent', { operation: 'cancel', taskId: 'occupier', runId: 'occupied', toolCallId: 'cancel-occupier' });
      await child('finish', 'one', { successful: true });
      await child('start', 'two', { previousRunId: 'one', previousSuccessful: true });
      expect(await f.command('child-current', 'python3 -c "from calc import answer; print(answer())"', 'working', 'two')).toMatchObject({ output: '3\n' });
      expect(await f.command('child-baseline', 'python3 -c "from calc import answer; print(answer())"', 'baseline', 'two')).toMatchObject({ output: '2\n', workspace: 'baseline' });
      await child('finish', 'two', { successful: true }); await child('result', 'two'); await child('integrate', 'two');
      await child('start', 'three', { previousRunId: 'two', previousSuccessful: true });
      expect(await f.command('new-baseline', 'python3 -c "from calc import answer; print(answer())"', 'baseline', 'three')).toMatchObject({ output: '3\n', workspace: 'baseline' });
      await child('finish', 'three', { successful: true });
      expect(await f.command('root-baseline', 'python3 -c "from calc import answer; print(answer())"', 'baseline')).toMatchObject({ output: '1\n' });
      await f.host.end('parent'); expect(f.host.result('conversation')?.changes.map(row => row.path)).toEqual(['calc.py']);
      expect(await readFile(join(f.source, 'calc.py'), 'utf8')).toBe(original); verified = true;
    } finally { await f.cleanup(verified); }
  }, 300000);
}
