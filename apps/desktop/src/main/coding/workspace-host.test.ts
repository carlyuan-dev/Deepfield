import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { CodingWorkspaceHost } from './workspace-host.js';
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'coding-host-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'project'); await mkdir(source);
  await writeFile(join(source, 'data.txt'), 'first\nneedle\n');
  await writeFile(join(source, '.env'), 'SECRET');
  const storage = join(root, 'private');
  const host = new CodingWorkspaceHost(storage, [], id => ['a', 'b'].includes(id));
  await host.initialize(); cleanups.push(() => host.dispose());
  return { root, source, storage, host };
}
it('uses a fresh copy per request and keeps directory selection bound to its conversation', async () => {
  const { host, source, storage } = await setup();
  const view = await host.choose('a', async () => source);
  expect(view).toMatchObject({ files: 1, omitted: 1, name: 'project' });
  expect(await host.begin('unbound', 'b')).toBeUndefined();
  await expect(host.call('unbound', { operation: 'read', path: 'data.txt' })).rejects.toThrow('workspace_scope_revoked');
  const first = await host.begin('one', 'a');
  expect(await host.call('one', { operation: 'read', path: 'data.txt' })).toMatchObject({ text: 'first\nneedle\n' });
  await expect(host.choose('a', async () => source)).rejects.toThrow('workspace_busy');
  expect(await host.call('one', { operation: 'search', path: '.', query: 'needle' })).toEqual({ matches: [{ path: 'data.txt', line: 2, text: 'needle' }], truncated: false });
  host.cancel('one');
  await expect(host.call('one', { operation: 'read', path: 'data.txt' })).rejects.toThrow('workspace_scope_revoked');
  await host.end('one');
  await writeFile(join(source, 'data.txt'), 'second');
  const second = await host.begin('two', 'a');
  expect(second?.generation).not.toBe(first?.generation);
  expect(await host.call('two', { operation: 'read', path: 'data.txt' })).toMatchObject({ text: 'second' });
  await host.end('two');
  expect(await readdir(storage)).toEqual([]);
  host.clear('a');
  expect(await host.begin('after-clear', 'a')).toBeUndefined();
});
it('does not restore permissions after restart or complete a stale folder dialog after conversation deletion', async () => {
  const { host, source, storage } = await setup();
  await host.choose('a', async () => source);
  const restarted = new CodingWorkspaceHost(storage, [], () => true);
  expect(restarted.get('a')).toBeNull();
  let finish!: (path: string) => void;
  const selection = host.choose('b', () => new Promise(resolve => { finish = resolve; }));
  await host.forget('b'); finish(source);
  await expect(selection).rejects.toThrow('workspace_conversation_unavailable');
});
it('rejects selecting a credential directory itself, its descendant, or a case variant', async () => {
  const { host, source } = await setup();
  for (const name of ['.aws', '.AWS', '.git', '.codex']) {
    const secret = join(source, name); await mkdir(join(secret, 'nested'), { recursive: true });
    await writeFile(join(secret, 'credentials'), 'DO_NOT_READ');
    for (const path of [secret, join(secret, 'nested')]) await expect(host.choose('a', async () => path)).rejects.toThrow('workspace_protected_source');
    await rm(secret, { recursive: true });
  }
  await writeFile(join(source, '.ENV'), 'SECRET');
  expect(await host.choose('a', async () => source)).toMatchObject({ files: 1 });
});

it('does not transfer a folder grant to a replacement directory at the same path', async () => {
  const { host, source, root } = await setup();
  await host.choose('a', async () => source);
  await rename(source, join(root, 'old-project'));
  await mkdir(source); await writeFile(join(source, 'data.txt'), 'DIFFERENT_PROJECT');
  await expect(host.begin('changed', 'a')).rejects.toThrow('workspace_source_changed');
  await expect(host.call('changed', { operation: 'read', path: 'data.txt' })).rejects.toThrow('workspace_scope_revoked');
});

it('a read-only selection cannot write or run commands even with a tool call id', async () => {
  const { host, source } = await setup();
  await host.choose('a', async () => source); await host.begin('read-only', 'a');
  await expect(host.call('read-only', { operation: 'write', path: 'data.txt', text: 'overwritten', expectedVersion: null }, 'write')).rejects.toThrow('execution_not_authorized');
  await expect(host.call('read-only', { operation: 'exec', command: 'touch effect', timeoutSeconds: 1 }, 'exec')).rejects.toThrow('execution_not_authorized');
  expect(await host.call('read-only', { operation: 'read', path: 'data.txt' })).toMatchObject({ text: 'first\nneedle\n' });
});

