import { CODING_COLLABORATION_PROMPT } from './chat/coding-collaboration-input.js';
import { readTextPage } from "../main/execution/workspace-paging.js";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTool } from "@earendil-works/pi-agent-core";
import type { HostClient } from "./host-client.js";
import { createUtilityAssembly } from "./assembly.js";
import { assistant, FakePiAgent, makeRuntime, makeRecordingInstalledPiRuntime, request, stubModel } from "./agent/pi-chat-agent-test-helpers.js";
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
        return method === "coding.call" ? { result: await readTextPage({ path: "README.md", bytes: Buffer.byteLength("Project acceptance fixture: 314159"), async *read() { yield Buffer.from("Project acceptance fixture: 314159"); } }) } : { acknowledged: true };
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
    expect(calls.filter(call => call.method === "coding.call")).toEqual(bound ? [{ method: "coding.call", payload: { chatRequestId: input.requestId, toolCallId: "coding-read-call", command: { operation: "read_page", path: "README.md" } } }] : []);
    expect(toolRuntime.traceLedgerCount()).toBe(0);
    if (bound) {
      expect(readResult).toEqual(expect.objectContaining({ content: [{ type: "text", text: expect.stringContaining("Project acceptance fixture: 314159") }] }));
      await expect(capturedRead!.execute("late-call", { path: "README.md" })).rejects.toThrow();
    }
    expect(endpoint.posted).toEqual(expect.arrayContaining([expect.objectContaining({ type: "completed", requestId: input.requestId })]));
    loop.dispose();
  });
});


it.each([false, true].flatMap(openai => [false, true].flatMap(online => [false, true].map(delegation => ({ openai, online, delegation })))))("narrows editable Coding with openai=$openai, network=$online and delegation=$delegation", async ({ openai, online, delegation }) => {
  let names: string[] = [];
  let prompt = "";
  const recording = makeRecordingInstalledPiRuntime([assistant("", { content: [{ type: "toolCall", id: "discover", name: "discover_coding_tools", arguments: { group: "all" } }], stopReason: "toolUse" }), assistant("", { content: [{ type: "toolCall", id: "finish", name: "finish_coding", arguments: { summary: "完成" } }], stopReason: "toolUse" })]);
  const createAgent = recording.runtime.createAgent;
  recording.runtime.createAgent = options => {
    names = options.initialState!.tools!.map(tool => tool.name);
    prompt = options.initialState!.systemPrompt!;
    return createAgent(options);
  };
  const host = { request: async () => ({ acknowledged: true }), handleReply() {}, dispose() {} } as unknown as HostClient;
  const endpoint = new InMemoryEndpoint();
  const { loop } = createUtilityAssembly({ endpoint, hostClient: host, agentMode: "pi", allowDelegation: delegation, piRuntime: recording.runtime });
  try {
    const input = request({ webSearch: online });
    if (openai) input.llm = { ...input.llm, provider: "openai", protocol: "openai_compatible", baseUrl: "https://api.openai.com/v1", modelId: "gpt-6.1-sol" };
    input.context.coding = { workspaceId: "w", generation: "g", name: "project", editable: true };
    endpoint.emit(input);
    await expect.poll(() => endpoint.posted.some(event => ["completed", "failed"].includes((event as { type: string }).type))).toBe(true);
    const collaborationNames = ["spawn_agent", "send_agent_message", "followup_agent", "wait_agents", "list_agents", "read_agent_result", "cancel_agent", "integrate_agent_changes"];
    const expanded = recording.requests[1]!.tools.map(tool => tool.name);
    for (const name of collaborationNames) expect(names).not.toContain(name);
    if (delegation) {
      expect(expanded).toEqual(expect.arrayContaining(["spawn_agent", "list_agents"]));
      for (const name of collaborationNames.filter(name => !["spawn_agent", "list_agents"].includes(name))) expect(expanded).not.toContain(name);
    } else for (const name of collaborationNames) expect(expanded).not.toContain(name);
    expect(names.sort()).toEqual(["bash", "finish_coding", "discover_coding_tools", "request_user_input", ...(!openai ? ["read_command_output"] : []), ...(online ? ["web_search", "read_webpage"] : [])].sort());
    expect(prompt).not.toContain(CODING_COLLABORATION_PROMPT);
    if (delegation) expect(recording.requests[1]!.systemPrompt).toContain('codingMode=write');
    expect(expanded.filter(name => !delegation || !collaborationNames.includes(name)).sort()).toEqual(["read", "list_files", "search_files", "edit", "write", "bash", "finish_coding", "read_command_output", "discover_coding_tools", "request_user_input", ...(online ? ["web_search", "read_webpage"] : [])].sort());
    expect(prompt).toContain("当前修改和测试无需重复准备业务表单");
    expect(prompt).not.toContain("propose_actions");
    expect(prompt).not.toContain("interaction_draft");
    expect(endpoint.posted).toEqual(expect.arrayContaining([expect.objectContaining({ type: "completed" })]));
  } finally { loop.dispose(); }
});

