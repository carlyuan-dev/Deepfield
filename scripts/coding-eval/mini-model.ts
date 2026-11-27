import { randomUUID } from 'node:crypto';
import type { LlmRuntimeSnapshot } from '@deepfield/contracts';
import { createUsageCollector } from '@deepfield/base/usage/runtime';
import { normalizeUsageMetrics, type UsageRecorder } from '@deepfield/base/usage';

export class MiniRpcError extends Error {
  constructor(readonly code: string, readonly retryable = false) { super(code); }
}
export function redactMiniValue<T>(value: T, secret: string): T {
  if (typeof value === 'string') {
    let result: string = value;
    for (const needle of new Set([secret, JSON.stringify(secret).slice(1, -1)])) if (needle) result = result.split(needle).join('[redacted]');
    return result as T;
  }
  if (Array.isArray(value)) return value.map(item => redactMiniValue(item, secret)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactMiniValue(item, secret)])) as T;
  return value;
}
async function boundedJson(response: Response) {
  if (!response.body) throw new MiniRpcError('model_body_missing', true);
  const reader = response.body.getReader(); let length = 0; const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const value = await reader.read(); if (value.done) break;
      length += value.value.length;
      if (length > 8 * 1024 * 1024) throw new MiniRpcError('model_body_limit');
      chunks.push(value.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new MiniRpcError('model_json_invalid', true); }
}
/** Model protocol adapter: upstream handles action parsing/format errors and
 * retry flow. Only actual HTTP attempts consume this admission counter. */
export function createMiniModelTransport(input: { profile: LlmRuntimeSnapshot; requestId: string; recorder: UsageRecorder; signal: AbortSignal; fetcher?: typeof fetch }) {
  if (input.profile.protocol !== 'openai_compatible') throw new MiniRpcError('mini_protocol_unsupported');
  const base = new URL(input.profile.baseUrl);
  if (base.username || base.password || base.search || base.hash) throw new MiniRpcError('mini_profile_url_invalid');
  const responses = input.profile.provider === 'openai' && base.origin === 'https://api.openai.com' && /^gpt-6(?:[.-]|$)/.test(input.profile.modelId);
  const url = input.profile.baseUrl.replace(/\/$/, '') + (responses ? '/responses' : '/chat/completions');
  const collector = createUsageCollector({ now: () => new Date().toISOString(), createId: randomUUID, getRecorder: () => input.recorder });
  const identity = {};
  let attempts = 0;
  const parameters = responses ? { store: false, max_output_tokens: 8192, reasoning: { effort: 'low', summary: 'auto' }, include: ['reasoning.encrypted_content'], parallel_tool_calls: true } : { max_tokens: Math.min(8192, Math.max(1024, input.profile.contextWindow / 8)),
    ...(input.profile.provider === 'deepseek' ? { thinking: { type: 'enabled' }, reasoning_effort: 'low' } : { parallel_tool_calls: true }),
    ...(input.profile.provider === 'qwen' ? { enable_thinking: true, reasoning_effort: 'low' } : {}) };
  return { parameters, api: responses ? 'responses' as const : 'chat-completions' as const, get attempts() { return attempts; }, async query(messages: unknown[], tools: unknown[]) {
    if (input.signal.aborted) throw new MiniRpcError('cancelled');
    if (attempts >= 40) throw new MiniRpcError('request_budget_exhausted');
    attempts++;
    const usage = collector.startAttempt(redactMiniValue({ serviceKind: 'llm' as const, profileId: input.profile.id, profileName: input.profile.name, providerId: input.profile.provider, modelId: input.profile.modelId,
      ...(input.profile.configRevisionId ? { configRevisionId: input.profile.configRevisionId } : {}) }, input.profile.apiKey), { sourceId: 'mini-swe-agent', taskId: input.requestId }, identity);
    try {
      const response = await (input.fetcher ?? fetch)(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${input.profile.apiKey}` },
        body: JSON.stringify({ model: input.profile.modelId, ...(responses ? { input: messages } : { messages }), tools, ...parameters, stream: false }), signal: input.signal });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new MiniRpcError(`model_http_${response.status}`, ![401, 403, 404].includes(response.status));
      }
      const data = await boundedJson(response);
      const counter = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
      const raw = data?.usage ?? {};
      const metrics = responses
        ? { inputTokens: counter(raw.input_tokens), outputTokens: counter(raw.output_tokens), cacheReadTokens: counter(raw.input_tokens_details?.cached_tokens), cacheWriteTokens: counter(raw.input_tokens_details?.cache_write_tokens) }
        : { inputTokens: counter(raw.prompt_tokens), outputTokens: counter(raw.completion_tokens), cacheReadTokens: counter(raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens), cacheWriteTokens: counter(raw.prompt_tokens_details?.cache_write_tokens) };
      try { usage.update(normalizeUsageMetrics(metrics)); } catch { /* Invalid supplier counters remain unknown. */ }
      if (responses) {
        if (data?.object !== 'response' || !Array.isArray(data.output) || typeof data.status !== 'string' ||
          data.output.some((item: any) => !item || typeof item.type !== 'string')) throw new MiniRpcError('model_response_invalid', true);
        if (data.output.some((item: any) => item.type === 'function_call' &&
          (typeof item.call_id !== 'string' || typeof item.name !== 'string' || typeof item.arguments !== 'string'))) throw new MiniRpcError('model_toolcall_invalid', true);
        if (data.status === 'failed' || data.status === 'cancelled') throw new MiniRpcError('model_response_failed', true);
        // Keep the complete native output, including encrypted reasoning, for
        // upstream's stateless history replay and native action parser.
        const safe = redactMiniValue(data, input.profile.apiKey);
        usage.finish('succeeded'); return safe;
      }
      const message = data?.choices?.[0]?.message;
      if (!message || message.role !== 'assistant' || (message.content !== null && message.content !== undefined && typeof message.content !== 'string') ||
        (message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) ||
        (message.reasoning_content !== undefined && message.reasoning_content !== null && typeof message.reasoning_content !== 'string')) throw new MiniRpcError('model_response_invalid', true);
      const calls = (message.tool_calls ?? []).map((call: any) => {
        if (typeof call?.id !== 'string' || typeof call?.function?.name !== 'string' || typeof call?.function?.arguments !== 'string') throw new MiniRpcError('model_toolcall_invalid', true);
        return { id: call.id, type: 'function', function: { name: call.function.name, arguments: call.function.arguments } };
      });
      const safe = redactMiniValue({ id: typeof data.id === 'string' ? data.id : 'response', model: input.profile.modelId, choices: [{ index: 0,
        finish_reason: data.choices[0].finish_reason, message: { role: 'assistant', content: message.content ?? null, ...(message.reasoning_content === undefined ? {} : { reasoning_content: message.reasoning_content }), tool_calls: calls } }],
        usage: { prompt_tokens: metrics.inputTokens, completion_tokens: metrics.outputTokens, prompt_tokens_details: { cached_tokens: metrics.cacheReadTokens, cache_write_tokens: metrics.cacheWriteTokens } } }, input.profile.apiKey);
      usage.finish('succeeded'); return safe;
    } catch (error) {
      const code = input.signal.aborted ? 'cancelled' : error instanceof MiniRpcError ? error.code : 'model_network_failed';
      usage.finish(input.signal.aborted ? 'cancelled' : 'failed', code);
      throw new MiniRpcError(code, !input.signal.aborted && (error instanceof MiniRpcError ? error.retryable : true));
    }
  } };
}