it('retains dependency failure diagnostics without publishing candidates and only removes a proven stopped copy', async () => {
  const { readFile } = await import('node:fs/promises');
  const { host, source, storage } = await setup(); await host.choose('a', async () => source);
  for (const [index, receipt] of [{ stop: 'stopped' }, { stop: 'unknown' }, { stop: 'unknown', started: false }].entries()) {
    const stop = receipt.started === false ? 'stopped' : receipt.stop;
    let snapshotPath = '';
    await expect(host.begin(`prepare-${index}`, 'a', async snapshot => {
      snapshotPath = snapshot.storagePath;
      await writeFile(join(snapshotPath, 'dependency-preparation-error.json'), JSON.stringify({ error: 'missing_dependency' }));
      throw Object.assign(new Error('Python 依赖安装失败'), { dependencyPreparation: true, receipt });
    })).rejects.toThrow('Python 依赖安装失败');
    expect(host.result('a')).toBeNull();
    expect(JSON.parse(await readFile(join(snapshotPath, 'execution-result.json'), 'utf8'))).toMatchObject({ status: 'failed', stop });
    expect(await readdir(snapshotPath)).toContain('dependency-preparation-error.json');
    expect((await readdir(snapshotPath)).includes('work')).toBe(stop === 'unknown');
  }
  expect(await readdir(storage)).toHaveLength(3);
});

it('searching a large editable tree preserves the session budget and forwards the continuation cursor', async () => {
  const { openCodingExecution } = await import('./execution-task.js');
  const { createHash } = await import('node:crypto');
  const { ExecutionRejectedError } = await import('@deepfield/base/execution');
  const { host, source, storage } = await setup();
  await host.choose('a', async () => source);
  const files = new Map(Array.from({ length: 250 }, (_, index) => [`file-${String(index).padStart(3, '0')}.txt`, `needle ${index}`]));
  const version = (text: string) => createHash('sha256').update(text).digest('hex');
  let operations = 0;
  const admit = () => { if (++operations > 119) throw new ExecutionRejectedError('execution_operation_budget_exhausted'); };
  await host.begin('editable-search', 'a', (snapshot, signal) => openCodingExecution({ snapshot, signal,
    runtime: { executable: '/unused', runtimeRoot: '/unused', kernel: '/unused', supervisor: '/unused', storage },
    factory: { prepare: async request => request, start: async () => ({ runId: 'task', generation: 'generation',
      read: async path => { admit(); const text = files.get(path)!; return { text, version: version(text) }; },
      list: async () => { admit(); return [...files].map(([path, text]) => ({ path, kind: 'file' as const, bytes: text.length })); },
      search: async (_path: string, _query: string, offset: number, limit: number) => { admit(); return { matches: [...files].slice(offset, offset + limit).map(([path, text]) => ({ path, line: 1, text })), truncated: false, nextOffset: offset + limit }; },
      write: async (path, text) => { admit(); files.set(path, text); return { version: version(text) }; },
      exec: async () => { admit(); return { version: 1, exitCode: 0, timedOut: false, output: files.get('file-000.txt')!, truncated: false, outputBytes: 7, retainedBytes: 7 }; },
      close: async () => ({ runId: 'task', generation: 'generation', storagePath: storage, status: 'cancelled', stop: 'stopped' }),
      cancel: async () => ({ runId: 'task', generation: 'generation', storagePath: storage, status: 'cancelled', stop: 'stopped' }),
    }) },
  }));
  expect(await host.call('editable-search', { operation: 'search', path: '.', query: 'needle', offset: 200, limit: 2 })).toEqual({
    matches: [{ path: 'file-200.txt', line: 1, text: 'needle 200' }, { path: 'file-201.txt', line: 1, text: 'needle 201' }], truncated: false, nextOffset: 202,
  });
  for (let index = 0; index < 116; index++) await host.call('editable-search', { operation: 'read', path: 'file-000.txt' });
  await host.call('editable-search', { operation: 'write', path: 'file-000.txt', text: 'updated', expectedVersion: version('needle 0') }, 'edit');
  expect(await host.call('editable-search', { operation: 'exec', command: 'cat file-000.txt', timeoutSeconds: 1 }, 'verify')).toMatchObject({ exitCode: 0, output: 'updated' });
  expect(operations).toBe(119);
  await expect(host.call('editable-search', { operation: 'read', path: 'file-000.txt' })).rejects.toThrow('execution_operation_budget_exhausted');
});
