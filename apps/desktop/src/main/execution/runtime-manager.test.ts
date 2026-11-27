import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, test, vi } from 'vitest';
import { ExecutionRuntimeManager } from './runtime-manager.js';
import { withRuntimeLease } from './runtime-lease.js';
import { startInteractiveSession } from './interactive-session.js';
import { openCodingExecution } from '../coding/execution-task.js';
import { prepareWorkspaceSnapshot } from '../coding/workspace-snapshot.js';

vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), platform: () => 'darwin', arch: () => 'arm64', release: () => '25.0.0' }));
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

// This helper implements only the native preparation protocol. No VM is started;
// these tests protect host activation, lifecycle and diagnostics, not OCI import.
async function fixture(mode = 'normal') {
  const root = await mkdtemp(join(tmpdir(), 'runtime-manager-')); roots.push(root);
  const bundle = join(root, 'bundle'), storage = join(root, 'storage');
  await mkdir(join(bundle, 'components'), { recursive: true });
  await writeFile(join(bundle, 'components', 'component'), 'offline image bytes');
  await writeFile(join(bundle, 'vmlinux'), 'kernel');
  await writeFile(join(bundle, 'guest-supervisor.py'), 'supervisor');
  await writeFile(join(bundle, 'DeepfieldExecutionProbe'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== 'prepare') {
  process.stdin.once('data', data => {
    const request = JSON.parse(String(data));
    for (const diagnostic of [
      { kind: 'hostDiagnostic', runId: request.runId, generation: request.generation, phase: 'unpacking' },
      { kind: 'hostDiagnostic', runId: 'another-task', generation: request.generation, phase: 'running' },
      { kind: 'hostDiagnostic', runId: request.runId, generation: request.generation, phase: 'untrusted-private-path' },
    ]) process.stderr.write(JSON.stringify(diagnostic) + '\\n');
    process.exitCode = 80; process.stdin.destroy();
  });
} else {
if (!args.includes('--component-bundle')) process.exit(80);
const target = args[args.indexOf('--runtime-root') + 1];
const count = ${JSON.stringify(join(root, 'imports'))};
if (args.includes('--validate-only')) {
  if (!fs.existsSync(target + '/complete')) { process.stderr.write('installed image blob missing'); process.exit(1); }
  process.stdout.write('{"ready":true}\\n'); process.exit(0);
}
fs.appendFileSync(count, 'import\\n');
if (fs.existsSync(${JSON.stringify(join(root, 'disk-full'))})) { process.stderr.write('execution_space_insufficient'); process.exit(1); }
if (args.includes('--repair')) fs.rmSync(target, { recursive: true, force: true });
if (fs.existsSync(target)) { process.stderr.write('runtime target already exists'); process.exit(1); }
fs.mkdirSync(target, { recursive: true });
const mode = ${JSON.stringify(mode)};
if (mode === 'fail-once' && fs.readFileSync(count, 'utf8') === 'import\\n') {
  process.stderr.write('component checksum mismatch token=private-test-secret'); process.exit(1);
}
if (mode !== 'false-ready') fs.writeFileSync(target + '/complete', 'verified fixed images');
setTimeout(() => { process.stdout.write('{"ready":true}\\n'); }, mode === 'slow' ? 100 : 0);
}
`);
  await chmod(join(bundle, 'DeepfieldExecutionProbe'), 0o700);
  return { root, bundle, storage, runtimeRoot: join(storage, 'python-node-typescript-v2'), manager: new ExecutionRuntimeManager(bundle, storage), imports: async () => (await readFile(join(root, 'imports'), 'utf8')).trim().split('\n').length };
}

test('a partial existing runtime is rebuilt before it can become ready', async () => {
  const f = await fixture();
  await mkdir(f.runtimeRoot, { recursive: true });
  await writeFile(join(f.runtimeRoot, 'partial'), 'interrupted import');
  await expect(f.manager.prepare()).resolves.toMatchObject({ runtimeRoot: f.runtimeRoot });
  expect(await readFile(join(f.runtimeRoot, 'complete'), 'utf8')).toBe('verified fixed images');
  expect(f.manager.getStatus()).toMatchObject({ state: 'ready', activeTasks: 0 });
});

test('failed preparation keeps a safe status and bounded diagnostic cause and can retry', async () => {
  const diagnostic = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const f = await fixture('fail-once');
  await expect(f.manager.prepare()).rejects.toMatchObject({ code: 'execution_prepare_failed' });
  expect(f.manager.getStatus()).toMatchObject({ state: 'failed', lastError: { code: 'execution_prepare_failed' } });
  const logs = JSON.stringify(diagnostic.mock.calls);
  expect(logs).toContain('component checksum mismatch');
  expect(logs).not.toContain('private-test-secret');
  expect(JSON.stringify(f.manager.getStatus())).not.toContain('checksum');
  await expect(f.manager.prepare()).resolves.toMatchObject({ runtimeRoot: f.runtimeRoot });
  expect(await f.imports()).toBe(2);
});

test('concurrent preparation shares one activation and reports its pending state', async () => {
  const f = await fixture('slow');
  const first = f.manager.prepare(), second = f.manager.prepare();
  expect(f.manager.getStatus().state).toBe('preparing');
  expect(await first).toEqual(await second);
  expect(await f.imports()).toBe(1);
});

test('native success without a validated installed image cannot become ready', async () => {
  const f = await fixture('false-ready');
  await expect(f.manager.prepare()).rejects.toMatchObject({ code: 'execution_runtime_corrupt' });
  expect(f.manager.getStatus().state).toBe('failed');
});

test('a healthy runtime is reused after restart and task-generated files do not invalidate it', async () => {
  const f = await fixture();
  await f.manager.prepare();
  await writeFile(join(f.runtimeRoot, 'initfs.ext4'), 'mutable VM filesystem');
  const restarted = new ExecutionRuntimeManager(f.bundle, f.storage);
  await restarted.prepare();
  await restarted.prepare();
  expect(await f.imports()).toBe(1);
  expect(await readFile(join(f.runtimeRoot, 'initfs.ext4'), 'utf8')).toBe('mutable VM filesystem');
});

test('task reservations and active leases exclude another task and repair; release is idempotent', async () => {
  const f = await fixture('slow');
  const acquiring = f.manager.acquire();
  await expect(f.manager.repair()).rejects.toMatchObject({ code: 'execution_runtime_busy' });
  await expect(f.manager.acquire()).rejects.toMatchObject({ code: 'execution_runtime_busy' });
  const lease = await acquiring;
  await expect(f.manager.repair()).rejects.toMatchObject({ code: 'execution_runtime_busy' });
  expect(await readFile(join(f.runtimeRoot, 'complete'), 'utf8')).toBe('verified fixed images');
  lease.release(); lease.release();
  expect(f.manager.getStatus().activeTasks).toBe(0);
  await f.manager.repair();
  expect(await f.imports()).toBe(2);
});

test('unknown task stop keeps a sticky blocked lease and prevents repair or new execution', async () => {
  const f = await fixture();
  const lease = await f.manager.acquire();
  lease.release('unknown'); lease.release('stopped');
  expect(f.manager.getStatus()).toMatchObject({ state: 'blocked', activeTasks: 1, lastError: { code: 'execution_runtime_blocked' } });
  await expect(f.manager.acquire()).rejects.toMatchObject({ code: 'execution_runtime_blocked' });
  await expect(f.manager.prepare()).rejects.toMatchObject({ code: 'execution_runtime_blocked' });
  await expect(f.manager.repair()).rejects.toMatchObject({ code: 'execution_runtime_blocked' });
  expect(await f.imports()).toBe(1);
});

test('insufficient disk space is explicit and leaves the old runtime intact', async () => {
  const f = await fixture();
  await f.manager.prepare();
  await writeFile(join(f.root, 'disk-full'), 'simulate native filesystem free-space rejection');
  await expect(f.manager.repair()).rejects.toMatchObject({ code: 'execution_space_insufficient' });
  expect(f.manager.getStatus()).toMatchObject({ state: 'failed', lastError: { code: 'execution_space_insufficient' } });
  expect(await readFile(join(f.runtimeRoot, 'complete'), 'utf8')).toBe('verified fixed images');
});

test('cancellation while acquiring an environment leaves a never-started Coding task able to acquire again', async () => {
  const f = await fixture('slow');
  const source = join(f.root, 'source'), snapshots = join(f.root, 'snapshots');
  await mkdir(source); await mkdir(snapshots);
  await writeFile(join(source, 'main.py'), 'print(17)');
  const snapshot = await prepareWorkspaceSnapshot({ source, storage: snapshots, forbiddenRoots: [] });
  const controller = new AbortController();
  const acquiring = f.manager.acquire();
  expect(f.manager.getStatus().state).toBe('preparing');
  controller.abort();
  await expect(withRuntimeLease(await acquiring, runtime => openCodingExecution({
    snapshot, runtime: { ...runtime, storage: join(f.root, 'runs') }, signal: controller.signal,
  }))).rejects.toMatchObject({ name: 'AbortError' });
  const next = await f.manager.acquire();
  expect(next.runtime.runtimeRoot).toBe(f.runtimeRoot);
  next.release();
});

test('local Coding import and directory failures release the environment before helper startup', async () => {
  const f = await fixture();
  const source = join(f.root, 'source'), snapshots = join(f.root, 'snapshots');
  await mkdir(source); await mkdir(snapshots);
  await writeFile(join(source, 'large.txt'), 'source');
  const snapshot = await prepareWorkspaceSnapshot({ source, storage: snapshots, forbiddenRoots: [] });
  snapshot.files[0]!.bytes = 64 * 1024 * 1024 + 1;
  const signal = new AbortController().signal;
  await expect(withRuntimeLease(await f.manager.acquire(), runtime => openCodingExecution({
    snapshot, runtime: { ...runtime, storage: join(f.root, 'runs') }, signal,
  }))).rejects.toMatchObject({ message: 'execution_checkpoint_invalid', receipt: { stop: 'stopped', started: false } });
  await writeFile(join(source, 'large.txt'), 'small source');
  const small = await prepareWorkspaceSnapshot({ source, storage: snapshots, forbiddenRoots: [] });
  const invalidStorage = join(f.root, 'not-a-directory');
  await writeFile(invalidStorage, 'blocking file');
  await expect(withRuntimeLease(await f.manager.acquire(), runtime => openCodingExecution({
    snapshot: small, runtime: { ...runtime, storage: invalidStorage }, signal,
  }))).rejects.toMatchObject({ receipt: { stop: 'stopped', started: false } });
  const next = await f.manager.acquire(); next.release();
});

test('interactive local validation and storage setup fail with never-started evidence and allow reacquisition', async () => {
  const f = await fixture();
  await expect(withRuntimeLease(await f.manager.acquire(), async runtime => {
    await startInteractiveSession({ ...runtime, storage: f.root, request: { files: [] }, deadlineMs: 0 });
    throw new Error('invalid deadline must fail before a task exists');
  })).rejects.toMatchObject({ message: 'execution_invalid_deadline', receipt: { stop: 'stopped', started: false } });
  await expect(withRuntimeLease(await f.manager.acquire(), async runtime => {
    await startInteractiveSession({ ...runtime, storage: join(f.root, 'missing-parent'), request: { files: [] } });
    throw new Error('missing storage must fail before a task exists');
  })).rejects.toMatchObject({ code: 'ENOENT', receipt: { stop: 'stopped', started: false } });
  const next = await f.manager.acquire(); next.release();
});

test('a started helper without trusted stop evidence still blocks a subsequent task', async () => {
  const f = await fixture();
  const source = join(f.root, 'source'), snapshots = join(f.root, 'snapshots');
  await mkdir(source); await mkdir(snapshots);
  await writeFile(join(source, 'main.py'), 'print(17)');
  const snapshot = await prepareWorkspaceSnapshot({ source, storage: snapshots, forbiddenRoots: [] });
  // The preparation fixture rejects Run and exits without a hostStop receipt.
  // It is a real child process, so preflight evidence must never cover this case.
  const failure = await withRuntimeLease(await f.manager.acquire(), runtime => openCodingExecution({
    snapshot, runtime: { ...runtime, storage: join(f.root, 'runs') }, signal: new AbortController().signal,
  })).catch(error => error);
  expect(failure).toMatchObject({ receipt: { stop: 'unknown' } });
  expect(JSON.parse(await readFile(join(failure.receipt.storagePath, 'receipt.json'), 'utf8'))).toMatchObject({ startupPhase: 'unpacking', stop: 'unknown' });
  await expect(f.manager.acquire()).rejects.toMatchObject({ code: 'execution_runtime_blocked' });
});

test('an active parent can lease an isolated child while unrelated tasks and excess children are refused', async () => {
  const f = await fixture();
  const parent = await f.manager.acquire();
  const child = await f.manager.acquireChild(parent);
  expect(parent.runtime.slotId).not.toBe(child.runtime.slotId);
  const second = await f.manager.acquireChild(parent);
  expect(new Set([parent.runtime.slotId, child.runtime.slotId, second.runtime.slotId]).size).toBe(3);
  expect(f.manager.getStatus().activeTasks).toBe(3);
  await expect(f.manager.acquireChild(parent)).rejects.toMatchObject({ code: 'execution_runtime_busy' });
  await expect(f.manager.acquire()).rejects.toMatchObject({ code: 'execution_runtime_busy' });
  await expect(f.manager.repair()).rejects.toMatchObject({ code: 'execution_runtime_busy' });
  child.release('stopped');
  const replacement = await f.manager.acquireChild(parent);
  expect(f.manager.getStatus().activeTasks).toBe(3);
  replacement.release('stopped'); second.release('stopped'); parent.release('stopped');
  await expect(f.manager.acquireChild(parent)).rejects.toMatchObject({ code: 'execution_scope_closed' });
  const next = await f.manager.acquire(); next.release('stopped');
});

test('root ownership remains reserved until all children stop and unknown child stop cannot free capacity', async () => {
  const f = await fixture();
  const parent = await f.manager.acquire();
  const child = await f.manager.acquireChild(parent);
  parent.release('stopped');
  await expect(f.manager.acquire()).rejects.toMatchObject({ code: 'execution_runtime_busy' });
  await expect(f.manager.acquireChild(parent)).rejects.toMatchObject({ code: 'execution_scope_closed' });
  child.release('unknown'); child.release('stopped');
  expect(f.manager.getStatus()).toMatchObject({ state: 'blocked', activeTasks: 1 });
  await expect(f.manager.repair()).rejects.toMatchObject({ code: 'execution_runtime_blocked' });
  await expect(f.manager.acquire()).rejects.toMatchObject({ code: 'execution_runtime_blocked' });
});

test('a sibling becoming unknown during reservation prevents a new child from starting', async () => {
  const f = await fixture(), parent = await f.manager.acquire(), first = await f.manager.acquireChild(parent);
  const pending = f.manager.acquireChild(parent);
  first.release('unknown');
  await expect(pending).rejects.toMatchObject({ code: 'execution_runtime_blocked' });
  expect(f.manager.getStatus()).toMatchObject({ state: 'blocked', activeTasks: 2 });
});