it.each([false, true])('keeps copied Coding model tool prose and ordering stable with openai=%s', async (openai) => {
  const recording = makeRecordingInstalledPiRuntime([
    assistant('', { content: [{ type: 'toolCall', id: 'discover', name: 'discover_coding_tools', arguments: { group: 'collaboration' } }], stopReason: 'toolUse' }),
    assistant('', { content: [{ type: 'toolCall', id: 'inspect-scope', name: 'list_agents', arguments: {} }], stopReason: 'toolUse' }),
    assistant('', { content: [{ type: 'toolCall', id: 'finish', name: 'finish_coding', arguments: { summary: 'Inspected current scope; no change needed.' } }], stopReason: 'toolUse' }),
  ]);
  const definitions: unknown[] = [];
  const createSession = recording.runtime.createSession;
  recording.runtime.createSession = (...args) => {
    const session = createSession(...args)!;
    return { ...session, streamFn: (model, context, options) => {
      definitions.push(context.tools?.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters })));
      return session.streamFn(model, context, options);
    } };
  };
  const endpoint = new InMemoryEndpoint();
  const host = { request: async () => ({ acknowledged: true }), handleReply() {}, dispose() {} } as unknown as HostClient;
  const { loop } = createUtilityAssembly({ endpoint, hostClient: host, agentMode: 'pi', allowDelegation: true, piRuntime: recording.runtime });
  try {
    const input = request();
    if (openai) input.llm = { ...input.llm, provider: "openai", protocol: "openai_compatible", baseUrl: "https://api.openai.com/v1", modelId: "gpt-6.1-sol" };
    input.context.coding = { workspaceId: 'w', generation: 'g', name: 'project', editable: true };
    endpoint.emit(input);
    await expect.poll(() => endpoint.posted.some(event => ['completed', 'failed'].includes((event as { type: string }).type))).toBe(true);
    expect(definitions).toHaveLength(3);
    const initialNames = ["bash", "finish_coding", "discover_coding_tools", "request_user_input", ...(!openai ? ["read_command_output"] : [])];
    const toolNames = (value: unknown) => (value as Array<{ name: string }>).map(tool => tool.name).sort();
    expect(toolNames(definitions[0])).toEqual(initialNames.sort());
    expect(toolNames(definitions[1])).toEqual([...initialNames, "spawn_agent", "list_agents"].sort());
    expect(definitions[2]).toEqual(definitions[1]);
    expect(recording.requests[2]!.systemPrompt).toBe(recording.requests[1]!.systemPrompt);
    expect(endpoint.posted).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'completed' })]));
  } finally { loop.dispose(); }
});

