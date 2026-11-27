import type { ExecutionWorkspacePaths } from '@deepfield/base/execution';
import { createHash } from 'node:crypto';
import { ExecutionRejectedError, type ExecutionReceipt, type ExecutionReceiptStore } from '@deepfield/base/execution';
import type { InteractiveCommandResult } from '../execution/interactive-session.js';
import { currentTrace, startTraceSpan } from '@deepfield/base/trace/runtime';

export interface BaselineInput {
  operationId: string; scopeId: string; generation: string;
  baselineDigest: string; environmentId: string; command: string; timeoutSeconds: number;
}
export interface BaselineResult extends InteractiveCommandResult {
  workspacePaths?: ExecutionWorkspacePaths;
  workspace: 'baseline'; baselineDigest: string; environmentId: string; commandDigest: string;
  executionId: string; executionGeneration: string; stop: 'stopped';
  elapsedMs: number; preparationMs: number; commandMs: number; cleanupMs: number;
}
interface BaselineSession {
  runId: string; generation: string; workspacePaths?: ExecutionWorkspacePaths;
  exec(command: string, timeout: number): Promise<InteractiveCommandResult>;
  /** Discard the auxiliary session; must never export a candidate. */
  cancel(): Promise<{ stop: 'stopped' | 'unknown' }>;
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/** One root-owned auxiliary command. Intent precedes runtime acquisition; replay
 * reads the durable receipt and never recreates an uncertain workload. */
export class BaselineExecutionOwner {
  private readonly controller = new AbortController();
  private active: { key: string; scopeId: string; fingerprint: string; work: Promise<BaselineResult> } | undefined;
  private uncertain = false;
  private closed = false;
  constructor(private readonly options: { receipts: ExecutionReceiptStore; signal: AbortSignal; deadline: number }) {}

  execute(input: BaselineInput, open: (signal: AbortSignal) => Promise<BaselineSession>, scopeSignal?: AbortSignal): Promise<BaselineResult> {
    if (this.closed || this.options.signal.aborted) return Promise.reject(new Error('execution_scope_closed'));
    if (this.uncertain) return Promise.reject(new Error('execution_reconcile_required'));
    if (!input.operationId || input.operationId.length > 200 || !input.scopeId || !input.generation ||
        !/^[a-f0-9]{64}$/.test(input.baselineDigest) || !/^[a-f0-9]{64}$/.test(input.environmentId) ||
        !input.command || input.command.length > 16384 || !Number.isFinite(input.timeoutSeconds) || input.timeoutSeconds < 0.001 || input.timeoutSeconds > 30) {
      return Promise.reject(new ExecutionRejectedError('execution_invalid_operation'));
    }
    const key = JSON.stringify([input.scopeId, input.generation, input.operationId]);
    const fingerprint = digest(JSON.stringify(input));
    if (this.active) {
      if (this.active.key === key) return this.active.fingerprint === fingerprint ? this.active.work : Promise.reject(new Error('execution_operation_conflict'));
      return Promise.reject(new ExecutionRejectedError('execution_runtime_busy'));
    }
    const work = this.perform(input, fingerprint, open, scopeSignal);
    this.active = { key, scopeId: input.scopeId, fingerprint, work };
    void work.finally(() => { if (this.active?.work === work) this.active = undefined; }).catch(() => {});
    return work;
  }

