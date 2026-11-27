import { describe, expect, it } from 'vitest';
import { normalizeUsageMetrics, type UsageAttempt } from '@deepfield/base/usage';
import { estimateModelCost, summarizeTasks, type FrozenPriceCard, type TaskMeasurement } from './metrics.js';

const card: FrozenPriceCard = {
  version: 'test-v1', providerId: 'test', modelId: 'model-v1', currency: 'USD',
  effectiveDate: '2026-11-01', source: 'https://example.com/pricing',
  perMillion: { input: 2, cacheRead: 0.2, cacheWrite: 3, output: 8 },
  missingCacheRead: 'unknown', missingCacheWrite: 'unknown',
};
function attempt(id: string, patch: Partial<UsageAttempt> = {}): UsageAttempt {
  return { attemptId: id, operationId: 'op', taskId: 'task', profileName: 'test', providerId: 'test', modelId: 'model-v1',
    configRevisionId: 'config-v1', startedAt: '2026-11-15T00:00:00.000Z', finishedAt: '2026-11-15T00:00:01.000Z',
    durationMs: 1000, revision: 1, serviceKind: 'llm', outcome: 'succeeded', attemptCountStatus: 'complete', errorCode: null, resultCount: null,
    ...normalizeUsageMetrics({ inputTokens: 1000, cacheReadTokens: 400, cacheWriteTokens: 100, outputTokens: 100 }), ...patch } as UsageAttempt;
}
const estimate = (rows: UsageAttempt[], cards: FrozenPriceCard[] = [card], usageComplete = true) => estimateModelCost(rows, cards, { usageComplete });
const task = (id: string, status: TaskMeasurement['status'], wallMs: number | null, usage: UsageAttempt[] = []): TaskMeasurement => ({ id, status, wallMs, usage, usageComplete: true });

describe('model cost derived from Usage', () => {
  it('includes failure and cancelled child calls, removes revisions and duplicate child delivery', () => {
    const child = attempt('child', { taskId: 'child-task', parentTaskId: 'task', outcome: 'cancelled' });
    const result = estimate([attempt('parent', { outcome: 'failed' }), { ...child, revision: 0, outcome: 'running', finishedAt: null, durationMs: null, ...normalizeUsageMetrics({}) }, child, { ...child }]);
    // Ordinary input = 1000 - 400 - 100; each attempt costs .001 + .00008 + .0003 + .0008.
    expect(result.totalAmount).toBeCloseTo(0.00436);
    expect(result.attemptCount).toBe(2);
    expect(result.kind).toBe('estimated_model_cost');
  });
  it('keeps unknown cache fields unknown, retaining only the known output portion', () => {
    const unknown = attempt('unknown', { cacheReadTokens: null, cacheWriteTokens: null });
    const result = estimate([unknown]);
    expect(result.totalAmount).toBeNull();
    expect(result.knownAmount).toBeCloseTo(0.0008);
    expect(result.coverage).toBe(0);
    expect(estimate([unknown], [{ ...card, missingCacheRead: 'zero', missingCacheWrite: 'zero' }]).totalAmount).toBeCloseTo(0.0028);
  });
  it('reports unknown price and unsettled usage without claiming a complete total', () => {
    expect(estimate([attempt('a')], []).totalAmount).toBeNull();
    const running = attempt('running', { outcome: 'running', finishedAt: null, durationMs: null });
    expect(estimate([running]).totalAmount).toBeNull();
    expect(estimate([attempt('a')], [card], false).totalAmount).toBeNull();
    expect(estimate([attempt('a', { attemptCountStatus: 'incomplete' })]).totalAmount).toBeNull();
  });
  it('rejects conflicting duplicates at any revision and changes to attempt identity', () => {
    const a = attempt('a');
    expect(() => estimate([a, { ...a, outputTokens: 101, totalTokens: 1101 }])).toThrow(/conflict/);
    expect(() => estimate([a, { ...a, revision: 2, modelId: 'other' }])).toThrow(/identity/);
    expect(() => estimate([{ ...a, revision: 0 }, a, attempt('a', { revision: 0, outcome: 'failed' })])).toThrow(/conflict/);
  });
  it('rejects invalid numeric counters, prices, versions, dates and mixed currency', () => {
    expect(() => estimate([attempt('a', { inputTokens: -1 })])).toThrow();
    expect(() => estimate([attempt('a', { revision: 1.2 })])).toThrow();
    for (const patch of [{ version: '' }, { effectiveDate: '2026-02-30' }, { source: 'no-source' }, { perMillion: { ...card.perMillion, input: Infinity } }]) {
      expect(() => estimate([attempt('a')], [{ ...card, ...patch }])).toThrow();
    }
    expect(() => estimate([], [card, { ...card, modelId: 'other', currency: 'CNY' }])).toThrow(/currency/);
    expect(() => estimate([], [card, { ...card, version: 'v2' }])).toThrow(/price/);
  });
});

describe('fixed task set metrics', () => {
  it('keeps pending in the denominator and rapid failures in wall time distribution', () => {
    const result = summarizeTasks(['slow-success', 'fast-failure', 'pending'], [
      task('slow-success', 'succeeded', 1000, [attempt('success')]),
      task('fast-failure', 'failed', 10, [attempt('failure', { outcome: 'failed' })]),
    ], [card]);
    expect(result.successRate).toBe(1 / 3);
    expect(result.pendingCount).toBe(1);
    expect(result.wallMs).toEqual({ count: 2, mean: 505, p50: 505, p90: 901 });
    expect(result.complete).toBe(false);
    expect(result.cost.totalAmount).toBeNull();
    expect(result.costPerSuccess).toBeNull();
  });
  it('includes failed expenditure in cost per success and returns null for zero successes', () => {
    const rows = [task('a', 'succeeded', 1000, [attempt('a')]), task('b', 'failed', 10, [attempt('b', { outcome: 'failed' })])];
    const result = summarizeTasks(['a', 'b'], rows, [card]);
    expect(result.costPerSuccess).toBeCloseTo(0.00436);
    expect(result.averageCostPerTask).toBeCloseTo(0.00218);
    expect(result.successfulTaskCost.mean).toBeCloseTo(0.00218);
    expect(summarizeTasks(['b'], [rows[1]!], [card]).costPerSuccess).toBeNull();
  });
  it('rejects foreign tasks, duplicate task ids, invalid timing and cross-task attempt reuse', () => {
    expect(() => summarizeTasks(['a'], [task('b', 'failed', 1)], [])).toThrow();
    expect(() => summarizeTasks(['a', 'a'], [], [])).toThrow();
    expect(() => summarizeTasks(['a'], [task('a', 'failed', null)], [])).toThrow();
    expect(() => summarizeTasks(['a'], [task('a', 'failed', -1)], [])).toThrow();
    expect(() => summarizeTasks(['a', 'b'], [task('a', 'failed', 1, [attempt('shared')]), task('b', 'failed', 2, [attempt('shared')])], [card])).toThrow(/ownership/);
  });
});
