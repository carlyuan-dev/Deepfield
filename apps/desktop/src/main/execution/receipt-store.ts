import type { WorkspaceBudget } from './workspace-content-store.js';
import { constants } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ExecutionIdentity, ExecutionReceipt, ExecutionReceiptStore } from '@deepfield/base/execution';

/** Root is a fresh private task directory, supplied by the trusted owner. */
export function createExecutionReceiptStore(root: string, budget?: WorkspaceBudget): ExecutionReceiptStore {
  function path(identity: ExecutionIdentity, id: string) {
    return join(root, 'operation-' + createHash('sha256').update(JSON.stringify([identity.taskId, identity.generation, id])).digest('hex') + '.json');
  }
  return {
    async get(identity, operationId) {
      let file;
      try { file = await open(path(identity, operationId), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
      try {
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size > 512 * 1024) throw new Error('execution_receipt_invalid');
        const value = JSON.parse(await file.readFile('utf8')) as ExecutionReceipt;
        if (value.taskId !== identity.taskId || value.generation !== identity.generation || value.operationId !== operationId
          || typeof value.fingerprint !== 'string' || !['pending', 'completed', 'rejected', 'unknown'].includes(value.state)) throw new Error('execution_receipt_invalid');
        if (value.state === 'rejected' && (typeof value.rejectionCode !== 'string' || value.rejectionCode.length > 200)) throw new Error('execution_receipt_invalid');
        if (value.state === 'completed') {
          const result = value.result;
          const valid = result && (('outcome' in result && Number.isSafeInteger(result.revision) && result.revision >= 0 && /^[a-f0-9]{64}$/.test(result.digest)
              && (result.outcome === 'committed' && !('error' in result) || result.outcome === 'rolled_back' && result.error === 'integration_failed'))
            || ('version' in result && typeof result.version === 'string')
            || ('exitCode' in result && Number.isInteger(result.exitCode) && typeof result.output === 'string'
              && typeof result.timedOut === 'boolean' && typeof result.truncated === 'boolean'));
          if (!valid) throw new Error('execution_receipt_invalid');
        }
        return value;
      } finally { await file.close(); }
    },
    async put(receipt) {
      const content = JSON.stringify(receipt);
      if (Buffer.byteLength(content) > 512 * 1024) throw new Error('execution_receipt_limit');
      const release = await budget?.reserve(Buffer.byteLength(content));
      const mutate = <T>(action: () => Promise<T>) => budget ? budget.mutate(action) : action();
      const temporary = join(root, `operation-pending-${randomUUID()}.tmp`);
      try {
        const file = await mutate(() => open(temporary, 'wx', 0o600));
        try { await file.writeFile(content); await file.sync(); }
        finally { await file.close(); }
        await mutate(() => rename(temporary, path(receipt, receipt.operationId)));
        const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { await directory.sync(); } finally { await directory.close(); }
      } finally { await mutate(() => rm(temporary, { force: true })); release?.(); }
    },
  };
}
