import { expect, it } from 'vitest';
import { ExecutionTask, type ExecutionReceipt, type ExecutionSessionPort } from './runtime.js';
function fixture(overrides: Partial<ExecutionSessionPort> = {}, failStore = false) {
  let writes = 0, runs = 0, text = 'old', cancelled = 0, closes = 0;
  const receipts = new Map<string, ExecutionReceipt>();
  const task = new ExecutionTask({ identity: { taskId: 'task', generation: 'generation' }, fingerprint: JSON.stringify,
    receipts: { get: async (_, id) => receipts.get(id), put: async receipt => { if (failStore) throw new Error('disk full'); receipts.set(receipt.operationId, receipt); } },
    session: { read: async () => ({ text, version: text }), list: async () => [], search: async () => ({ matches: [], truncated: false }),
      write: async (_, next) => { writes++; text = next; return { version: next }; },
      exec: async () => { runs++; return { exitCode: 1, timedOut: false, output: 'expected failure', truncated: false }; },
      close: async () => { closes++; return { stop: 'stopped', artifactId: 'frozen' }; },
      cancel: async () => { cancelled++; return { stop: 'stopped' }; }, ...overrides },
  });
  return { task, receipts, counts: () => ({ writes, runs, cancelled, closes }) };
}
it.each(['committed', 'rolled_back'] as const)('persists %s integration and does not repeat a duplicate operation', async outcome => {
  let applied = 0;
  const result = outcome === 'committed'
    ? { outcome, revision: 2, digest: 'next' }
    : { outcome, revision: 1, digest: 'previous', error: 'integration_failed' as const };
  const x = fixture({ integrate: async () => { applied++; return result; } });
  const input = { kind: 'integrate' as const, checkpointId: 'host-owned-tree', expectedRevision: 1, expectedDigest: 'previous' };
  expect(await x.task.mutate('merge', input)).toEqual(result);
  expect(await x.task.mutate('merge', input)).toEqual(result);
  expect(applied).toBe(1);
  expect(x.receipts.get('merge')).toMatchObject({ state: 'completed', result });
  expect(await x.task.read('a')).toMatchObject({ text: 'old' });
});
it('unconfirmed integration closes the scope and never publishes a candidate', async () => {
  const x = fixture({ integrate: async () => { throw new Error('rollback unconfirmed'); } });
  await expect(x.task.mutate('merge', { kind: 'integrate', checkpointId: 'tree', expectedRevision: 1, expectedDigest: 'previous' })).rejects.toThrow('execution_outcome_unconfirmed');
  expect(x.receipts.get('merge')?.state).toBe('unknown');
  await expect(x.task.read('a')).rejects.toThrow('execution_scope_closed');
  expect(await x.task.close()).toEqual({ stop: 'stopped' });
});
it('persists results, returns duplicate operation facts without repeating side effects, and retains nonzero command output', async () => {
  const x = fixture(), input = { kind: 'write' as const, path: 'a', text: 'new', expectedVersion: 'old' };
  await x.task.mutate('write-1', input); await x.task.mutate('write-1', input);
  expect(await x.task.read('a')).toEqual({ text: 'new', version: 'new' });
  expect(x.counts().writes).toBe(1);
  await expect(x.task.mutate('write-1', { ...input, text: 'conflict' })).rejects.toThrow('execution_operation_conflict');
  expect(await x.task.mutate('test', { kind: 'exec', command: 'run tests', timeoutSeconds: 10 })).toMatchObject({ exitCode: 1, output: 'expected failure' });
  expect(await x.task.close()).toEqual({ stop: 'stopped', artifactId: 'frozen' });
});
it('never dispatches when durable intent storage fails', async () => {
  const x = fixture({}, true);
  await expect(x.task.mutate('one', { kind: 'exec', command: 'side effect', timeoutSeconds: 1 })).rejects.toThrow('disk full');
  expect(x.counts().runs).toBe(0);
});
it('blocks replay and candidate export after an unconfirmed operation', async () => {
  const x = fixture({ exec: async () => { throw new Error('lost connection after effect'); } });
  await expect(x.task.mutate('one', { kind: 'exec', command: 'side effect', timeoutSeconds: 1 })).rejects.toThrow('execution_outcome_unconfirmed');
  expect(x.receipts.get('one')?.state).toBe('unknown');
  await expect(x.task.read('a')).rejects.toThrow('execution_scope_closed');
  expect(await x.task.close()).toEqual({ stop: 'stopped' });
  expect(x.counts()).toMatchObject({ closes: 0, cancelled: 1 });
});
it('serializes mutations and escalates a pending close to cancellation without dispatching queued writes', async () => {
  let finish!: () => void, entered!: () => void;
  const running = new Promise<void>(resolve => { entered = resolve; });
  const x = fixture({ exec: async () => { entered(); await new Promise<void>(resolve => { finish = resolve; }); return { exitCode: 0, timedOut: false, output: '', truncated: false }; },
    cancel: async () => { finish(); return { stop: 'stopped' }; } });
  const command = x.task.mutate('cmd', { kind: 'exec', command: 'wait', timeoutSeconds: 1 });
  await running;
  const write = x.task.mutate('queued', { kind: 'write', path: 'a', text: 'bad', expectedVersion: 'old' });
  const closing = x.task.close();
  const cancelled = x.task.cancel();
  await expect(command).rejects.toThrow('execution_scope_closed');
  await expect(write).rejects.toThrow('execution_scope_closed');
  expect(await cancelled).toEqual({ stop: 'stopped' });
  expect(await closing).toEqual({ stop: 'stopped' });
  expect(x.counts().writes).toBe(0);
});

it('keeps a proven version rejection recoverable without replaying that operation', async () => {
  const { ExecutionRejectedError } = await import('./index.js');
  let attempts = 0;
  const x = fixture({ write: async (_, text) => { attempts++; if (text === 'stale') throw new ExecutionRejectedError('execution_version_conflict'); return { version: text }; } });
  const stale = { kind: 'write' as const, path: 'a', text: 'stale', expectedVersion: 'old' };
  await expect(x.task.mutate('old-write', stale)).rejects.toThrow('execution_version_conflict');
  await expect(x.task.mutate('old-write', stale)).rejects.toThrow('execution_version_conflict');
  expect(attempts).toBe(1);
  expect(await x.task.read('a')).toMatchObject({ text: 'old' });
  expect(await x.task.mutate('corrected-write', { ...stale, text: 'correct' })).toEqual({ version: 'correct' });
  expect(await x.task.close()).toMatchObject({ artifactId: 'frozen' });
});


it('optional paging ports retain task serialization and revoke completed reads after cancellation', async () => {
  let entered!: () => void, finish!: () => void;
  const running = new Promise<void>(resolve => { entered = resolve; });
  const value = { kind: 'text' as const, path: 'a', version: 'hash', bytes: 1, text: 'a', startByte: 0, endByte: 1, startLine: 1, endLine: 1, fragment: false, eof: true };
  const x = fixture({ readPage: async () => { entered(); await new Promise<void>(resolve => { finish = resolve; }); return value; }, cancel: async () => { finish(); return { stop: 'stopped' }; } });
  const pending = x.task.readPage('a'); await running; await x.task.cancel();
  await expect(pending).rejects.toThrow('execution_scope_closed');
  await expect(fixture().task.readPage('a')).rejects.toThrow('execution_read_page_unsupported');
});
