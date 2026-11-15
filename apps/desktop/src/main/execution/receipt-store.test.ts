import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createExecutionReceiptStore } from './receipt-store.js';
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
