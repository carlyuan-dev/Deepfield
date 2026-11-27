import { isDeepStrictEqual } from 'node:util';
import { assertSameUsageIdentity, parseUsageAttempt, type UsageAttempt } from '@deepfield/base/usage';

/** Usage input includes cache reads/writes; output includes reasoning tokens.
 * A frozen card must price those inclusive counters, not add reasoning again.
 * version identifies the exact model/price snapshot chosen for this comparison.
 */
export interface FrozenPriceCard {
  version: string;
  providerId: string;
  modelId: string;
  currency: string;
  effectiveDate: string;
  source: string;
  perMillion: { input: number; cacheRead: number; cacheWrite: number; output: number };
  /** Use zero only if the provider's documented counter semantics guarantee it. */
  missingCacheRead: 'unknown' | 'zero';
  missingCacheWrite: 'unknown' | 'zero';
}
export interface AttemptCost {
  attemptId: string;
  revision: number;
  priceVersion: string | null;
  knownAmount: number;
  totalAmount: number | null;
  reasons: string[];
}
export interface ModelCost {
  kind: 'estimated_model_cost';
  currency: string | null;
  knownAmount: number;
  totalAmount: number | null;
  attemptCount: number;
  pricedAttemptCount: number;
  /** Fraction of unique attempts fully priced, independent of delivery health. */
  coverage: number | null;
  complete: boolean;
  attempts: AttemptCost[];
  priceCards: FrozenPriceCard[];
}
export interface TaskMeasurement {
  id: string;
  /** succeeded means official grading success, not agent execution completion. */
  status: 'pending' | 'succeeded' | 'failed' | 'cancelled';
  /** Task wall clock, including all child work and failure cleanup. */
  wallMs: number | null;
  usage: readonly UsageAttempt[];
  usageComplete: boolean;
}
export interface Distribution { count: number; mean: number | null; p50: number | null; p90: number | null }

function nonempty(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.trim() !== value || value.length === 0) throw new Error(`invalid_${label}`);
}
function finiteNonnegative(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) throw new Error(`invalid_${label}`);
}
function sum(values: readonly number[]): number {
  const value = values.reduce((a, b) => a + b, 0);
  finiteNonnegative(value, 'sum');
  return value;
}
function validateCards(cards: readonly FrozenPriceCard[]): void {
  const keys = new Set<string>();
  const currencies = new Set<string>();
  for (const card of cards) {
    for (const key of ['version', 'providerId', 'modelId', 'currency', 'source'] as const) nonempty(card[key], `price_${key}`);
    if (!/^[A-Z]{3}$/.test(card.currency)) throw new Error('invalid_price_currency');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(card.effectiveDate) || !Number.isFinite(Date.parse(card.effectiveDate)) ||
      new Date(card.effectiveDate).toISOString().slice(0, 10) !== card.effectiveDate) throw new Error('invalid_price_date');
    const source = new URL(card.source);
    if (!['https:', 'http:'].includes(source.protocol) || source.username || source.password) throw new Error('invalid_price_source');
    for (const category of ['input', 'cacheRead', 'cacheWrite', 'output'] as const) finiteNonnegative(card.perMillion[category], 'price');
    for (const policy of [card.missingCacheRead, card.missingCacheWrite]) if (policy !== 'unknown' && policy !== 'zero') throw new Error('invalid_price_cache_policy');
    const key = JSON.stringify([card.providerId, card.modelId]);
    if (keys.has(key)) throw new Error('ambiguous_price_version');
    keys.add(key); currencies.add(card.currency);
  }
  if (currencies.size > 1) throw new Error('mixed_price_currency');
}
function finalAttempts(attempts: readonly UsageAttempt[]): UsageAttempt[] {
  const revisions = new Map<string, Map<number, UsageAttempt>>();
  const latest = new Map<string, UsageAttempt>();
  for (const raw of attempts) {
    const attempt = parseUsageAttempt(raw);
    if (attempt.serviceKind !== 'llm') throw new Error('non_model_usage');
    const previous = latest.get(attempt.attemptId);
    if (previous) assertSameUsageIdentity(previous, attempt);
    const seen = revisions.get(attempt.attemptId) ?? new Map<number, UsageAttempt>();
    const duplicate = seen.get(attempt.revision);
    if (duplicate && !isDeepStrictEqual(duplicate, attempt)) throw new Error('usage_revision_conflict');
    seen.set(attempt.revision, attempt); revisions.set(attempt.attemptId, seen);
    if (!previous || attempt.revision > previous.revision) latest.set(attempt.attemptId, attempt);
  }
  return [...latest.values()].sort((a, b) => a.attemptId.localeCompare(b.attemptId));
}

/** The caller must attest that cancellation tails and delivery have settled.
 * No request-level bills are inferred here: every monetary value is an estimate.
 */