  private async perform(input: BaselineInput, fingerprint: string, open: (signal: AbortSignal) => Promise<BaselineSession>, scopeSignal?: AbortSignal): Promise<BaselineResult> {
    const identity = { taskId: `baseline:${input.scopeId}`, generation: input.generation };
    const saved = await this.options.receipts.get(identity, input.operationId);
    if (saved) {
      if (saved.fingerprint !== fingerprint) throw new Error('execution_operation_conflict');
      if (saved.state === 'completed') {
        const result = saved.result as BaselineResult | undefined;
        if (!result || result.workspace !== 'baseline' || result.stop !== 'stopped' || result.baselineDigest !== input.baselineDigest ||
            result.environmentId !== input.environmentId || result.commandDigest !== digest(input.command) || result.version !== 1 ||
            typeof result.executionId !== 'string' || !result.executionId || typeof result.executionGeneration !== 'string' || !result.executionGeneration ||
            !Number.isInteger(result.exitCode) || typeof result.output !== 'string' || Buffer.byteLength(result.output) > 3 * 64 * 1024 || typeof result.timedOut !== 'boolean' || typeof result.truncated !== 'boolean' ||
            ![result.outputBytes, result.retainedBytes, result.elapsedMs, result.preparationMs, result.commandMs, result.cleanupMs].every(value => Number.isSafeInteger(value) && value >= 0) ||
            result.retainedBytes > 64 * 1024 || result.outputBytes < result.retainedBytes || result.elapsedMs !== result.preparationMs + result.commandMs + result.cleanupMs) throw new Error('execution_receipt_invalid');
        return result;
      }
      if (saved.state === 'rejected' && saved.rejectionCode) throw new ExecutionRejectedError(saved.rejectionCode);
      this.uncertain = true; throw new Error('execution_reconcile_required');
    }
    this.options.signal.throwIfAborted(); this.controller.signal.throwIfAborted(); scopeSignal?.throwIfAborted();
    if (Date.now() >= this.options.deadline) throw new ExecutionRejectedError('execution_deadline_exceeded');
    const receipt: ExecutionReceipt & { executionId?: string; executionGeneration?: string; baseline?: BaselineInput } = { ...identity, operationId: input.operationId, fingerprint, state: 'pending', baseline: { ...input } };
    await this.options.receipts.put(receipt);
    const lifetime = new AbortController();
    const timer = setTimeout(() => lifetime.abort(new Error('execution_deadline_exceeded')), Math.max(1, this.options.deadline - Date.now()));
    const signal = AbortSignal.any([this.options.signal, this.controller.signal, lifetime.signal, ...(scopeSignal ? [scopeSignal] : [])]);
    const started = Date.now(); let prepared = started, executed = started, stoppedAt = started;
    let session: BaselineSession | undefined, result: InteractiveCommandResult | undefined;
    let failure: unknown, stopped: 'stopped' | 'unknown' = 'stopped';
    const context = currentTrace();
    const span = (phase: string) => context ? startTraceSpan('stage', context.requestId, { stage: `coding.baseline.${phase}`, receiptId: input.operationId, artifactId: input.baselineDigest, ...(session ? { executionId: session.runId } : {}) }, context) : undefined;
    const preparation = span('prepare');
    let preparationDone = false;
    let commandSpan: ReturnType<typeof span>;
    try {
      signal.throwIfAborted();
      // Only the host-provided opener can select a trusted snapshot/environment.
      stopped = 'unknown';
      session = await open(signal); prepared = Date.now();
      receipt.executionId = session.runId; receipt.executionGeneration = session.generation;
      // Preserve the backend identity even if command/stop loses its reply.
      await this.options.receipts.put(receipt);
      preparation?.end('succeeded'); preparationDone = true;
      signal.throwIfAborted();
      commandSpan = span('command');
      result = await session.exec(input.command, input.timeoutSeconds); executed = Date.now();
      commandSpan?.end(result.timedOut || result.exitCode !== 0 ? 'failed' : 'succeeded'); commandSpan = undefined;
      signal.throwIfAborted();
    } catch (error) {
      failure = error;
      if (!preparationDone) preparation?.end('failed', 'execution_failed'); commandSpan?.end(signal.aborted ? 'cancelled' : 'failed', 'execution_failed');
      if (!session) {
        const startup = (error as { receipt?: { runId?: string; generation?: string; stop?: string } })?.receipt;
        if (startup?.runId && startup.generation) { receipt.executionId = startup.runId; receipt.executionGeneration = startup.generation; }
        if (startup?.stop === 'stopped') stopped = 'stopped';
      }
    } finally {
      if (session) {
        const stopSpan = span('stop');
        try { stopped = (await session.cancel()).stop; }
        catch (error) { failure ??= error; stopped = 'unknown'; }
        stopSpan?.end(stopped === 'stopped' ? 'succeeded' : 'unknown', stopped === 'stopped' ? undefined : 'execution_failed');
      }
      stoppedAt = Date.now(); clearTimeout(timer);
    }
    if (stopped !== 'stopped') {
      this.uncertain = true;
      try { await this.options.receipts.put({ ...receipt, state: 'unknown' }); } catch { /* Pending intent continues to bar replay. */ }
      throw new Error('execution_stop_unconfirmed', { cause: failure });
    }
    if (failure || !session || !result || signal.aborted) {
      const safeCode = (failure as { code?: string } | undefined)?.code ?? (failure instanceof Error ? failure.message : undefined);
      const rejectionCode = failure instanceof ExecutionRejectedError ? failure.code : signal.aborted ? 'execution_scope_closed'
        : safeCode && ['execution_runtime_busy', 'execution_scope_closed', 'execution_deadline_exceeded'].includes(safeCode) ? safeCode : 'execution_baseline_failed';
      try { await this.options.receipts.put({ ...receipt, state: 'rejected', rejectionCode }); }
      catch (error) { this.uncertain = true; throw new Error('execution_receipt_failed', { cause: error }); }
      throw new ExecutionRejectedError(rejectionCode);
    }
    const completed: BaselineResult = { ...result, ...(session.workspacePaths ? { workspacePaths: structuredClone(session.workspacePaths) } : {}), workspace: 'baseline', baselineDigest: input.baselineDigest, environmentId: input.environmentId,
      commandDigest: digest(input.command), executionId: session.runId, executionGeneration: session.generation, stop: 'stopped',
      elapsedMs: stoppedAt - started, preparationMs: prepared - started, commandMs: executed - prepared, cleanupMs: stoppedAt - executed };
    try { await this.options.receipts.put({ ...receipt, state: 'completed', result: completed }); }
    catch (error) { this.uncertain = true; throw new Error('execution_receipt_failed', { cause: error }); }
    return completed;
  }

  async waitScope(scopeId: string) {
    if (this.active?.scopeId === scopeId) await this.active.work.catch(() => {});
    if (this.uncertain) throw new Error('execution_stop_unconfirmed');
  }

  /** Called before the parent releases source references or publishes a result. */
  async close() {
    this.closed = true; this.controller.abort();
    await this.active?.work.catch(() => {});
    if (this.uncertain) throw new Error('execution_stop_unconfirmed');
  }
}
