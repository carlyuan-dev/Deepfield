import { expect, it } from "vitest";
import type { Context, Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createUsageCollector } from "../usage/runtime.js";
import type { UsageAttempt } from "../usage/contracts.js";
import { PiModelGateway } from "./runtime.js";
import type { ModelRequestObservation } from "./observation.js";

const snapshot = { id: "openai", name: "GPT", provider: "openai" as const, protocol: "openai_compatible" as const, baseUrl: "https://api.openai.com/v1", modelId: "gpt-6-astra", contextWindow: 128000, apiKey: "test-key" };
function response(tool = false) {
  const item = tool
    ? { id: "fc_fixture", type: "function_call", call_id: "call_fixture", name: "calculate", arguments: '{"expression":"6*7"}', status: "completed" }
    : { id: "msg_fixture", type: "message", role: "assistant", content: [{ type: "output_text", text: "42", annotations: [] }], status: "completed" };
  return new Response([
    { type: "response.created", response: { id: "resp_fixture", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, ...(tool ? { arguments: "" } : { content: [] }) } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [{ type: "reasoning", encrypted_content: "x".repeat(100000) + '\"usage\":{\"input_tokens\":999999}' }, item], usage: { input_tokens: 120, output_tokens: 30, total_tokens: 150, input_tokens_details: { cached_tokens: 40 }, output_tokens_details: { reasoning_tokens: 20 } } } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}
it("completes a tool round trip through Responses and retains usage and source observation", async () => {
  const requests: Record<string, any>[] = [];
  const records: UsageAttempt[] = [];
  const events: ModelRequestObservation<string, "ordinary">[] = [];
  const usage = createUsageCollector({ now: () => new Date().toISOString(), createId: () => crypto.randomUUID(), getRecorder: () => ({ async recordStart(value) { records.push(value); return true; }, async recordFinish(value) { records.push(value); return true; } }) });
  const gateway = new PiModelGateway<string, "ordinary">({ usage, snapshotIdentity: () => ({}), fetch: async (input, init) => {
    expect(String(input)).toBe("https://api.openai.com/v1/responses");
    requests.push(JSON.parse(init!.body as string)); return response(requests.length === 1);
  } });
  const model = gateway.createModel(snapshot);
  const tools: Tool[] = [{ name: "calculate", description: "Calculate", parameters: Type.Object({ expression: Type.String() }) }];
  const context: Context = { messages: [{ role: "user", content: "Calculate 6*7", timestamp: 1 }], tools };
  const stream = gateway.createStream(snapshot, event => events.push(event));
  const first = await stream(model, context, { apiKey: snapshot.apiKey }).result();
  expect(first.stopReason).toBe("toolUse");
  const call = first.content.find(block => block.type === "toolCall")!;
  expect(call).toMatchObject({ name: "calculate", arguments: { expression: "6*7" } });
  context.messages.push(first, { role: "toolResult", toolCallId: call.id, toolName: "calculate", content: [{ type: "text", text: "42" }], isError: false, timestamp: 2 });
  const savedContext = structuredClone(context);
  const final = await stream(model, context, { apiKey: snapshot.apiKey, requestObservation: { requestId: "req", phase: "ordinary", origins: [{ messageIndex: 2, toolCallId: call.id, origin: "calculator", start: 0, end: 2 }] } }).result();
  expect(final.stopReason).toBe("stop");
  expect(final.content).toEqual([expect.objectContaining({ type: "text", text: "42" })]);
  expect(await gateway.completeText(snapshot, "Reply briefly", "6*7", undefined, { maxTokens: 1024, tools })).toBe("42");
  expect(requests).toHaveLength(3);
  for (const request of requests) {
    expect(request).toMatchObject({ model: snapshot.modelId, store: false, reasoning: { effort: "low" }, tools: [expect.objectContaining({ type: "function", name: "calculate" })] });
    expect(request.include).toContain("reasoning.encrypted_content");
    expect(request).not.toHaveProperty("messages");
    expect(request).not.toHaveProperty("temperature");
  }
  expect(requests[1]!.input).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id: "call_fixture" }));
  expect(requests[1]!.input.find((item: any) => item.type === "function_call_output").output).toEqual([
    { type: "input_text", text: "42", prompt_cache_breakpoint: { mode: "explicit" } },
  ]);
  expect(requests[1]!.prompt_cache_options?.mode ?? "implicit").toBe("implicit");
  expect(context).toEqual(savedContext);
  expect(events.find(event => event.state === "dispatched")!.projections[0]).toMatchObject({ mapping: "mapped", text: "42" });
  const finished = records.filter(record => record.outcome === "succeeded");
  expect(finished).toHaveLength(3);
  for (const record of finished) expect(record).toMatchObject({ inputTokens: 120, outputTokens: 30, totalTokens: 150, cacheReadTokens: 40 });
});

