import { describe, expect, it } from "vitest";
import { FakeAuditSink } from "@deepfield/base/tools/runtime";
import { createToolRuntime } from "./tool-runtime.js";
import type { HostClient } from "../host-client.js";

function setup() {
  const calls: Array<{ method: string; payload: any }> = [];
  const audit = new FakeAuditSink();
  const host = { request: async (method: string, payload: any) => {
    calls.push({ method, payload });
    if (payload.command.operation === "read") return { result: { text: "alpha\nexpected project content\nomega", version: "sha256:test" } };
    if (payload.command.operation === "list") return { result: { entries: [{ path: "src/main.ts", kind: "file", bytes: 42 }], nextOffset: 1 } };
    return { result: { matches: [{ path: "src/main.ts", line: 2, text: "expected project content" }], truncated: false } };
  } } as unknown as HostClient;
  const runtime = createToolRuntime({ audit, codingHost: host });
  const tools = runtime.createAgentTools({ traceId: "root-request", actor: "main_agent", coding: { chatRequestId: "root-request" } });
  const tool = (name: string) => tools.find(item => item.name === name)!;
  return { runtime, calls, audit, tool };
}

describe("Coding read-only tools", () => {
  it("reads the requested line through the host and shared audited Runner", async () => {
    const { runtime, calls, audit, tool } = setup();
    const result = await tool("read").execute("read-call", { path: "src/main.ts", offset: 2, limit: 1 });
    expect(result.content).toEqual([{ type: "text", text: "expected project content\n\n[1 more lines in file. Use offset=3 to continue.]" }]);
    expect(calls).toEqual([{ method: "coding.call", payload: { chatRequestId: "root-request", toolCallId: "read-call", command: { operation: "read", path: "src/main.ts" } } }]);
    expect(audit.records).toEqual([
      { kind: "start", record: expect.objectContaining({ tool: { name: "read", version: 1 }, toolCallId: "read-call", actor: "main_agent" }) },
      { kind: "finish", record: expect.objectContaining({ status: "completed", budgetConsumed: true }) },
    ]);
    expect(runtime.budgetSnapshot("root-request").total.consumed).toBe(1);
  });

  it("keeps listing and literal search bounded and exposes continuation", async () => {
    const { calls, tool } = setup();
    const listed = await tool("list_files").execute("list-call", { path: ".", limit: 10 });
    expect(listed.content[0]).toEqual({ type: "text", text: JSON.stringify({ entries: [{ path: "src/main.ts", kind: "file", bytes: 42 }], nextOffset: 1 }) });
    const searched = await tool("search_files").execute("search-call", { path: "src", query: "project.*", offset: 0, limit: 20 });
    expect(searched.content[0]).toEqual({ type: "text", text: JSON.stringify({ matches: [{ path: "src/main.ts", line: 2, text: "expected project content" }], truncated: false }) });
    expect(calls.map(call => call.payload.command)).toEqual([{ operation: "list", path: ".", limit: 10 }, { operation: "search", path: "src", query: "project.*", offset: 0, limit: 20 }]);
  });

  it("excludes file tools for unbound actors and rejects child-selected parent scopes", () => {
    const { runtime } = setup();
    for (const actor of ["main_agent", "child_agent", "capability", "direct_ui"] as const) {
      if (actor === "child_agent") {
        expect(() => runtime.createAgentTools({ traceId: actor, actor, coding: { chatRequestId: "root-request" } })).toThrow("child_coding_binding_requires_coordinator");
        expect(runtime.createAgentTools({ traceId: actor, actor }).some(tool => tool.name === "read")).toBe(false);
        continue;
      }
      const tools = runtime.createAgentTools({ traceId: actor, actor, ...(actor === "main_agent" ? {} : { coding: { chatRequestId: "root-request" } }) });
      expect(tools.map(tool => tool.name).filter(name => ["read", "list_files", "search_files"].includes(name))).toEqual([]);
    }
  });

  it("rejects traversal, absolute paths, invalid ranges and oversized queries before RPC", async () => {
    const { calls, tool } = setup();
    for (const path of ["../secret", "/etc/passwd", "src/../../secret", "C:\\secret", "a\\b"]) {
      await expect(tool("read").execute("bad-path", { path })).rejects.toThrow();
    }
    await expect(tool("read").execute("bad-range", { path: "src/main.ts", offset: -1 })).rejects.toThrow();
    await expect(tool("search_files").execute("bad-query", { path: "", query: "x".repeat(201) })).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it("revokes previously captured file tools when their trace is released", async () => {
    const { runtime, calls, tool } = setup();
    expect(runtime.releaseTrace("root-request")).toBe(true);
    await expect(tool("read").execute("stale-call", { path: "src/main.ts" })).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it("blocks host dispatch when the shared tool-call budget is exhausted", async () => {
    const { runtime, calls, tool } = setup();
    for (let index = 0; index < 12; index++) await tool("read").execute(`read-${index}`, { path: "src/main.ts" });
    await expect(tool("read").execute("over-budget", { path: "src/main.ts" })).rejects.toThrow(/budget_exceeded/u);
    expect(calls).toHaveLength(12);
    expect(runtime.budgetSnapshot("root-request").total.consumed).toBe(12);
  });
});


it('exposes bounded audited finish only to editable main requests and revokes released bindings', async () => {
  const { runtime, calls, audit } = setup();
  const main = runtime.createAgentTools({ traceId: 'editable', actor: 'main_agent', coding: { chatRequestId: 'editable', editable: true } });
  const finish = main.find(tool => tool.name === 'finish_coding')!;
  expect(finish).toBeDefined();
  const result = await finish.execute('submit', { summary: 'No change needed; inspected the existing result.' });
  expect(result.content).toEqual([{ type: 'text', text: 'No change needed; inspected the existing result.' }]);
  expect(runtime.budgetSnapshot('editable').total.consumed).toBe(1);
  expect(audit.records).toContainEqual({ kind: 'start', record: expect.objectContaining({ tool: { name: 'finish_coding', version: 1 }, toolCallId: 'submit' }) });
  expect(audit.records).toContainEqual({ kind: 'finish', record: expect.objectContaining({ status: 'completed' }) });
  for (const summary of ['', '  \n ', 'x'.repeat(16001)]) await expect(finish.execute('invalid', { summary })).rejects.toThrow();
  runtime.bindBudgetScope('family', { maxCalls: 10 });
  runtime.attachBudgetScope('child', 'family');
  runtime.bindCodingChild('child', { chatRequestId: 'editable', editable: true });
  expect(runtime.createAgentTools({ traceId: 'child', actor: 'child_agent' }).map(tool => tool.name)).not.toContain('finish_coding');
  expect(runtime.createAgentTools({ traceId: 'root-request', actor: 'main_agent' }).map(tool => tool.name)).not.toContain('finish_coding');
  expect(runtime.createAgentTools({ traceId: 'unbound', actor: 'main_agent' }).map(tool => tool.name)).not.toContain('finish_coding');
  expect(runtime.releaseTrace('editable')).toBe(true);
  await expect(finish.execute('stale', { summary: 'must fail' })).rejects.toThrow();
  expect(calls).toEqual([]);
});

it('cannot use finish to bypass an exhausted shared tool budget', async () => {
  const { runtime } = setup();
  const editable = runtime.createAgentTools({ traceId: 'limited', actor: 'main_agent', coding: { chatRequestId: 'limited', editable: true } });
  const finish = editable.find(tool => tool.name === 'finish_coding')!;
  for (let index = 0; index < 12; index++) await finish.execute(`used-${index}`, { summary: 'bounded receipt' });
  await expect(finish.execute('over-budget', { summary: 'must fail' })).rejects.toThrow(/budget_exceeded/u);
  expect(runtime.budgetSnapshot('limited').total.consumed).toBe(12);
});
