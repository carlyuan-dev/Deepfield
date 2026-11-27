import { expect, it } from "vitest";
import { addResponsesToolCacheBreakpoints } from "./responses-tool-cache.js";

it("marks each historical tool result at its last text block without rewriting immutable input or other content", () => {
  const developer = Object.freeze({ role: "developer", content: "stable" });
  const first = Object.freeze({ type: "function_call_output", call_id: "one", output: "first result" });
  const text = Object.freeze({ type: "input_text", text: "second result" });
  const earlier = Object.freeze({ type: "input_text", text: "earlier block" });
  const last = Object.freeze({ type: "function_call_output", call_id: "two", output: Object.freeze([earlier, text]) });
  const tail = Object.freeze({ role: "user", content: "changing budget" });
  const payload = Object.freeze({ input: Object.freeze([developer, first, last, tail]), tools: Object.freeze([]), store: false });
  const changed = addResponsesToolCacheBreakpoints(payload) as any;
  expect(changed.input[1].output).toEqual([{ type: "input_text", text: "first result", prompt_cache_breakpoint: { mode: "explicit" } }]);
  expect(changed.input[2].output).toEqual([earlier, { ...text, prompt_cache_breakpoint: { mode: "explicit" } }]);
  expect(changed.input[0]).toBe(developer); expect(changed.input[3]).toBe(tail); expect(changed.tools).toBe(payload.tools);
  expect(first.output).toBe("first result"); expect(last.output[1]).toBe(text); expect(text).not.toHaveProperty("prompt_cache_breakpoint");
  expect(addResponsesToolCacheBreakpoints(changed)).toBe(changed);
});

it.each(["none", "options", "breakpoint"] as const)("preserves a caller-owned %s cache policy instead of adding or overriding it", policy => {
  const payload = { input: [
    { role: "developer", content: [{ type: "input_text", text: "stable", ...(policy === "breakpoint" ? { prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" } } : {}) }] },
    { type: "function_call_output", call_id: "one", output: "tool result" },
  ], ...(policy === "options" ? { prompt_cache_options: { mode: "explicit", ttl: "12h" } } : {}) };
  expect(addResponsesToolCacheBreakpoints(payload, policy === "none")).toBe(payload);
});

it("leaves payloads without supported tool text unchanged", () => {
  for (const payload of [undefined, null, {}, { input: [{ role: "user", content: "ordinary chat" }] },
    { input: [{ type: "function_call_output", call_id: "image", output: [{ type: "input_image", image_url: "https://example.invalid/fixture.png" }] }] }]) {
    expect(addResponsesToolCacheBreakpoints(payload)).toBe(payload);
  }
});

it('preserves caller-owned breakpoints anywhere in the customized payload', () => {
  const payload = { input: [{ type: 'function_call_output', call_id: 'call', output: 'result' }],
    tools: [{ type: 'function', name: 'custom', prompt_cache_breakpoint: { mode: 'explicit' } }] };
  expect(addResponsesToolCacheBreakpoints(payload)).toBe(payload);
});
