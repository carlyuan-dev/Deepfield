import { BaseError } from '../errors/index.js';
import { ExecutionRejectedError } from './index.js';
import type { ExecutionReadPageOptions, ExecutionListPageOptions, ExecutionSearchPageOptions, ExecutionIdentity, ExecutionMutation, ExecutionMutationResult, ExecutionReceipt, ExecutionReceiptStore, ExecutionSessionPort, ExecutionTerminal } from './index.js';
export type * from './index.js';

/** A host constructs one owner per task. Read-only delegates are separate bound ports;
 * consumers cannot turn a summary, operation ID or generation into a new grant.
 */
export class ExecutionTask {
  private state: 'active' | 'closing' | 'stopped' | 'unknown' = 'active';
  private tail: Promise<unknown> = Promise.resolve();
  private terminal: Promise<ExecutionTerminal> | undefined;
  private calls = 0;
  private cancellation: Promise<ExecutionTerminal> | undefined;
  private uncertain = false;
  constructor(private readonly options: {
    identity: ExecutionIdentity; session: ExecutionSessionPort; receipts: ExecutionReceiptStore;
    fingerprint(input: ExecutionMutation): string;
    maxOperations?: number;
  }) {}
  get status() { return this.state; }
  private assertActive() { if (this.state !== 'active') throw new BaseError('execution_scope_closed', 'business'); }
  private async serial<T>(operation: () => Promise<T>): Promise<T> {
    this.assertActive();
    if (++this.calls > (this.options.maxOperations ?? 120)) return Promise.reject(new BaseError('execution_operation_limit', 'resource'));
    const current = this.tail.then(async () => { this.assertActive(); return operation(); });
    this.tail = current.catch(() => {});
    return current;
  }
  read(path: string) {
    return this.serial(async () => { const value = await this.options.session.read(path); this.assertActive(); return value; });
  }
  list(path: string) {
    return this.serial(async () => { const value = await this.options.session.list(path); this.assertActive(); return value; });
  }
  search(path: string, query: string, offset = 0, limit = 100) {
    return this.serial(async () => { const value = await this.options.session.search(path, query, offset, limit); this.assertActive(); return value; });
  }
  readPage(path: string, options?: ExecutionReadPageOptions) {
    return this.serial(async () => {
      if (!this.options.session.readPage) throw new ExecutionRejectedError('execution_read_page_unsupported');
      const result = await this.options.session.readPage(path, options); this.assertActive(); return result;
    });
  }
  listPage(path: string, options?: ExecutionListPageOptions) {
    return this.serial(async () => {
      if (!this.options.session.listPage) throw new ExecutionRejectedError('execution_list_page_unsupported');
      const result = await this.options.session.listPage(path, options); this.assertActive(); return result;
    });
  }
  searchPage(path: string, query: string, options?: ExecutionSearchPageOptions) {
    return this.serial(async () => {
      if (!this.options.session.searchPage) throw new ExecutionRejectedError('execution_search_page_unsupported');
      const result = await this.options.session.searchPage(path, query, options); this.assertActive(); return result;
    });
  }
  checkpoint() {
    return this.serial(async () => {
      if (!this.options.session.checkpoint) throw new ExecutionRejectedError('execution_checkpoint_unsupported');
      const result = await this.options.session.checkpoint(); this.assertActive(); return result;
    });
  }
  mutate(operationId: string, input: ExecutionMutation): Promise<ExecutionMutationResult> {
    return this.serial(async () => {
      if (!operationId || operationId.length > 200) throw new BaseError('execution_invalid_operation', 'input');
      const identity = this.options.identity, fingerprint = this.options.fingerprint(input);
      const saved = await this.options.receipts.get(identity, operationId);
      this.assertActive();
      if (saved) {
        if (saved.fingerprint !== fingerprint || saved.taskId !== identity.taskId || saved.generation !== identity.generation) throw new BaseError('execution_operation_conflict', 'input');
        if (saved.state === 'completed' && saved.result) return saved.result;
        if (saved.state === 'rejected' && saved.rejectionCode) throw new ExecutionRejectedError(saved.rejectionCode);
        this.state = 'unknown'; this.uncertain = true;
        throw new BaseError('execution_reconcile_required', 'business');
      }
      const receipt: ExecutionReceipt = { ...identity, operationId, fingerprint, state: 'pending' };
      // A failed intent write must prevent dispatch. Never auto-retry side effects.
      await this.options.receipts.put(receipt);
      this.assertActive();
      let result: ExecutionMutationResult;
      try {
        if (input.kind === 'integrate' && !this.options.session.integrate) throw new ExecutionRejectedError('execution_integration_unsupported');
        result = input.kind === 'integrate' ? await this.options.session.integrate!(input) : input.kind === 'write'
          ? await this.options.session.write(input.path, input.text, input.expectedVersion)
          : await this.options.session.exec(input.command, input.timeoutSeconds);
        await this.options.receipts.put({ ...receipt, state: 'completed', result });
      } catch (cause) {
        if (cause instanceof ExecutionRejectedError) {
          try {
            await this.options.receipts.put({ ...receipt, state: 'rejected', rejectionCode: cause.code });
          } catch (storageError) {
            this.uncertain = true; this.state = 'unknown';
            throw new BaseError('execution_receipt_failed', 'external', { operationId }, { cause: storageError });
          }
          throw cause;
        }
        this.uncertain = true;
        if (this.state === 'active') this.state = 'unknown';
        try { await this.options.receipts.put({ ...receipt, state: 'unknown' }); }
        catch { /* Durable pending intent remains a reconciliation barrier. */ }
        throw new BaseError('execution_outcome_unconfirmed', 'external', { operationId }, { cause });
      }
      if (this.cancellation || this.state === 'stopped' || this.state === 'unknown') throw new BaseError('execution_scope_closed', 'business');
      return result;
    });
  }
  private finish(cancel: boolean): Promise<ExecutionTerminal> {
    if (cancel && !this.cancellation && this.state !== 'stopped') {
      this.cancellation = this.options.session.cancel();
      this.cancellation.catch(() => {});
    }
    if (this.terminal) return this.terminal;
    const wasUnknown = this.state === 'unknown';
    this.state = 'closing';
    // Cancellation bypasses the queue to stop an in-flight command. Graceful
    // close drains it; queued operations see closing and never dispatch.
    this.terminal = (async () => {
      try {
        if (!cancel) await this.tail;
        const result = this.cancellation ? await this.cancellation : wasUnknown || this.uncertain ? await this.options.session.cancel() : await this.options.session.close();
        this.state = result.stop === 'stopped' ? 'stopped' : 'unknown';
        if (this.cancellation || wasUnknown || this.uncertain || result.stop !== 'stopped') return { stop: result.stop };
        return result;
      } catch (cause) {
        this.state = 'unknown';
        throw new BaseError('execution_stop_unconfirmed', 'external', undefined, { cause });
      }
    })();
    return this.terminal;
  }
  close() { return this.finish(false); }
  cancel() { return this.finish(true); }
}
