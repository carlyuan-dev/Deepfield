import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createExecutionReceiptStore } from './receipt-store.js';
import { ExecutionTask } from '@deepfield/base/execution/runtime';
import { createWorkspaceBudget } from './workspace-content-store.js';
import type { ExecutionSessionPort } from '@deepfield/base/execution';
it('refuses a new durable intent when the task-group quota cannot hold it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'receipt-quota-'));
  try {
    const receipt = { taskId: 'task', generation: 'one', operationId: 'write', fingerprint: 'digest', state: 'pending' as const };
    const store = createExecutionReceiptStore(root, createWorkspaceBudget(root, 10));
    await expect(store.put(receipt)).rejects.toThrow('workspace_storage_limit');
    expect(await store.get(receipt, 'write')).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});
it('retains pending intent across store recreation and separates generations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'execution-receipt-'));
  try {
    const receipt = { taskId: 'task', generation: 'one', operationId: 'write', fingerprint: 'digest', state: 'pending' as const };
    await createExecutionReceiptStore(root).put(receipt);
    expect(await createExecutionReceiptStore(root).get(receipt, 'write')).toEqual(receipt);
    expect(await createExecutionReceiptStore(root).get({ ...receipt, generation: 'two' }, 'write')).toBeUndefined();
    const completed = { ...receipt, state: 'completed' as const, result: { version: 'new-version' } };
    await createExecutionReceiptStore(root).put(completed);
    expect(await createExecutionReceiptStore(root).get(receipt, 'write')).toEqual(completed);
  } finally { await rm(root, { recursive: true, force: true }); }
});
it.each(['committed', 'rolled_back'] as const)('reopening durable %s integration returns its outcome without executing again', async outcome => {
  const root = await mkdtemp(join(tmpdir(), 'integration-receipt-'));
  let calls = 0;
  const result = outcome === 'committed'
    ? { outcome, revision: 2, digest: 'a'.repeat(64) }
    : { outcome, revision: 1, digest: 'b'.repeat(64), error: 'integration_failed' as const };
  const unsupported = async (): Promise<never> => { throw new Error('not used'); };
  const session: ExecutionSessionPort = { read: unsupported, list: unsupported, search: unsupported, write: unsupported, exec: unsupported, close: unsupported, cancel: unsupported,
    integrate: async () => { calls++; return result; } };
  const reopen = () => new ExecutionTask({ identity: { taskId: 'parent', generation: 'same-live-vm' }, session, receipts: createExecutionReceiptStore(root), fingerprint: JSON.stringify });
  const input = { kind: 'integrate' as const, checkpointId: 'private-tree', expectedRevision: 1, expectedDigest: 'b'.repeat(64) };
  try {
    expect(await reopen().mutate('merge', input)).toEqual(result);
    expect(await reopen().mutate('merge', input)).toEqual(result);
    expect(calls).toBe(1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
