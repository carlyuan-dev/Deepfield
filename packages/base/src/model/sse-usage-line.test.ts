import { expect, it } from "vitest";
import { createUsageLineReader } from "./sse-usage-line.js";
it("extracts terminal counters after large and fragmented text without reading embedded fake counters", () => {
  const observed: any[] = [];
  const consume = createUsageLineReader(event => observed.push(event));
  const response = { output: Array.from({ length: 18 }, () => ({ type: "output_text", text: "x".repeat(4000) })), encrypted_content: 'x'.repeat(100000) + '\\"usage":{"input_tokens":999}', usage: { input_tokens: 120, output_tokens: 30, input_tokens_details: { cached_tokens: 40 } } };
  const input = `data: ${JSON.stringify({ type: "response.completed", response })}\n\n`;
  for (let i = 0; i < input.length; i += 37) consume(input.slice(i, i + 37));
  expect(observed).toHaveLength(1);
  expect(observed[0].response.usage).toEqual(response.usage);
  expect(observed[0].response.encrypted_content).toBe("");
  expect(observed[0].response.output.every((item: any) => item.text === "")).toBe(true);
});
it("does not confuse escaped quotes or whitespace with JSON keys and resets on malformed events", () => {
  const observed: any[] = [];
  const consume = createUsageLineReader(event => observed.push(event));
  consume('data: {"text":"fake\\\"usage\\\":500", "usage" : {"prompt_tokens":7}}\n\n');
  consume('data: {invalid\ndata: {"usage":{"prompt_tokens":8}}\n\n');
  expect(observed.map(event => event.usage.prompt_tokens)).toEqual([7, 8]);
});
