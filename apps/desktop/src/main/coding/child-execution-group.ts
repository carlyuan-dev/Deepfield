import type { CodingCommand } from '@deepfield/contracts';
import { ExecutionRejectedError } from '@deepfield/base/execution';
import { readWorkspaceEntry, mergeWorkspaceCheckpoints, validateWorkspaceCheckpoint, workspaceDigest, type WorkspaceCheckpoint } from '../execution/workspace-checkpoint.js';
import { deliveryExclusion } from './delivery-policy.js';
import type { openCodingExecution } from './execution-task.js';

type Parent = Awaited<ReturnType<typeof openCodingExecution>>;
type Child = Awaited<ReturnType<Parent['openChild']>>;
export interface CodingChildCommand {
  taskId: string; runId: string; operation: 'start' | 'finish' | 'cancel' | 'result' | 'integrate';
  previousRunId?: string; previousSuccessful?: boolean; successful?: boolean; toolCallId: string; offset?: number; limit?: number;
}
type Run = { taskId: string; runId: string; state: 'starting' | 'running' | 'closing' | 'completed' | 'integrated' | 'failed' | 'cancelled' | 'unknown';
  controller: AbortController; startWork?: Promise<unknown>; execution?: Child; mergeBase?: WorkspaceCheckpoint; result?: WorkspaceCheckpoint; integration?: unknown; reviewed?: Array<[number, number]> };