function toolContext(): Context {
  return { systemPrompt: "Stable developer instructions", messages: [
    { role: "user", content: "Calculate 6*7", timestamp: 1 },
    { role: "assistant", api: "openai-responses", provider: "test", model: snapshot.modelId, timestamp: 2, stopReason: "toolUse",
      content: [{ type: "toolCall", id: "call_history", name: "calculate", arguments: { expression: "6*7" } }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
    { role: "toolResult", toolCallId: "call_history", toolName: "calculate", content: [{ type: "text", text: "42" }], isError: false, timestamp: 3 },
    { role: "user", content: "Transient budget: 20 remaining", timestamp: 4 },
  ] };
}
function testGateway(requests: Record<string, any>[]) {
  return new PiModelGateway<string, "ordinary">({ usage: { startAttempt: () => ({ operationId: "operation", attemptId: "attempt", update() {}, finish() {} }) }, snapshotIdentity: () => ({}), fetch: async (_input, init) => {
    requests.push(JSON.parse(init!.body as string)); return response();
  } });
}

it.each(["replace", "mutate"] as const)("composes the caller %s hook before default breakpoints and observes the final transmitted payload", async mode => {
  const requests: Record<string, any>[] = [], events: ModelRequestObservation<string, "ordinary">[] = [];
  const gateway = testGateway(requests), model = gateway.createModel(snapshot), context = toolContext();
  let hooks = 0;
  const result = await gateway.createStream(snapshot, event => events.push(event))(model, context, {
    apiKey: snapshot.apiKey,
    onPayload: async value => {
      hooks++;
      const payload = (mode === "replace" ? structuredClone(value) : value) as Record<string, any>;
      payload.input.unshift({ role: "developer", content: "Caller supplied stable material" });
      return mode === "replace" ? payload : undefined;
    },
    requestObservation: { requestId: "req", phase: "ordinary", origins: [{ messageIndex: 2, toolCallId: "call_history", origin: "calculator", start: 0, end: 2 }] },
  }).result();
  expect(result.stopReason).toBe("stop"); expect(hooks).toBe(1);
  const index = requests[0]!.input.findIndex((item: any) => item.type === "function_call_output");
  expect(requests[0]!.input[index].output).toEqual([{ type: "input_text", text: "42", prompt_cache_breakpoint: { mode: "explicit" } }]);
  expect(events.some(event => event.state === "prepared")).toBe(true);
  expect(events.some(event => event.state === "dispatched")).toBe(true);
  expect(events.filter(event => event.state === "prepared" || event.state === "dispatched").every(event => event.projections[0]?.mapping === "mapped" && event.projections[0]?.messageIndex === index)).toBe(true);
  expect(context.messages).toHaveLength(4);
});

it("adds the same tool-history boundary when request observation is absent", async () => {
  const requests: Record<string, any>[] = [], gateway = testGateway(requests), model = gateway.createModel(snapshot);
  await gateway.createStream(snapshot)(model, toolContext(), { apiKey: snapshot.apiKey }).result();
  expect(requests[0]!.input.find((item: any) => item.type === "function_call_output").output).toEqual([
    { type: "input_text", text: "42", prompt_cache_breakpoint: { mode: "explicit" } },
  ]);
});

it.each(["options", "breakpoint"] as const)("keeps an explicit caller %s policy through the stream hook composition", async policy => {
  const requests: Record<string, any>[] = [], gateway = testGateway(requests), model = gateway.createModel(snapshot);
  const result = await gateway.createStream(snapshot)(model, toolContext(), { apiKey: snapshot.apiKey, stableMessagePrefix: { messageIndex: 0, role: "user", text: "Calculate 6*7" }, onPayload: value => {
    const payload = value as Record<string, any>;
    if (policy === "options") payload.prompt_cache_options = { mode: "explicit", ttl: "12h" };
    else payload.input[0].content = [{ type: "input_text", text: "Caller-owned developer prefix", prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" } }];
  } }).result();
  expect(result.stopReason).toBe("stop");
  expect(requests[0]!.input.find((item: any) => item.type === "function_call_output").output).toBe("42");
  if (policy === "options") expect(requests[0]!.prompt_cache_options).toEqual({ mode: "explicit", ttl: "12h" });
  else expect(requests[0]!.input[0].content[0].prompt_cache_breakpoint).toEqual({ mode: "explicit", ttl: "12h" });
});

it("honors cacheRetention none without adding tool breakpoints or leaving implicit caching enabled", async () => {
  const requests: Record<string, any>[] = [], gateway = testGateway(requests), model = gateway.createModel(snapshot);
  const result = await gateway.createStream(snapshot)(model, toolContext(), { apiKey: snapshot.apiKey, cacheRetention: "none", stableMessagePrefix: { messageIndex: 0, role: "user", text: "Calculate 6*7" } }).result();
  expect(result.stopReason).toBe("stop");
  expect(requests[0]!.prompt_cache_options).toEqual({ mode: "explicit" });
  expect(requests[0]!.input.find((item: any) => item.type === "function_call_output").output).toBe("42");
  expect(JSON.stringify(requests[0])).not.toContain('"prompt_cache_breakpoint"');
});
it("retains the compatible endpoint for custom gateways and other model families", () => {
  const gateway = new PiModelGateway({ usage: {} as never, snapshotIdentity: () => ({}) });
  for (const overrides of [{ provider: "custom" as const }, { baseUrl: "https://gateway.example/v1" }, { modelId: "gpt-4o" }]) {
    expect(gateway.createModel({ ...snapshot, ...overrides }).api).toBe("openai-completions");
  }
});

it('keeps one stable user cache anchor before transient suffixes through three serialized Responses requests', async () => {
  const requests: Record<string, any>[] = [];
  const gateway = testGateway(requests), model = gateway.createModel(snapshot);
  const base = toolContext();
  const stable = { messageIndex: 0, role: 'user' as const, text: 'Calculate 6*7' };
  const contexts: Context[] = [
    { systemPrompt: base.systemPrompt!, messages: [base.messages[0]!, base.messages[3]!] },
    base,
    { ...base, messages: [...base.messages.slice(0, 3), { role: 'user', content: 'Transient budget: 18 remaining', timestamp: 8 }] },
  ];
  for (const context of contexts) {
    await gateway.createStream(snapshot)(model, context, { apiKey: snapshot.apiKey, stableMessagePrefix: stable }).result();
  }
  for (const payload of requests) {
    const users = payload.input.filter((item: any) => item.role === 'user');
    expect(users[0].content.at(-1)).toEqual({ type: 'input_text', text: 'Calculate 6*7', prompt_cache_breakpoint: { mode: 'explicit' } });
    expect(JSON.stringify(users.at(-1))).not.toContain('prompt_cache_breakpoint');
    expect(JSON.stringify(payload)).not.toContain('stableMessagePrefix');
  }
  expect(requests[0]!.input.findIndex((item: any) => item.role === 'user')).toBe(requests[2]!.input.findIndex((item: any) => item.role === 'user'));
  expect(requests[1]!.input.find((item: any) => item.type === 'function_call_output').output[0].prompt_cache_breakpoint).toEqual({ mode: 'explicit' });
});

it.each(['changed-text', 'shifted-prefix', 'duplicate', 'context-trimmed'] as const)('skips an unverifiable stable anchor after %s while retaining real tool history markers', async mode => {
  const requests: Record<string, any>[] = [], gateway = testGateway(requests), model = gateway.createModel(snapshot);
  const context = toolContext();
  if (mode === 'context-trimmed') context.messages = context.messages.slice(1);
  await gateway.createStream(snapshot)(model, context, { apiKey: snapshot.apiKey,
    stableMessagePrefix: { messageIndex: 0, role: 'user', text: 'Calculate 6*7' },
    onPayload: value => {
      const body = value as Record<string, any>;
      if (mode === 'changed-text') body.input.find((item: any) => item.role === 'user').content[0].text = 'changed by caller';
      if (mode === 'shifted-prefix') body.input.unshift({ role: 'user', content: [{ type: 'input_text', text: 'inserted by caller' }] });
      if (mode === 'duplicate') body.input.push(structuredClone(body.input.find((item: any) => item.role === 'user')));
    },
  }).result();
  for (const user of requests[0]!.input.filter((item: any) => item.role === 'user')) expect(JSON.stringify(user)).not.toContain('prompt_cache_breakpoint');
  expect(requests[0]!.input.find((item: any) => item.type === 'function_call_output').output[0].prompt_cache_breakpoint).toEqual({ mode: 'explicit' });
});

it('changes only cache annotations in the actual wire payload and preserves the immutable caller context', async () => {
  const requests: Record<string, any>[] = [], gateway = testGateway(requests), model = gateway.createModel(snapshot);
  const context = toolContext(), before = structuredClone(context);
  const stream = gateway.createStream(snapshot);
  await stream(model, context, { apiKey: snapshot.apiKey }).result();
  await stream(model, context, { apiKey: snapshot.apiKey, stableMessagePrefix: { messageIndex: 0, role: 'user', text: 'Calculate 6*7' } }).result();
  const semanticBytes = (body: unknown) => JSON.stringify(body, (key, value) => key === 'prompt_cache_breakpoint' ? undefined : value);
  expect(semanticBytes(requests[1])).toBe(semanticBytes(requests[0]));
  expect(context).toEqual(before);
  expect(requests[1]).not.toHaveProperty('stableMessagePrefix');
});

it.each(['custom-endpoint', 'non-responses', 'deepseek', 'qwen'] as const)('does not pass internal cache metadata or add the anchor for %s', async mode => {
  const requests: Record<string, any>[] = [];
  const config = mode === 'custom-endpoint' ? { ...snapshot, baseUrl: 'https://gateway.example/v1' } : mode === 'non-responses' ? { ...snapshot, modelId: 'gpt-4o' } : { ...snapshot, provider: mode };
  const gateway = new PiModelGateway({ usage: { startAttempt: () => ({ operationId: 'op', attemptId: 'a', update() {}, finish() {} }) }, snapshotIdentity: () => ({}), fetch: async (_input, init) => {
    requests.push(JSON.parse(init!.body as string));
    return mode === 'custom-endpoint' ? response() : new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  const model = gateway.createModel(config);
  await gateway.createStream(config)(mode === 'custom-endpoint' ? { ...model, api: 'openai-responses' } : model, toolContext(), {
    apiKey: config.apiKey, promptCacheScope: sharedScope, stableMessagePrefix: { messageIndex: 0, role: 'user', text: 'Calculate 6*7' },
  }).result();
  expect(requests).toHaveLength(1);
  expect(JSON.stringify(requests[0])).not.toContain('stableMessagePrefix');
  expect(JSON.stringify(requests[0])).not.toContain('promptCacheScope');
  expect(requests[0]!.prompt_cache_key).not.toBe(sharedScope);
  expect(JSON.stringify(requests[0])).not.toContain('prompt_cache_breakpoint');
});


const sharedScope = 'df-coding:' + 'a'.repeat(54);
it('writes one opt-in developer boundary with the shared key without changing wire semantics or append prefixes', async () => {
  const requests: Record<string, any>[] = [], gateway = testGateway(requests), model = gateway.createModel(snapshot);
  const context = toolContext(), original = structuredClone(context);
  const options = { apiKey: snapshot.apiKey, sessionId: 'session-one', stableMessagePrefix: { messageIndex: 0, role: 'user' as const, text: 'Calculate 6*7' } };
  await gateway.createStream(snapshot)(model, context, options).result();
  await gateway.createStream(snapshot)(model, context, { ...options, promptCacheScope: sharedScope }).result();
  const scoped = requests[1]!;
  expect(scoped.prompt_cache_key).toBe(sharedScope);
  expect(scoped.prompt_cache_key.length).toBeLessThanOrEqual(64);
  expect(scoped.input[0].content).toEqual([{ type: 'input_text', text: context.systemPrompt, prompt_cache_breakpoint: { mode: 'explicit' } }]);
  expect(scoped.input.find((item: any) => item.role === 'user').content[0].prompt_cache_breakpoint).toEqual({ mode: 'explicit' });
  expect(scoped.input.find((item: any) => item.type === 'function_call_output').output[0].prompt_cache_breakpoint).toEqual({ mode: 'explicit' });
  const normalize = (body: any) => JSON.stringify({ ...body, prompt_cache_key: undefined, input: body.input.map((item: any) => ({ ...item,
    ...(typeof item.content === 'string' ? { content: [{ type: 'input_text', text: item.content }] } : {}),
  })) }, (key, value) => key === 'prompt_cache_breakpoint' ? undefined : value);
  expect(normalize(scoped)).toBe(normalize(requests[0]));
  expect(context).toEqual(original);
  context.messages.push({ role: 'user', content: 'New task detail', timestamp: 10 });
  await gateway.createStream(snapshot)(model, context, { ...options, sessionId: 'session-two', promptCacheScope: sharedScope }).result();
  expect(requests[2]!.prompt_cache_key).toBe(sharedScope);
  expect(requests[2]!.input.slice(0, scoped.input.length)).toEqual(scoped.input);
  expect(JSON.stringify(scoped)).not.toContain('promptCacheScope');
});
it.each(['mutating-delete', 'mutating-override', 'returned-delete', 'returned-override'] as const)('keeps the caller %s cache key decision after the default', async mode => {
  const requests: Record<string, any>[] = [], gateway = testGateway(requests), model = gateway.createModel(snapshot);
  let seenKey: unknown;
  await gateway.createStream(snapshot)(model, toolContext(), { apiKey: snapshot.apiKey, promptCacheScope: sharedScope,
    onPayload: value => {
      const body = value as Record<string, any>;
      seenKey = body.prompt_cache_key;
      const chosen = mode.startsWith('returned') ? structuredClone(body) : body;
      if (mode.endsWith('delete')) delete chosen.prompt_cache_key;
      else chosen.prompt_cache_key = 'caller-key';
      return mode.startsWith('returned') ? chosen : undefined;
    },
  }).result();
  expect(seenKey).toBe(sharedScope);
  if (mode.endsWith('delete')) expect(requests[0]).not.toHaveProperty('prompt_cache_key');
  else expect(requests[0]!.prompt_cache_key).toBe('caller-key');
});
it.each(['disabled', 'options', 'breakpoint'] as const)('respects caller %s cache policy with the shared scope', async policy => {
  const requests: Record<string, any>[] = [], gateway = testGateway(requests), model = gateway.createModel(snapshot);
  await gateway.createStream(snapshot)(model, toolContext(), { apiKey: snapshot.apiKey, promptCacheScope: sharedScope,
    ...(policy === 'disabled' ? { cacheRetention: 'none' as const } : {}), onPayload: value => {
      const body = value as Record<string, any>;
      if (policy === 'options') body.prompt_cache_options = { mode: 'explicit' };
      if (policy === 'breakpoint') body.tools = [{ name: 'caller', prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' } }];
    },
  }).result();
  const body = requests[0]!;
  expect(body.input[0].content).toBe('Stable developer instructions');
  expect(body.input.find((item: any) => item.type === 'function_call_output').output).toBe('42');
  if (policy === 'disabled') expect(body.prompt_cache_key).not.toBe(sharedScope);
});
it.each(['moved', 'changed-role', 'changed-text', 'unsupported', 'missing', 'unproven'] as const)('skips the developer boundary after %s without losing tool boundaries', async mode => {
  const requests: Record<string, any>[] = [], gateway = testGateway(requests), model = gateway.createModel(snapshot), context = toolContext();
  if (mode === 'missing') delete context.systemPrompt;
  await gateway.createStream(snapshot)(model, context, { apiKey: snapshot.apiKey, promptCacheScope: sharedScope, onPayload: value => {
    const body = value as Record<string, any>;
    if (mode === 'moved') body.input.unshift({ role: 'user', content: 'caller insertion' });
    if (mode === 'changed-role') body.input[0].role = 'user';
    if (mode === 'changed-text') body.input[0].content = 'changed';
    if (mode === 'unsupported') body.input[0].content = [{ type: 'input_image', image_url: 'https://fixture.invalid/a.png' }];
    if (mode === 'unproven') body.input.unshift({ role: 'developer', content: 'caller-owned leading developer' });
  } }).result();
  expect(JSON.stringify(requests[0]!.input.filter((item: any) => item.type !== 'function_call_output'))).not.toContain('prompt_cache_breakpoint');
  expect(requests[0]!.input.find((item: any) => item.type === 'function_call_output').output[0].prompt_cache_breakpoint).toEqual({ mode: 'explicit' });
});
it.each(['', ' ', 'a'.repeat(65), 'bad\nkey'] as const)('ignores an invalid internal scope %j', async promptCacheScope => {
  const requests: Record<string, any>[] = [], gateway = testGateway(requests), model = gateway.createModel(snapshot);
  await gateway.createStream(snapshot)(model, toolContext(), { apiKey: snapshot.apiKey, promptCacheScope }).result();
  expect(requests[0]!.input[0].content).toBe('Stable developer instructions');
  expect(requests[0]!.prompt_cache_key).not.toBe(promptCacheScope);
  expect(JSON.stringify(requests[0])).not.toContain('promptCacheScope');
});
