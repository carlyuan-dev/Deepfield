import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRepositories, migrate, openDatabase } from "../../../../../packages/persistence/src/testing/repositories.js";
import { ContextBuilder } from "@deepfield/application";
import { createPiChatAgent } from "../agent/pi-chat-agent.js";
import { assistant, capture, makeRecordingInstalledPiRuntime, request } from "../agent/pi-chat-agent-test-helpers.js";
import { PiModelGateway } from "@deepfield/base/model/runtime";
import { createUsageCollector } from "@deepfield/base/usage/runtime";
import { restoreSessionContext, transcriptMessage } from "./pi-session-transcript.js";

describe("persistent Pi Chat transcript", () => {
  it("allowlists native fields without credentials, hidden reasoning or signatures", () => {
    const native = assistant("", { content: [
      { type: "thinking", thinking: "private reasoning", thinkingSignature: "private signature" },
      { type: "text", text: "visible", textSignature: "private signature" },
      { type: "toolCall", id: "call", name: "web_search", arguments: { query: "valid", apiKey: "private key", headers: { Authorization: "private bearer" } } },
    ] });
    const encoded = JSON.stringify(transcriptMessage(native));
    expect(encoded).toContain("visible"); expect(encoded).toContain("valid");
    expect(encoded).not.toContain("private"); expect(encoded).not.toContain("headers");
  });
  it("retains paired normalized evidence through SQLite reload for an offline real-Pi request", async () => {
    const sourceUrl = "https://example.test/original?a=1&b=2";
    const online = makeRecordingInstalledPiRuntime([
      assistant("", { content: [{ type: "toolCall", id: "search-1", name: "web_search", arguments: { query: "original query" } }], stopReason: "toolUse" }),
      assistant("查到来源。"),
    ]);
    const dim = { limit: 4, remaining: 3, consumed: 1, reserved: 0, exhausted: false };
    const sessions = {
      createAgentTools: () => [{ name: "web_search", label: "search", description: "search", parameters: Type.Object({ query: Type.String() }), execute: async () => ({ content: [{ type: "text" as const, text: JSON.stringify({ results: [{ title: "Original source", url: sourceUrl, snippet: "Evidence" }] }) }], details: { apiKey: "must-not-persist", headers: { Authorization: "must-not-persist" }, budgetConsumed: true } }) }],
      bindSearchProvider: () => undefined, budgetSnapshot: () => ({ total: dim, categories: { search: dim, fetch: dim, parse: dim, link_check: dim, none: dim } }), recordSynthetic: async () => undefined, releaseTrace: () => true,
    };
    const run = await capture(createPiChatAgent(online.runtime, [], undefined, {}, sessions, undefined, () => ({} as never)), undefined, request({ webSearch: true }));
    expect(run.error).toBeUndefined();
    const checkpoints = run.events.filter(e => e.type === "transcript_checkpoint");
    expect(checkpoints.length).toBeGreaterThan(0);
    const dir = mkdtempSync(join(tmpdir(), "deepfield-session-"));
    const dbPath = join(dir, "session.sqlite");
    let db = openDatabase(dbPath); migrate(db);
    try {
      const repos = createRepositories(db); const conversation = repos.conversations.create();
      repos.messages.append(conversation.id, "user", "当前问题", "req-1");
      repos.messages.append(conversation.id, "assistant", "查到来源。", "req-1");
      for (const event of run.events) {
        if (event.type === "transcript_checkpoint") repos.chatSessions.checkpoint(conversation.id, "req-1", "enabled", event.messages);
        if (event.type === "tool_activity") repos.chatSessions.activity(conversation.id, "req-1", "enabled", event);
      }
      repos.chatSessions.complete(conversation.id, "req-1");
      db.close(); db = openDatabase(dbPath); migrate(db);
      const reloaded = createRepositories(db);
      const context = new ContextBuilder(reloaded).build(conversation.id);
      context.messages.push({ role: "user", content: "宿主上下文数据：当前交互 cancelled；cached-action-doc", timestamp: Date.now() });
      const saved = reloaded.chatSessions.list(conversation.id)[0]!;
      expect(JSON.stringify(saved)).not.toContain("must-not-persist");
      expect(saved.activities[0]).toMatchObject({ queryOrUrl: "original query", sources: [{ title: "Original source", url: sourceUrl }], status: "completed" });
      const offline = makeRecordingInstalledPiRuntime([assistant("沿用此前来源。")]);
      await capture(createPiChatAgent(offline.runtime, sessions.createAgentTools()), undefined, { ...request(), requestId: "req-offline", context });
      const sent = offline.requests[0]!;
      expect(sent.tools.some(t => t.name === "web_search")).toBe(false);
      expect(sent.messages.some(m => m.role === "toolResult" && JSON.stringify(m).includes(sourceUrl))).toBe(true);
      expect(sent.messages.some(m => m.role === "user" && JSON.stringify(m).includes("cached-action-doc"))).toBe(true);
      expect(sent.systemPrompt).not.toContain("cached-action-doc");
      expect(sent.messages.filter(m => m.role === "user" && JSON.stringify(m.content).includes("当前问题"))).toHaveLength(2);
      expect(sent.systemPrompt).toContain("network=enabled");
      expect(sent.systemPrompt).toContain("successfulNetworkResults=1");
      reloaded.conversations.delete(conversation.id);
      expect(reloaded.chatSessions.list(conversation.id)).toEqual([]);
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

it("replays persisted Responses tool calls without server item IDs that require discarded reasoning", async () => {
  const snapshot = { id: "openai", name: "GPT", provider: "openai" as const, protocol: "openai_compatible" as const, baseUrl: "https://api.openai.com/v1", modelId: "gpt-6-astra", contextWindow: 128000, apiKey: "fixture" };
  let payload: any;
  const gateway = new PiModelGateway({ usage: createUsageCollector({ now: () => new Date().toISOString(), createId: () => crypto.randomUUID(), getRecorder: () => undefined }), snapshotIdentity: () => ({}), fetch: async (_input, init) => { payload = JSON.parse(init!.body as string); return new Response("unavailable", { status: 503 }); } });
  const model = gateway.createModel(snapshot);
  const native = assistant("", { api: "openai-responses", provider: model.provider, model: model.id, content: [
    { type: "thinking", thinking: "hidden", thinkingSignature: JSON.stringify({ type: "reasoning", id: "rs_original", encrypted_content: "encrypted-original", summary: [] }) },
    { type: "toolCall", id: "call_original|fc_original", name: "calculator", arguments: { expression: "6*7" } },
  ], stopReason: "toolUse" });
  const result = { role: "toolResult" as const, toolCallId: "call_original|fc_original", toolName: "calculator", content: [{ type: "text" as const, text: "42" }], isError: false, timestamp: 2 };
  await gateway.createStream(snapshot)(model, { messages: [native, result] }, { apiKey: "fixture" }).result();
  expect(payload.input).toContainEqual(expect.objectContaining({ type: "reasoning", encrypted_content: "encrypted-original" }));
  expect(payload.input).toContainEqual(expect.objectContaining({ type: "function_call", id: "fc_original" }));
  const dir = mkdtempSync(join(tmpdir(), "deepfield-responses-session-"));
  const dbPath = join(dir, "session.sqlite");
  let db = openDatabase(dbPath); migrate(db);
  try {
    const repos = createRepositories(db); const conversation = repos.conversations.create();
    repos.messages.append(conversation.id, "user", "calculate", "req");
    repos.messages.append(conversation.id, "assistant", "42", "req");
    repos.chatSessions.checkpoint(conversation.id, "req", "disabled", [transcriptMessage(native)!, transcriptMessage(result)!]);
    repos.chatSessions.complete(conversation.id, "req");
    db.close(); db = openDatabase(dbPath); migrate(db);
    const context = new ContextBuilder(createRepositories(db)).build(conversation.id);
    const restored = restoreSessionContext(context, model);
    await gateway.createStream(snapshot)(model, { messages: restored.messages }, { apiKey: "fixture" }).result();
    const call = payload.input.find((item: any) => item.type === "function_call");
    expect(call).toMatchObject({ call_id: "call_original", name: "calculator" });
    expect(call).not.toHaveProperty("id");
    expect(payload.input).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id: "call_original" }));
    expect(JSON.stringify(payload)).not.toContain("encrypted-original");
    expect(JSON.stringify(payload)).not.toContain("No result provided");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
