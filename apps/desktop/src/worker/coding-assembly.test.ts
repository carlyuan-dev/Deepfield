import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTool } from "@earendil-works/pi-agent-core";
import type { HostClient } from "./host-client.js";
import { createUtilityAssembly } from "./assembly.js";
import { assistant, FakePiAgent, makeRuntime, request, stubModel } from "./agent/pi-chat-agent-test-helpers.js";
import { flushPending, InMemoryEndpoint } from "./message-loop-test-helpers.js";

describe("Coding tools in ordinary Chat", () => {
  it.each([false, true])("exposes read-only project tools exactly when the trusted request is bound: %s", async bound => {
    const calls: Array<{ method: string; payload: any }> = [];
    let readResult: unknown;
    let catalog = "";
    let visibleNames: string[] = [];
    let capturedRead: AgentTool<any> | undefined;
    const agent = new FakePiAgent({
      beforeEvents: async current => {
        const tools = (current.receivedOptions?.initialState as { tools: AgentTool<any>[] }).tools;
        visibleNames = tools.map(tool => tool.name);
        capturedRead = tools.find(tool => tool.name === "read");
        const directory = await tools.find(tool => tool.name === "view_available_features")!.execute("features-call", {});
        catalog = directory.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
        if (capturedRead) readResult = await capturedRead.execute("coding-read-call", { path: "README.md" });
      },
      events: [{ type: "agent_start" } as AgentEvent, { type: "agent_end", messages: [assistant("完成")] }],
    });
    const host = {
      request: async (method: string, payload: any) => {
        calls.push({ method, payload });
        return method === "coding.call" ? { result: { text: "Project acceptance fixture: 314159", version: "sha256:fixture" } } : { acknowledged: true };
      }, handleReply() {}, dispose() {},
    } as unknown as HostClient;
    const endpoint = new InMemoryEndpoint();
    const { loop, toolRuntime } = createUtilityAssembly({ endpoint, hostClient: host, agentMode: "pi", piRuntime: makeRuntime(agent, stubModel) });
    const input = request();
    if (bound) input.context.coding = { workspaceId: "workspace-id", generation: "generation-1", name: "Fixture project" };
    endpoint.emit(input);
    await flushPending();
    const fileTools = visibleNames.filter(name => ["read", "list_files", "search_files"].includes(name));
    expect(fileTools).toEqual(bound ? ["read", "list_files", "search_files"] : []);
    expect(catalog.includes("读取项目文件")).toBe(bound);
    expect(visibleNames).toEqual(expect.arrayContaining(["view_available_features", "interaction_draft", "propose_actions", "list_conversations"]));
    expect(visibleNames.filter(name => ["edit", "write", "bash"].includes(name))).toEqual([]);
    expect(calls.filter(call => call.method === "coding.call")).toEqual(bound ? [{ method: "coding.call", payload: { chatRequestId: input.requestId, toolCallId: "coding-read-call", command: { operation: "read", path: "README.md" } } }] : []);
    expect(toolRuntime.traceLedgerCount()).toBe(0);
    if (bound) {
      expect(readResult).toEqual(expect.objectContaining({ content: [{ type: "text", text: "Project acceptance fixture: 314159" }] }));
      await expect(capturedRead!.execute("late-call", { path: "README.md" })).rejects.toThrow();
    }
    expect(endpoint.posted).toEqual(expect.arrayContaining([expect.objectContaining({ type: "completed", requestId: input.requestId })]));
    loop.dispose();
  });
});


it.each([[false, false], [true, false], [false, true]])("narrows editable Coding while retaining network=%s and delegation=%s", async (online, delegation) => {
  let names: string[] = [];
  let prompt = "";
  const agent = new FakePiAgent({
    beforeEvents: async current => {
      names = current.receivedOptions!.initialState!.tools!.map(tool => tool.name);
      prompt = current.receivedOptions!.initialState!.systemPrompt!;
    },
    events: [{ type: "agent_start" } as AgentEvent, { type: "agent_end", messages: [assistant("完成")] }],
  });
  const host = { request: async () => ({ acknowledged: true }), handleReply() {}, dispose() {} } as unknown as HostClient;
  const endpoint = new InMemoryEndpoint();
  const { loop } = createUtilityAssembly({ endpoint, hostClient: host, agentMode: "pi", allowDelegation: delegation, piRuntime: makeRuntime(agent, stubModel) });
  try {
    const input = request({ webSearch: online });
    input.context.coding = { workspaceId: "w", generation: "g", name: "project", editable: true };
    endpoint.emit(input);
    await flushPending();
    const collaborationNames = ["spawn_agent", "send_agent_message", "followup_agent", "wait_agents", "list_agents", "read_agent_result", "cancel_agent"];
    if (delegation) expect(names).toEqual(expect.arrayContaining(collaborationNames));
    expect(names.filter(name => !delegation || !collaborationNames.includes(name)).sort()).toEqual(["read", "list_files", "search_files", "edit", "write", "bash", "finish_coding", "request_user_input", ...(online ? ["web_search", "read_webpage"] : [])].sort());
    expect(prompt).toContain("当前修改和测试无需重复准备业务表单");
    expect(prompt).not.toContain("propose_actions");
    expect(prompt).not.toContain("interaction_draft");
    expect(endpoint.posted).toEqual(expect.arrayContaining([expect.objectContaining({ type: "completed" })]));
  } finally { loop.dispose(); }
});
