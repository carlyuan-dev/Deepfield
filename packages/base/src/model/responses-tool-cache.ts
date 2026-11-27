import type { Context } from '@earendil-works/pi-ai';
import type { StableMessagePrefix } from './contracts.js';

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const userText = (item: unknown): string | undefined => {
  const message = record(item);
  if (message?.role !== 'user') return undefined;
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content) || message.content.length !== 1) return undefined;
  const text = record(message.content[0]);
  return text?.type === 'input_text' && typeof text.text === 'string' ? text.text : undefined;
};
interface ResponsesStablePrefix { inputIndex: number; text: string; prefix: string }

/** Resolve against Pi's original serialized payload before caller customization.
 * Ambiguous text, role/order changes, images and unsupported forms fail closed. */
export function resolveResponsesStablePrefix(payload: unknown, context: Context, hint?: StableMessagePrefix): ResponsesStablePrefix | undefined {
  const body = record(payload);
  if (!hint || !Number.isSafeInteger(hint.messageIndex) || hint.messageIndex < 0 || hint.role !== 'user' || !hint.text || !Array.isArray(body?.input)) return undefined;
  const message = context.messages[hint.messageIndex];
  const content = message?.role === 'user' ? message.content : undefined;
  const text = typeof content === 'string' ? content : Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : undefined;
  if (message?.role !== hint.role || text !== hint.text) return undefined;
  const ordinal = context.messages.slice(0, hint.messageIndex + 1).filter(item => item.role === 'user').length - 1;
  const users = body.input.flatMap((item, index) => record(item)?.role === 'user' ? [{ item, index }] : []);
  const candidate = users[ordinal];
  if (!candidate || userText(candidate.item) !== hint.text || body.input.filter(item => userText(item) === hint.text).length !== 1) return undefined;
  return { inputIndex: candidate.index, text: hint.text, prefix: JSON.stringify(body.input.slice(0, candidate.index + 1)) };
}
interface ResponsesDeveloperPrefix { text: string }
const developerText = (item: unknown): string | undefined => {
  const message = record(item);
  if (message?.role !== 'developer') return undefined;
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content) || message.content.length !== 1) return undefined;
  const block = record(message.content[0]);
  return block?.type === 'input_text' && typeof block.text === 'string' ? block.text : undefined;
};

/** Only Pi's verified first developer text can define this shared boundary. */
export function resolveResponsesDeveloperPrefix(payload: unknown, context: Context): ResponsesDeveloperPrefix | undefined {
  const body = record(payload);
  const text = context.systemPrompt;
  return text && Array.isArray(body?.input) && developerText(body.input[0]) === text && body.input.filter(item => developerText(item) === text).length === 1
    ? { text } : undefined;
}
function callerBreakpoint(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(callerBreakpoint);
  const object = record(value);
  return !!object && (Object.hasOwn(object, 'prompt_cache_breakpoint') || Object.values(object).some(callerBreakpoint));
}

/** Defaults after caller payload customization. Caller cache policy always wins.
 * Internal stable-prefix hints never become provider request fields. */
export function addResponsesToolCacheBreakpoints(payload: unknown, cacheDisabled = false, stablePrefix?: ResponsesStablePrefix, developerPrefix?: ResponsesDeveloperPrefix): unknown {
  const body = record(payload);
  if (cacheDisabled || !body || body.prompt_cache_options !== undefined || !Array.isArray(body.input) || callerBreakpoint(body)) return payload;
  const anchor = stablePrefix && JSON.stringify(body.input.slice(0, stablePrefix.inputIndex + 1)) === stablePrefix.prefix &&
    userText(body.input[stablePrefix.inputIndex]) === stablePrefix.text && body.input.filter(item => userText(item) === stablePrefix.text).length === 1
    ? stablePrefix.inputIndex : -1;
  const developer = developerPrefix && developerText(body.input[0]) === developerPrefix.text && body.input.filter(item => developerText(item) === developerPrefix.text).length === 1;
  let changed = false;
  const input = body.input.map((item, itemIndex) => {
    const message = record(item);
    const field = message?.type === 'function_call_output' ? 'output' : itemIndex === anchor || (itemIndex === 0 && developer) ? 'content' : undefined;
    if (!field) return item;
    const value = message![field];
    const output = typeof value === "string" ? [{ type: "input_text", text: value }] : value;
    if (!Array.isArray(output)) return item;
    const lastText = output.findLastIndex(block => record(block)?.type === "input_text" && typeof record(block)?.text === "string");
    if (lastText < 0) return item;
    changed = true;
    return { ...message, [field]: output.map((block, index) => index === lastText
      ? { ...record(block), prompt_cache_breakpoint: { mode: "explicit" } } : block) };
  });
  return changed ? { ...body, input } : payload;
}
