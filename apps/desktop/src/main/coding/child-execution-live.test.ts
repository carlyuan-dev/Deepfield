import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { CodingWorkspaceHost } from './workspace-host.js';
import { openCodingExecution } from './execution-task.js';
import { FakeAuditSink } from '@deepfield/base/tools/runtime';
import { createToolRuntime } from '../../worker/tools/tool-runtime.js';
import type { HostClient } from '../../worker/host-client.js';

const root = process.env.DEEPFIELD_EXECUTION_INTERACTIVE_ROOT;
test.runIf(Boolean(root))('host retains the parent VM through writable child followup and publishes only the parent candidate', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'coding-child-live-'));
  const source = join(storage, 'source'); await mkdir(source);
  await writeFile(join(source, 'answer.js'), 'module.exports = () => 1;\n');
  await symlink('answer.js', join(source, 'entry.js'));
  await mkdir(join(source, 'scripts')); await symlink('scripts', join(source, 'tools'));
  const host = new CodingWorkspaceHost(join(storage, 'private'), [], id => id === 'conversation');
  const runtime = { executable: process.env.DEEPFIELD_EXECUTION_INTERACTIVE_HELPER!, runtimeRoot: process.env.DEEPFIELD_EXECUTION_RUNTIME_ROOT!, kernel: join(root!, 'vmlinux'), supervisor: resolve('apps/desktop/native/execution/guest-supervisor.py'), storage };
  const stops: string[] = [];
  const child = (operation: 'start' | 'finish' | 'result' | 'integrate', runId: string, extra = {}) => host.child('parent', { operation, taskId: 'task', runId, toolCallId: `${operation}:${runId}`, ...extra });
  try {
    await host.initialize(); await host.choose('conversation', async () => source);
    await host.begin('parent', 'conversation', (snapshot, signal) => openCodingExecution({ snapshot, signal, runtime: { ...runtime, slotId: 'slot-0' },
      childRuntime: async () => ({ runtime: { ...runtime, slotId: 'slot-1' }, release: state => { stops.push(state ?? 'unknown'); } }),
    }));
    expect(await host.call('parent', { operation: 'exec', command: 'printf alive > /tmp/parent-alive', timeoutSeconds: 3 }, 'parent-init')).toMatchObject({ exitCode: 0 });
    const tools = createToolRuntime({ audit: new FakeAuditSink(), codingHost: { request: async (_method: string, payload: any) =>
      ({ result: await host.call(payload.chatRequestId, payload.command, payload.toolCallId) }) } as unknown as HostClient })
      .createAgentTools({ traceId: 'parent', actor: 'main_agent', coding: { chatRequestId: 'parent' } });
    const listing = await tools.find(tool => tool.name === 'list_files')!.execute('list-links', { path: '.' });
    expect(JSON.parse((listing.content[0] as { text: string }).text)).toMatchObject({ entries: expect.arrayContaining([
      { path: 'entry.js', kind: 'symlink', bytes: 0, target: 'answer.js' },
      { path: 'tools', kind: 'symlink', bytes: 0, target: 'scripts' },
    ]) });
    await child('start', 'one');
    const first = await host.call('parent', { operation: 'read', path: 'answer.js' }, 'read-one', 'one') as { version: string };
    await host.call('parent', { operation: 'write', path: 'answer.js', text: 'module.exports = () => 2;\n', expectedVersion: first.version }, 'write-one', 'one');
    await child('finish', 'one', { successful: true });
    expect(await host.call('parent', { operation: 'read', path: 'answer.js' }, 'parent-before')).toMatchObject({ text: 'module.exports = () => 1;\n' });
    expect(await child('start', 'two', { previousRunId: 'one', previousSuccessful: true })).toMatchObject({ previousChangesRetained: true });
    const previous = await host.call('parent', { operation: 'read', path: 'answer.js' }, 'read-two', 'two') as { text: string; version: string };
    expect(previous.text).toBe('module.exports = () => 2;\n');
    await host.call('parent', { operation: 'write', path: 'answer.js', text: 'module.exports = () => 42;\n', expectedVersion: previous.version }, 'write-two', 'two');
    expect(await host.call('parent', { operation: 'exec', command: 'node -e "if(require(\'./answer\')()!==42)process.exit(1)"', timeoutSeconds: 3 }, 'verify-child', 'two')).toMatchObject({ exitCode: 0 });
    expect(await host.call('parent', { operation: 'exec', command: 'node -e "if(require(\'./entry\')()!==42)process.exit(1)" && test -L tools && test -d tools', timeoutSeconds: 3 }, 'verify-child-links', 'two')).toMatchObject({ exitCode: 0 });
    await child('finish', 'two', { successful: true });
    expect(await child('result', 'two')).toMatchObject({ status: 'completed', files: [{ path: 'answer.js' }], diff: expect.stringContaining('42') });
    expect(await child('integrate', 'two')).toMatchObject({ outcome: 'committed' });
    expect(await host.call('parent', { operation: 'exec', command: 'test "$(cat /tmp/parent-alive)" = alive && node -e "if(require(\'./answer\')()!==42)process.exit(1)"', timeoutSeconds: 3 }, 'verify-parent')).toMatchObject({ exitCode: 0 });
    await host.end('parent');
    expect(stops).toEqual(['stopped', 'stopped']);
    expect(host.result('conversation')).not.toBeNull();
    expect(await readFile(join(source, 'answer.js'), 'utf8')).toBe('module.exports = () => 1;\n');
    await expect(host.child('parent', { operation: 'start', taskId: 'late', runId: 'late', toolCallId: 'late' })).rejects.toThrow('workspace_scope_revoked');
  } finally {
    host.cancel('parent'); await host.dispose();
    async function unlock(path: string) { await chmod(path, 0o700); for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await unlock(join(path, entry.name)); }
    await unlock(storage); await rm(storage, { recursive: true, force: true });
  }
}, 180_000);