/** Host-owned lineage and grants. Model text never supplies a tree or a path. */
export class CodingChildExecutionGroup {
  private runs = new Map<string, Run>();
  private latest = new Map<string, string>();
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  private cancelled = new Map<string, string>();
  constructor(private parent: Parent, private assertActive: () => void, private originalPaths: ReadonlySet<string> = new Set()) {}
  private deliveryTree(tree: WorkspaceCheckpoint): WorkspaceCheckpoint {
    const files = tree.entries.filter(row => row.kind === 'file' && deliveryExclusion(row.path, this.originalPaths.has(row.path)) !== 'generated_cache');
    const entries = tree.entries.filter(row => row.kind === 'file' ? files.includes(row)
      : this.originalPaths.has(row.path) || files.some(file => file.path.startsWith(row.path + '/')) || deliveryExclusion(row.path + '/entry', false) !== 'generated_cache');
    return validateWorkspaceCheckpoint({ revision: tree.revision, entries, digest: workspaceDigest(entries) });
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.tail.then(() => { this.assertActive(); if (this.closed) throw new Error('workspace_scope_revoked'); return work(); });
    this.tail = pending.catch(() => {}); return pending;
  }
  private get(taskId: string, runId: string) {
    const run = this.runs.get(runId);
    if (!run || run.taskId !== taskId) throw new Error('coding_child_unavailable');
    return run;
  }
  private hasActive(taskId?: string) {
    return [...this.runs.values()].some(run => (!taskId || run.taskId === taskId) && ['starting', 'running', 'closing', 'unknown'].includes(run.state));
  }
  async command(input: CodingChildCommand): Promise<unknown> {
    if (input.operation === 'cancel') {
      const run = this.runs.get(input.runId);
      if (run && run.taskId !== input.taskId) throw new Error('coding_child_unavailable');
      this.cancelled.set(input.runId, input.taskId); run?.controller.abort();
      if (run?.state === 'completed') { run.state = 'cancelled'; delete run.result; run.reviewed = []; }
      if (!run) {
        const controller = new AbortController(); controller.abort();
        this.runs.set(input.runId, { taskId: input.taskId, runId: input.runId, state: 'cancelled', controller });
        this.latest.set(input.taskId, input.runId);
      }
      // Cancellation waits only for its own admission/stop, never a sibling's
      // slow VM startup in the group control queue.
      if (run?.startWork) await run.startWork.catch(() => {});
      const cancelled = this.get(input.taskId, input.runId);
      if (cancelled.state === 'integrated') return this.result(cancelled);
      let baselineFailure: unknown;
      if (cancelled.execution) try { await this.parent.waitBaseline(cancelled.execution.taskId); } catch (error) { baselineFailure = error; }
      if (cancelled.execution && ['starting', 'running', 'closing', 'completed'].includes(cancelled.state)) {
        cancelled.state = 'closing';
        try { await cancelled.execution.cancel(); }
        finally { cancelled.state = cancelled.execution.terminal?.stop === 'stopped' ? 'cancelled' : 'unknown'; }
      }
      delete cancelled.result; cancelled.reviewed = [];
      if (baselineFailure) { cancelled.state = 'unknown'; throw baselineFailure; }
      return this.result(cancelled);
    }
    return this.serial(async () => {
      if (input.operation === 'start') {
        if (this.cancelled.has(input.runId)) throw new ExecutionRejectedError('execution_child_cancelled');
        if (this.runs.has(input.runId)) {
          const existing = this.get(input.taskId, input.runId);
          if (existing.state === 'running') return { editable: true };
          throw new Error('coding_child_run_closed');
        }
        if (this.hasActive(input.taskId) || [...this.runs.values()].filter(run => ['starting', 'running', 'closing', 'unknown'].includes(run.state)).length >= 2) throw new Error('coding_child_busy');
        if (this.latest.get(input.taskId) !== input.previousRunId) throw new Error('coding_child_lineage_mismatch');
        const previous = input.previousRunId ? this.get(input.taskId, input.previousRunId) : undefined;
        const inherit = input.previousSuccessful === true && previous?.state === 'completed';
        const run: Run = { taskId: input.taskId, runId: input.runId, state: 'starting', controller: new AbortController() };
        this.runs.set(run.runId, run); this.latest.set(run.taskId, run.runId);
        const work = (async () => { try {
          const start = inherit && previous?.result ? previous.result : await this.parent.checkpoint();
          run.mergeBase = validateWorkspaceCheckpoint(inherit && previous?.mergeBase ? previous.mergeBase : start);
          run.execution = await this.parent.openChild(start, run.controller.signal);
          if (run.controller.signal.aborted || this.closed) throw new Error('coding_child_cancelled');
          this.assertActive(); run.state = 'running'; return { editable: true, startingPoint: inherit ? 'previous_successful_result' : 'current_parent', previousChangesRetained: inherit };
        } catch (error) {
          let stop = (error as { receipt?: { stop?: string; started?: boolean } })?.receipt;
          if (run.execution) { await run.execution.cancel(); stop = run.execution.terminal; }
          run.state = stop?.stop === 'stopped' || stop?.started === false || !run.execution && error instanceof ExecutionRejectedError ? 'failed' : 'unknown';
          throw error;
        } })();
        run.startWork = work;
        try { return await work; } finally { delete run.startWork; }
      }
      if (input.operation === 'cancel' && !this.runs.has(input.runId)) return { runId: input.runId, status: 'cancelled' };
      const run = this.get(input.taskId, input.runId);
      if (input.operation === 'finish' || input.operation === 'cancel') {
        if (!['running', 'starting'].includes(run.state)) return this.result(run);
        run.state = 'closing';
        try {
          await this.parent.waitBaseline(run.execution!.taskId);
          if (input.operation === 'finish' && input.successful === true && !run.controller.signal.aborted) {
            const result = await run.execution!.checkpoint();
            run.controller.signal.throwIfAborted();
            await run.execution!.close();
            run.controller.signal.throwIfAborted();
            if (run.execution!.terminal?.stop !== 'stopped' || run.execution!.terminal?.status !== 'completed') throw new Error('coding_child_finish_failed');
            run.result = result; run.state = 'completed';
          } else {
            await run.execution!.cancel();
            run.state = run.execution!.terminal?.stop === 'stopped' ? 'cancelled' : 'unknown';
          }
        } catch (error) {
          await run.execution?.cancel();
          run.state = run.execution?.terminal?.stop === 'stopped' ? run.controller.signal.aborted ? 'cancelled' : 'failed' : 'unknown';
          throw error;
        }
        return this.result(run);
      }
      if (input.operation === 'result') return this.result(run, input.offset ?? 0, input.limit ?? 12000, true);
      if (this.hasActive(run.taskId)) throw new Error('coding_child_busy');
      if (run.state === 'integrated') return run.integration;
      if (run.state !== 'completed' || !run.result || !run.mergeBase) throw new Error('coding_child_result_unavailable');
      const length = (await this.result(run)).totalLength ?? 0;
      let covered = 0;
      for (const [start, end] of [...run.reviewed ?? []].sort((a, b) => a[0] - b[0])) { if (start > covered) break; covered = Math.max(covered, end); }
      if (covered < length) throw new Error('coding_child_review_required');
      const current = await this.parent.checkpoint();
      const desired = mergeWorkspaceCheckpoints(this.deliveryTree(run.mergeBase), this.deliveryTree(run.result), this.deliveryTree(current));
      const receipt = await this.parent.integrate(input.toolCallId, current, desired);
      run.integration = receipt;
      if ('outcome' in receipt && receipt.outcome === 'committed') run.state = 'integrated';
      return receipt;
    });
  }
  async call(runId: string, command: CodingCommand, operationId: string): Promise<unknown> {
    this.assertActive();
    const run = this.runs.get(runId);
    if (this.closed || run?.state !== 'running' || !run.execution || run.controller.signal.aborted) throw new Error('coding_permission_denied');
    const execution = run.execution;
    if (command.operation === 'write') return execution.write(operationId, command.path, command.text, command.expectedVersion);
    if (command.operation === 'exec') return command.workspace === 'baseline'
      ? this.parent.execBaseline(operationId, command.command, command.timeoutSeconds, { tree: run.mergeBase!, scopeId: execution.taskId, generation: execution.generation, signal: run.controller.signal })
      : execution.exec(operationId, command.command, command.timeoutSeconds);
    if (command.operation === 'read_page') return execution.readPage(command.path, command);
    if (command.operation === 'list_page') return execution.listPage(command.path, command);
    if (command.operation === 'search_page') return execution.searchPage(command.path, command.query, command);
    if (command.operation === 'read') return execution.read(command.path);
    if (command.operation === 'search') return execution.search(command.path, command.query ?? '', command.offset, command.limit);
    const entries = await execution.list(command.path), offset = command.offset ?? 0, limit = command.limit ?? 100;
    return { entries: entries.slice(offset, offset + limit), ...(offset + limit < entries.length ? { nextOffset: offset + limit } : {}) };
  }
  private async result(run: Run, offset = 0, limit = 12000, review = false) {
    if (!run.result || !run.mergeBase) return { runId: run.runId, status: run.state, totalLength: 0 };
    const before = new Map(this.deliveryTree(run.mergeBase).entries.map(row => [row.path, row]));
    const after = new Map(this.deliveryTree(run.result).entries.map(row => [row.path, row]));
    const changes = [...new Set([...before.keys(), ...after.keys()])].filter(path => JSON.stringify(before.get(path)) !== JSON.stringify(after.get(path))).sort();
    const files = changes.map(path => ({ path, change: !before.has(path) ? 'added' : !after.has(path) ? 'deleted' : 'modified' }));
    const diff = (await Promise.all(changes.map(async path => {
      const old = before.get(path), next = after.get(path);
      const decode = async (row?: typeof old) => {
        if (!row || row.kind !== 'file') return '';
        const chunks: Buffer[] = [];
        for await (const part of readWorkspaceEntry(row)) chunks.push(Buffer.from(part));
        return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      };
      const header = `--- ${path} (mode ${old?.mode.toString(8) ?? '-'})\n+++ ${path} (mode ${next?.mode.toString(8) ?? '-'})\n`;
      try {
        const a = await decode(old), b = await decode(next);
        if (a.includes('\0') || b.includes('\0')) throw new Error('binary');
        const left = a.split('\n'), right = b.split('\n');
        let start = 0, end = 0;
        while (start < left.length && start < right.length && left[start] === right[start]) start++;
        while (end < left.length - start && end < right.length - start && left[left.length - 1 - end] === right[right.length - 1 - end]) end++;
        const from = Math.max(0, start - 3), tail = Math.min(end, 3);
        return header + `@@ -${from + 1},${left.length - end + tail - from} +${from + 1},${right.length - end + tail - from} @@\n`
          + left.slice(from, start).map(line => ' ' + line).join('\n') + '\n'
          + left.slice(start, left.length - end).map(line => '-' + line).join('\n') + '\n'
          + right.slice(start, right.length - end).map(line => '+' + line).join('\n') + '\n'
          + left.slice(left.length - end, left.length - end + tail).map(line => ' ' + line).join('\n');
      } catch (error) {
        if (!(error instanceof TypeError) && !(error instanceof Error && error.message === 'binary')) throw error;
        return header + `binary: ${old?.sha256 ?? 'absent'} -> ${next?.sha256 ?? 'absent'}`; }
    }))).join('\n\n');
    const text = diff.slice(offset, offset + limit);
    if (review) { run.reviewed ??= []; run.reviewed.push([offset, offset + text.length]); }
    return { runId: run.runId, status: run.state, ...(run.integration ? { integration: run.integration } : {}),
      files: files.slice(0, 100), totalFiles: files.length, diff: text, offset, totalLength: diff.length,
      ...(offset + text.length < diff.length ? { nextOffset: offset + text.length } : {}), truncated: offset + text.length < diff.length };
  }
  async close() {
    this.closed = true;
    for (const run of this.runs.values()) run.controller.abort();
    await this.tail;
    let baselineFailure: unknown;
    for (const run of this.runs.values()) if (['starting', 'running', 'closing'].includes(run.state)) {
      if (run.execution) try { await this.parent.waitBaseline(run.execution.taskId); } catch (error) { baselineFailure = error; }
      await run.execution?.cancel(); run.state = run.execution?.terminal?.stop === 'stopped' ? 'cancelled' : 'unknown';
    }
    if (baselineFailure) throw baselineFailure;
    if ([...this.runs.values()].some(run => run.state === 'unknown')) throw new Error('coding_child_stop_unconfirmed');
  }
}