it('compiles only sourced product Coding context through the same ContextBuilder and binding used by the evaluation harness', async () => {
  const { ContextBuilder, MAIN_AGENT_SYSTEM_PROMPT } = await import('@deepfield/application');
  const { createRepositories, migrate, openDatabase } = await import('../../../../packages/persistence/src/testing/repositories.js');
  const { bindCodingRequest } = await import('../main/coding/request-binding.js');
  const db = openDatabase(':memory:'); migrate(db);
  const repositories = createRepositories(db);
  const conversation = repositories.conversations.create();
  repositories.messages.append(conversation.id, 'user', 'Original project requirement stays exact', 'history');
  repositories.messages.append(conversation.id, 'assistant', 'Previous answer stays exact', 'history');
  repositories.messages.append(conversation.id, 'user', 'Later steering stays exact', 'steering');
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const skillRoot = await mkdtemp(join(tmpdir(), 'coding-context-profile-'));
  await mkdir(join(skillRoot, 'profile-check'));
  const skillText = 'Project Skill: preserve all required verification boundaries.';
  await writeFile(join(skillRoot, 'profile-check', 'SKILL.md'), `---\nname: profile-check\ndescription: Profile context verification.\n---\n${skillText}\n`);
  const memoryEntry = { id: 'profile-memory', revision: 1, summary: 'Project constraint', content: 'Memory: keep the exact project requirement.', applicability: 'Current task', scope: '用户通用', origin: 'explicit' };

  const context = new ContextBuilder(repositories).build(conversation.id);
  const recording = makeRecordingInstalledPiRuntime([
    assistant('', { content: [{ type: 'toolCall', id: 'discover', name: 'discover_coding_tools', arguments: { group: 'collaboration' } }], stopReason: 'toolUse' }),
    assistant('', { content: [{ type: 'toolCall', id: 'finish', name: 'finish_coding', arguments: { summary: 'No changes needed.' } }], stopReason: 'toolUse' }),
  ]);
  const endpoint = new InMemoryEndpoint();
  const host = { request: async (method: string) => method === 'memory.call' ? { result: { status: 'ok', useEnabled: true, validRefs: [{ id: memoryEntry.id, revision: memoryEntry.revision }] } } : { acknowledged: true }, handleReply() {}, dispose() {} } as unknown as HostClient;
  const { loop } = createUtilityAssembly({ endpoint, hostClient: host, agentMode: 'pi', allowDelegation: true, piRuntime: recording.runtime, skillsDir: skillRoot });
  try {
    const input = bindCodingRequest({ ...request(), context }, { workspaceId: 'w', generation: 'g', name: 'fixture', editable: true });
    input.options.skillName = 'profile-check';
    input.context.memory = { state: 'ready', entries: [memoryEntry] };
    endpoint.emit(input);
    await expect.poll(() => endpoint.posted.some(event => ['completed', 'failed'].includes((event as { type: string }).type))).toBe(true);
    const first = recording.requests[0]!.systemPrompt;
    expect(first).toContain('你是 Deepfield 的主 Agent');
    expect(first).toContain('以本轮实际工具权限为准');
    expect(first).toContain('隔离项目根 /workspace');
    expect(first).toContain('验证目标行为和受影响边界的检查，遵守项目明确要求');
    expect(first).not.toContain('不绑定任何研究主题');
    expect(first).not.toContain('具体参数与操作状态交给确认卡和业务表单');
    expect(first).not.toContain('空队列只说明');
    expect(first).not.toContain(CODING_COLLABORATION_PROMPT);
    const messages = JSON.stringify(recording.requests[0]!.messages);
    for (const text of [skillText, memoryEntry.content, 'Original project requirement stays exact', 'Previous answer stays exact', 'Later steering stays exact', input.prompt]) expect(messages).toContain(text);
    expect(messages.indexOf('Original project requirement stays exact')).toBeLessThan(messages.indexOf('Previous answer stays exact'));
    expect(messages.indexOf('Previous answer stays exact')).toBeLessThan(messages.indexOf('Later steering stays exact'));
    const discovered = recording.requests[1]!.systemPrompt;
    for (const text of ['codingMode=write', '独立副本', 'read_agent_result', 'integrate_agent_changes']) expect(discovered).toContain(text);
    expect(context.systemPrompt).toBe(MAIN_AGENT_SYSTEM_PROMPT);
    expect(input.context.systemPrompt).toContain(MAIN_AGENT_SYSTEM_PROMPT);
  } finally { loop.dispose(); db.close(); await rm(skillRoot, { recursive: true, force: true }); }
});


it.each(['legacy', 'mismatched provenance'])('protects custom system and original user/steering order at the real Pi boundary: %s', async mode => {
  const { bindCodingRequest } = await import('../main/coding/request-binding.js');
  const custom = 'CUSTOM system: 空队列只说明当前没有队列项；这句话是用户约束，必须原样保留。';
  const input = request();
  input.context.systemPrompt = custom;
  if (mode !== 'legacy') input.context.productSystemPromptBlocks = [{ source: 'deepfield.main.chat', text: 'different owned text' }];
  input.context.messages = [{ role: 'user', content: 'Original user requirement', timestamp: 1 }, { role: 'assistant', content: 'Previous answer', timestamp: 2 }, { role: 'user', content: 'Later steering stays exact', timestamp: 3 }];
  const recording = makeRecordingInstalledPiRuntime([assistant('', { content: [{ type: 'toolCall', id: 'finish', name: 'finish_coding', arguments: { summary: 'No changes needed.' } }], stopReason: 'toolUse' })]);
  const endpoint = new InMemoryEndpoint();
  const host = { request: async () => ({ acknowledged: true }), handleReply() {}, dispose() {} } as unknown as HostClient;
  const { loop } = createUtilityAssembly({ endpoint, hostClient: host, agentMode: 'pi', allowDelegation: false, piRuntime: recording.runtime });
  try {
    endpoint.emit(bindCodingRequest(input, { workspaceId: 'w', generation: 'g', name: 'fixture', editable: true }));
    await expect.poll(() => endpoint.posted.some(event => ['completed', 'failed'].includes((event as { type: string }).type))).toBe(true);
    const wire = recording.requests[0]!;
    expect(wire.systemPrompt).toContain(custom);
    const text = JSON.stringify(wire.messages);
    const required = ['Original user requirement', 'Previous answer', 'Later steering stays exact', input.prompt];
    for (let i = 0; i < required.length; i++) { expect(text).toContain(required[i]); if (i > 0) expect(text.indexOf(required[i]!)).toBeGreaterThan(text.indexOf(required[i - 1]!)); }
    expect(input.context.systemPrompt).toBe(custom);
  } finally { loop.dispose(); }
});