test.runIf(Boolean(root))('three real VM slots preserve sibling work across cancellation and integrate two independent results', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'coding-parallel-live-'));
  const source = join(storage, 'source'); await mkdir(source);
  await writeFile(join(source, 'a.js'), 'module.exports = 1;\n');
  await writeFile(join(source, 'b.js'), 'module.exports = 1;\n');
  const { ExecutionRuntimeManager } = await import('../execution/runtime-manager.js');
  const { configureTraceCollector, createTraceCollector, startTraceSpan } = await import('@deepfield/base/trace/runtime');
  const events: any[] = [], collector = createTraceCollector(event => { events.push(event); });
  configureTraceCollector(collector);
  const span = startTraceSpan('request', 'parallel-parent');
  const manager = new ExecutionRuntimeManager(root!, join(storage, 'runtime'));
  const parentLease = await manager.acquire();
  const host = new CodingWorkspaceHost(join(storage, 'private'), [], id => id === 'conversation');
  const child = (operation: 'start' | 'finish' | 'result' | 'integrate' | 'cancel', taskId: string, runId: string, extra = {}) => host.child('parallel-parent', { operation, taskId, runId, toolCallId: `${operation}:${runId}`, ...extra });
  const started = Date.now();
  try {
    await host.initialize(); await host.choose('conversation', async () => source);
    await host.begin('parallel-parent', 'conversation', (snapshot, signal) => openCodingExecution({ snapshot, signal,
      runtime: { ...parentLease.runtime, storage: join(storage, 'runs') }, childRuntime: () => manager.acquireChild(parentLease),
    }));
    await host.call('parallel-parent', { operation: 'exec', command: 'printf alive > /tmp/parent-alive; printf parent > note.txt', timeoutSeconds: 3 }, 'init');
    await Promise.all([child('start', 'a', 'one'), child('start', 'b', 'two')]);
    expect(manager.getStatus().activeTasks).toBe(3);
    await host.call('parallel-parent', { operation: 'exec', command: 'printf discard > /tmp/child-only; printf invalid > a.js', timeoutSeconds: 3 }, 'discard', 'one');
    await child('cancel', 'a', 'one');
    expect(manager.getStatus().activeTasks).toBe(2);
    expect(await host.call('parallel-parent', { operation: 'exec', command: 'test ! -e /tmp/child-only && node -e "if(require(\'./a\')!==1)process.exit(1)"', timeoutSeconds: 3 }, 'sibling-alive', 'two')).toMatchObject({ exitCode: 0 });
    await child('start', 'a', 'three', { previousRunId: 'one', previousSuccessful: false });
    expect(manager.getStatus().activeTasks).toBe(3);
    await Promise.all([['three', 'a.js', 2], ['two', 'b.js', 3]].map(async ([runId, path, value]) => {
      const read = await host.call('parallel-parent', { operation: 'read', path: String(path) }, `read:${runId}`, String(runId)) as { version: string };
      await host.call('parallel-parent', { operation: 'write', path: String(path), text: `module.exports = ${value};\n`, expectedVersion: read.version }, `write:${runId}`, String(runId));
      expect(await host.call('parallel-parent', { operation: 'exec', command: `node -e "if(require('./${path}')!==${value})process.exit(1)"`, timeoutSeconds: 3 }, `verify:${runId}`, String(runId))).toMatchObject({ exitCode: 0 });
    }));
    await Promise.all([child('finish', 'a', 'three', { successful: true }), child('finish', 'b', 'two', { successful: true })]);
    for (const [taskId, runId] of [['a', 'three'], ['b', 'two']]) {
      await child('result', taskId!, runId!);
      expect(await child('integrate', taskId!, runId!)).toMatchObject({ outcome: 'committed' });
    }
    expect(await host.call('parallel-parent', { operation: 'exec', command: 'test "$(cat /tmp/parent-alive)" = alive && test "$(cat note.txt)" = parent && node -e "if(require(\'./a\')+require(\'./b\')!==5)process.exit(1)"', timeoutSeconds: 3 }, 'verify-parent')).toMatchObject({ exitCode: 0 });
    await host.end('parallel-parent'); parentLease.release('stopped');
    expect(manager.getStatus().activeTasks).toBe(0);
    expect(await readFile(join(source, 'a.js'), 'utf8')).toBe('module.exports = 1;\n');
    expect(host.result('conversation')?.changes.map(file => file.path).sort()).toEqual(['a.js', 'b.js', 'note.txt']);
    span.end('succeeded'); await collector.close();
    const integrations = events.filter(event => event.type === 'span.end' && event.stage === 'coding.integrate');
    expect(integrations).toHaveLength(2);
    expect(integrations.every(event => event.status === 'succeeded' && event.rootTraceId === span.context.rootTraceId)).toBe(true);
    expect(new Set(integrations.map(event => event.executionId)).size).toBe(1);
    expect(events.some(event => event.stage === 'coding.checkpoint' && event.type === 'span.state' && event.receiptId && event.revision !== undefined)).toBe(true);
    console.info(JSON.stringify({ threeVmSlots: true, cancellationIsolated: true, elapsedMs: Date.now() - started, parentKeptAlive: true }));
  } finally {
    host.cancel('parallel-parent'); await host.dispose(); await collector.close(); configureTraceCollector(undefined);
    async function unlock(path: string) { await chmod(path, 0o700); for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await unlock(join(path, entry.name)); }
    await unlock(storage); await rm(storage, { recursive: true, force: true });
  }
}, 180_000);