export function estimateModelCost(attempts: readonly UsageAttempt[], cards: readonly FrozenPriceCard[], options: { usageComplete: boolean }): ModelCost {
  if (typeof options.usageComplete !== 'boolean') throw new Error('invalid_usage_complete');
  validateCards(cards);
  const final = finalAttempts(attempts);
  const costs = final.map((attempt): AttemptCost => {
    const card = cards.find(card => card.providerId === attempt.providerId && card.modelId === attempt.modelId);
    const reasons: string[] = [];
    if (attempt.outcome === 'running') reasons.push('running');
    if (attempt.attemptCountStatus !== 'complete') reasons.push('attempt_count_incomplete');
    let knownAmount = 0;
    if (!card) reasons.push('unknown_price');
    else {
      const read = attempt.cacheReadTokens ?? (card.missingCacheRead === 'zero' ? 0 : null);
      const write = attempt.cacheWriteTokens ?? (card.missingCacheWrite === 'zero' ? 0 : null);
      const ordinary = attempt.inputTokens !== null && read !== null && write !== null ? attempt.inputTokens - read - write : null;
      const counters = { input: ordinary, cacheRead: read, cacheWrite: write, output: attempt.outputTokens };
      const amounts: number[] = [];
      for (const category of ['input', 'cacheRead', 'cacheWrite', 'output'] as const) {
        const count = counters[category];
        if (count === null) reasons.push(`unknown_${category}`);
        else { finiteNonnegative(count, 'tokens'); amounts.push(count / 1_000_000 * card.perMillion[category]); }
      }
      knownAmount = sum(amounts);
    }
    return { attemptId: attempt.attemptId, revision: attempt.revision, priceVersion: card?.version ?? null,
      knownAmount, totalAmount: reasons.length ? null : knownAmount, reasons };
  });
  const knownAmount = sum(costs.map(cost => cost.knownAmount));
  const pricedAttemptCount = costs.filter(cost => cost.totalAmount !== null).length;
  const complete = options.usageComplete && pricedAttemptCount === costs.length;
  return { kind: 'estimated_model_cost', currency: cards[0]?.currency ?? null, knownAmount,
    totalAmount: complete ? knownAmount : null, attemptCount: costs.length, pricedAttemptCount,
    coverage: costs.length ? pricedAttemptCount / costs.length : null, complete, attempts: costs,
    priceCards: cards.map(card => ({ ...card, perMillion: { ...card.perMillion } })) };
}

/** Linear interpolation (R-7), including failures; pending tasks have no final duration. */
function distribution(values: readonly number[]): Distribution {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return { count: 0, mean: null, p50: null, p90: null };
  const percentile = (p: number) => {
    const index = (sorted.length - 1) * p, low = Math.floor(index), fraction = index - low;
    return sorted[low]! + (sorted[Math.ceil(index)]! - sorted[low]!) * fraction;
  };
  return { count: sorted.length, mean: sum(sorted) / sorted.length, p50: percentile(0.5), p90: percentile(0.9) };
}

export function summarizeTasks(fixedTaskIds: readonly string[], tasks: readonly TaskMeasurement[], cards: readonly FrozenPriceCard[]) {
  const ids = new Set<string>();
  for (const id of fixedTaskIds) { nonempty(id, 'task_id'); if (ids.has(id)) throw new Error('duplicate_task_id'); ids.add(id); }
  const byId = new Map<string, TaskMeasurement>(), owners = new Map<string, string>();
  for (const task of tasks) {
    if (!ids.has(task.id) || byId.has(task.id)) throw new Error('invalid_task_membership');
    if (!['pending', 'succeeded', 'failed', 'cancelled'].includes(task.status)) throw new Error('invalid_task_status');
    if (typeof task.usageComplete !== 'boolean') throw new Error('invalid_usage_complete');
    if (task.status === 'pending' ? task.wallMs !== null : task.wallMs === null) throw new Error('invalid_task_wall_time');
    if (task.wallMs !== null) finiteNonnegative(task.wallMs, 'task_wall_time');
    for (const attempt of task.usage) {
      const owner = owners.get(attempt.attemptId);
      if (owner !== undefined && owner !== task.id) throw new Error('attempt_ownership_conflict');
      owners.set(attempt.attemptId, task.id);
    }
    byId.set(task.id, task);
  }
  const rows = fixedTaskIds.map(id => byId.get(id) ?? { id, status: 'pending' as const, wallMs: null, usage: [], usageComplete: false });
  const pendingCount = rows.filter(task => task.status === 'pending').length;
  const successCount = rows.filter(task => task.status === 'succeeded').length;
  const cost = estimateModelCost(rows.flatMap(task => [...task.usage]), cards, { usageComplete: pendingCount === 0 && rows.every(task => task.usageComplete) });
  const successfulCosts = rows.filter(task => task.status === 'succeeded').map(task => estimateModelCost(task.usage, cards, { usageComplete: task.usageComplete }).totalAmount).filter((value): value is number => value !== null);
  return {
    taskCount: rows.length, successCount, pendingCount, failedCount: rows.filter(task => task.status === 'failed').length,
    cancelledCount: rows.filter(task => task.status === 'cancelled').length,
    successRate: rows.length ? successCount / rows.length : null, complete: pendingCount === 0,
    wallMs: distribution(rows.flatMap(task => task.wallMs === null ? [] : [task.wallMs])), cost,
    averageCostPerTask: cost.totalAmount !== null && rows.length ? cost.totalAmount / rows.length : null,
    costPerSuccess: cost.totalAmount !== null && successCount ? cost.totalAmount / successCount : null,
    successfulTaskCost: distribution(successfulCosts),
  };
}
