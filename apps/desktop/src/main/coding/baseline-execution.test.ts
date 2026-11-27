import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createExecutionReceiptStore } from '../execution/receipt-store.js';
import { BaselineExecutionOwner, type BaselineInput } from './baseline-execution.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const input: BaselineInput = { operationId: 'check-1', scopeId: 'parent', generation: 'snapshot-1', baselineDigest: 'a'.repeat(64), environmentId: 'b'.repeat(64), command: 'python -m pytest', timeoutSeconds: 3 };
const result = { version: 1 as const, exitCode: 1, timedOut: false, output: 'original failure', truncated: false, outputBytes: 16, retainedBytes: 16 };
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'baseline-receipts-')); roots.push(root);
  const receipts = join(root, 'operations'); await mkdir(receipts);
  const options = { receipts: createExecutionReceiptStore(receipts), signal: new AbortController().signal, deadline: Date.now() + 60000 };
  return { options, owner: new BaselineExecutionOwner(options) };
}
function session(events: string[], stop: 'stopped' | 'unknown' = 'stopped') {
  return { runId: 'aux-1', generation: 'aux-generation', exec: async () => { events.push('exec'); return result; },
    cancel: async () => { events.push('stop'); return { stop }; } };
}
it('persists completed command separately from cleanup and reopens it without starting again', async () => {
  const { options, owner } = await fixture(), events: string[] = [];
  const open = async () => { events.push('start'); return session(events); };
  const first = await owner.execute(input, open);
  expect(first).toMatchObject({ ...result, workspace: 'baseline', baselineDigest: input.baselineDigest, environmentId: input.environmentId, stop: 'stopped', executionId: 'aux-1' });
  expect(events).toEqual(['start', 'exec', 'stop']);
  const reopened = new BaselineExecutionOwner(options);
  expect(await reopened.execute(input, open)).toEqual(first);
  expect(events).toEqual(['start', 'exec', 'stop']);
  await reopened.close(); await owner.close();
});
it('writes intent before dispatch, rejects conflicting identity and refuses pending replay', async () => {
  const { options, owner } = await fixture();
  await expect(owner.execute(input, async () => { throw Object.assign(new Error('lost startup reply'), { receipt: { runId: 'startup-aux', generation: 'startup-generation', stop: 'unknown' } }); })).rejects.toThrow();
  expect(await options.receipts.get({ taskId: 'baseline:parent', generation: input.generation }, input.operationId)).toMatchObject({ state: 'unknown', executionId: 'startup-aux', executionGeneration: 'startup-generation' });
  const reopened = new BaselineExecutionOwner(options); let starts = 0;
  const open = async () => { starts++; return session([]); };
  await expect(reopened.execute({ ...input, command: 'different' }, open)).rejects.toThrow('execution_operation_conflict');
  await expect(reopened.execute(input, open)).rejects.toThrow('execution_reconcile_required');
  expect(starts).toBe(0);
  await expect(owner.close()).rejects.toThrow('execution_stop_unconfirmed');
});
it('admits only one check per root and closes only after its command stops', async () => {
  const { owner } = await fixture(); let resolveCommand!: (value: typeof result) => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }); const events: string[] = [];
  const work = owner.execute(input, async signal => ({ runId: 'aux', generation: 'aux-gen',
    exec: () => { entered(); return new Promise(resolve => { resolveCommand = resolve; signal.addEventListener('abort', () => resolveCommand(result), { once: true }); }); },
    cancel: async () => { events.push('stopped'); return { stop: 'stopped' }; } }));
  work.catch(() => {}); await started;
  await expect(owner.execute({ ...input, operationId: 'second' }, async () => session([]))).rejects.toThrow('execution_runtime_busy');
  await owner.close(); await expect(work).rejects.toThrow(); expect(events).toEqual(['stopped']);
});
it('keeps unknown stop as a barrier instead of delivering successful output or starting another VM', async () => {
  const { owner } = await fixture(), events: string[] = [];
  await expect(owner.execute(input, async () => session(events, 'unknown'))).rejects.toThrow('execution_stop_unconfirmed');
  await expect(owner.execute({ ...input, operationId: 'second' }, async () => session(events))).rejects.toThrow('execution_reconcile_required');
  expect(events).toEqual(['exec', 'stop']); await expect(owner.close()).rejects.toThrow('execution_stop_unconfirmed');
});
it('does not launch when the durable intent cannot be saved', async () => {
  let started = false;
  const owner = new BaselineExecutionOwner({ receipts: { get: async () => undefined, put: async () => { throw Error('disk full'); } }, signal: new AbortController().signal, deadline: Date.now() + 10000 });
  await expect(owner.execute(input, async () => { started = true; return session([]); })).rejects.toThrow('disk full');
  expect(started).toBe(false); await owner.close();
});

it('waits for child cancellation and retains execution identity on a failed command with unknown stop', async () => {
  const { owner, options } = await fixture();
  const child = new AbortController(); let entered!: () => void;
  const running = new Promise<void>(resolve => { entered = resolve; });
  const work = owner.execute(input, async signal => ({ runId: 'failed-aux', generation: 'failed-generation',
    exec: async () => { entered(); await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })); throw Error('command transport lost'); },
    cancel: async () => ({ stop: 'unknown' }),
  }), child.signal);
  const rejected = expect(work).rejects.toThrow('execution_stop_unconfirmed');
  await running; child.abort(); await rejected;
  expect(await options.receipts.get({ taskId: 'baseline:parent', generation: input.generation }, input.operationId)).toMatchObject({ state: 'unknown', executionId: 'failed-aux', executionGeneration: 'failed-generation' });
  await expect(owner.close()).rejects.toThrow('execution_stop_unconfirmed');
});
