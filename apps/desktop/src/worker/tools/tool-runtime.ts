import { randomUUID } from "node:crypto";
import { currentTrace, startTraceSpan } from "@deepfield/base/trace/runtime";
import { Type } from "typebox";
import {
  TraceBudgetPool,
  ToolBudgetLedger,
  ToolPolicy,
  ToolRegistry,
  ToolRunner,
  ToolSet,
} from "@deepfield/base/tools/runtime";
import type {
  RetryClock,
  ToolActor,
  ToolAuditSink,
  ToolBudgetLimits,
  ToolBudgetSnapshot,
  ToolDefinition,
  ToolGrant,
} from "@deepfield/base/tools/runtime";
import type { ToolExecutionEvent, ToolExecutionResult, ToolRunRequest, ToolSyntheticAuditRecord } from "@deepfield/contracts";
import { MAX_PDF_BYTES, type SearchProvider } from "@deepfield/base/search";
import { ResourceStore, SafeHttpTransport, UrlPolicy, createNodeHttpAdapter } from "@deepfield/base/search/runtime";
import {
  createCheckLinkAccessibilityDefinition,
  createFetchPdfDefinition,
  createFetchUrlDefinition,
  createParseHtmlDefinition,
  createParsePdfDefinition,
  createReadWebpageDefinition,
  createSearchWebDefinition,
} from "@deepfield/base/tools/web";
import {
  createCalculatorDefinition,
  createConversationToolDefinitions,
  createConvertTimezoneDefinition,
  createCurrentDatetimeDefinition,
  type ConversationReader,
} from "@deepfield/utility-tools";
import type { ToolRuntime } from "../message-loop.js";
import { createPiAgentTools } from "./pi-tool-adapter.js";
import { CODING_MUTATION_TOOLS, CODING_TOOL_NAMES, createCodingToolDefinitions, type CodingToolBinding, type CodingToolSession } from "./coding-tools.js";
import type { HostClient } from "../host-client.js";

class RealRetryClock implements RetryClock {
  now(): number {
    return Date.now();
  }

  wait(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const timeout = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      if (typeof timeout === "object" && "unref" in timeout) {
        timeout.unref();
      }
      const onAbort = (): void => {
        clearTimeout(timeout);
        reject(new Error("aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

const probeInputSchema = Type.Object(
  { text: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);
const probeOutputSchema = Type.Object(
  { text: Type.String() },
  { additionalProperties: false },
);

/** Offline probe tool: no network. Only dev/test/opt-in assemblies register it. */
export function echoProbeDefinition(): ToolDefinition<typeof probeInputSchema, typeof probeOutputSchema> {
  return {
    identity: { name: "echo_probe", version: 1 },
    label: "Echo Probe",
    userFacing: { name: "回显探针", description: "回显输入文本" },
    description: "Offline probe tool that echoes its text input (no network).",
    inputSchema: probeInputSchema,
    outputSchema: probeOutputSchema,
    effect: "project.read",
    timeoutMs: 5000,
    retry: { maxRetries: 0, backoffMs: 0 },
    concurrency: 4,
    meter: { category: "none", countsBytes: false, countsTime: true },
    model: { formatOutput: (output) => `probe: ${output.text}` },
    execute: async ({ text }) => ({ text }),
  };
}

const PROBE_GRANTS: Record<ToolActor, boolean> = {
  main_agent: true,
  developer_probe: true,
  capability: false,
  child_agent: false,
  direct_ui: false,
};

/** Actor-scoped trusted ToolSet: one grant per identity, never mixed actors. */
export function createTrustedToolSet(actor: ToolActor, networkEnabled = false, codingEnabled = false, codingEditable = false): ToolSet {
  const grants: ToolGrant[] = [];
  if ((actor === "main_agent" || actor === "child_agent") && !(codingEnabled && codingEditable && actor === "main_agent")) {
    grants.push(
      {
        identity: { name: "get_current_datetime", version: 1 },
        actor,
        effect: "system.read",
      },
      {
        identity: { name: "calculator", version: 1 },
        actor,
        effect: "local.compute",
      },
      {
        identity: { name: "convert_timezone", version: 1 },
        actor,
        effect: "local.compute",
      },
      {
        identity: { name: "list_conversations", version: 1 },
        actor,
        effect: "conversation.read",
      },
      {
        identity: { name: "read_conversation", version: 1 },
        actor,
        effect: "conversation.read",
      },
      {
        identity: { name: "search_conversations", version: 1 },
        actor,
        effect: "conversation.read",
      },
    );
  }
  if (networkEnabled && (actor === "main_agent" || actor === "capability" || actor === "child_agent")) grants.push(
    { identity: { name: "web_search", version: 1 }, actor, effect: "network.read.public" },
    { identity: { name: "read_webpage", version: 1 }, actor, effect: "network.read.public" },
  );
  if (PROBE_GRANTS[actor]) {
    grants.push({
      identity: { name: "echo_probe", version: 1 },
      actor,
      effect: "project.read",
    });
  }
  if (codingEnabled && (actor === "main_agent" || actor === "child_agent")) {
    for (const name of CODING_TOOL_NAMES) grants.push({ identity: { name, version: 1 }, actor, effect: "project.read" });
    if (codingEditable) {
      for (const tool of CODING_MUTATION_TOOLS) grants.push({ identity: { name: tool.name, version: 1 }, actor, effect: tool.effect });
      grants.push({ identity: { name: "read_command_output", version: 1 }, actor, effect: "project.read" });
      grants.push({ identity: { name: "finish_coding", version: 1 }, actor, effect: "local.compute" });
      grants.push({ identity: { name: "discover_coding_tools", version: 1 }, actor, effect: "local.compute" });
    }
  }
  return new ToolSet(grants);
}

export { TraceBudgetPool, type TraceBudgetPoolOptions } from "@deepfield/base/tools/runtime";

export class SearchSessionRegistry {
  readonly #providers = new Map<string, SearchProvider>();

  bind(traceId: string, provider: SearchProvider): void {
    if (!traceId || this.#providers.has(traceId)) throw new Error("search session is already bound");
    this.#providers.set(traceId, provider);
  }

  get(traceId: string): SearchProvider {
    const provider = this.#providers.get(traceId);
    if (provider === undefined) throw new Error("search session is not bound");
    return provider;
  }

  release(traceId: string): void { this.#providers.delete(traceId); }
  has(traceId: string): boolean { return this.#providers.has(traceId); }
}

export const TRACE_BUDGET_LIMITS: ToolBudgetLimits = {
  maxCalls: 12,
  categoryCalls: { search: 1, link_check: 3, fetch: 3 },
};

export interface ToolRuntimeOptions {
  audit: ToolAuditSink;
  codingHost?: Pick<HostClient, "request">;
  conversationReader?: ConversationReader;
  retrieval?: {
    store?: ResourceStore;
    transport?: Pick<SafeHttpTransport, "fetch">;
  };
  registerProbe?: boolean;
  maxTraces?: number;
}

export interface PiToolContext {
  traceId: string;
  actor: ToolActor;
  projectId?: string;
  networkEnabled?: boolean;
  coding?: CodingToolBinding;
  agentTurnIndex?: number;
  batchId?: string;
  batchScopeFor?: (toolCallId: string) => {
    agentTurnIndex: number;
    batchId: string;
    toolCallId: string;
  } | undefined;
}

export interface UtilityToolRuntime extends ToolRuntime {
  registry: ToolRegistry;
  policy: ToolPolicy;
  runner: ToolRunner;
  audit: ToolAuditSink;
  run(
    request: ToolRunRequest,
    emit: (event: ToolExecutionEvent) => void,
    signal: AbortSignal,
  ): Promise<ToolExecutionResult>;
  createAgentTools(context: PiToolContext): ReturnType<typeof createPiAgentTools>;
  /** Persist a skipped/reused terminal call without dispatching ToolRunner or a Provider. */
  recordSynthetic(record: ToolSyntheticAuditRecord): Promise<void>;
  budgetSnapshot(traceId: string): ToolBudgetSnapshot;
  traceLedgerCount(): number;
  tracePool: TraceBudgetPool;
  searchSessions: SearchSessionRegistry;
  bindSearchProvider(traceId: string, provider: SearchProvider, limits?: ToolBudgetLimits): void;
  bindBudgetScope(scopeId: string, limits: ToolBudgetLimits, consumed?: { search: number; fetch: number }): void;
  attachBudgetScope(traceId: string, scopeId: string): void;
  /** Coordinator-only inheritance. Model-supplied child context cannot bind a project. */
  bindCodingChild(traceId: string, binding: CodingToolBinding): void;
  /** Coordinator invalidates parent observations after a committed integration. */
  invalidateCodingReadVersions(traceId: string): void;
  releaseBudgetScope(scopeId: string): boolean;
  /** Explicit end-of-trace; false while the trace has in-flight tokens. */
  releaseTrace(traceId: string): boolean;
}

export function createToolRuntime(options: ToolRuntimeOptions): UtilityToolRuntime {
  const registry = new ToolRegistry();
  const codingBindings = new Map<string, CodingToolSession>();
  const resourceStore = options.retrieval?.store ?? new ResourceStore();
  const transport =
    options.retrieval?.transport ??
    new SafeHttpTransport({
      policy: new UrlPolicy(),
      adapter: createNodeHttpAdapter(),
      maxBodyBytes: MAX_PDF_BYTES,
    });
  registry.register(createCurrentDatetimeDefinition());
  registry.register(createCalculatorDefinition());
  registry.register(createConvertTimezoneDefinition());
  if (options.conversationReader !== undefined) {
    const [listConversations, readConversation, searchConversations] =
      createConversationToolDefinitions(options.conversationReader);
    registry.register(listConversations);
    registry.register(readConversation);
    registry.register(searchConversations);
  }
  registry.register(createFetchUrlDefinition({ transport, store: resourceStore }));
  registry.register(createFetchPdfDefinition({ transport, store: resourceStore }));
  registry.register(createParseHtmlDefinition({ store: resourceStore }));
  registry.register(createParsePdfDefinition({ store: resourceStore }));
  registry.register(createReadWebpageDefinition({ transport, store: resourceStore }));
  registry.register(createCheckLinkAccessibilityDefinition({ transport }));
  const searchSessions = new SearchSessionRegistry();
  registry.register(createSearchWebDefinition((traceId) => searchSessions.get(traceId)));
  if (options.codingHost) {
    const [read, list, search, edit, write, bash, finish, readCommandOutput, discover] = createCodingToolDefinitions(options.codingHost, traceId => codingBindings.get(traceId));
    registry.register(read);
    registry.register(list);
    registry.register(search);
    registry.register(edit);
    registry.register(write);
    registry.register(bash);
    registry.register(finish);
    registry.register(readCommandOutput);
    registry.register(discover);
  }
  if (options.registerProbe === true) {
    registry.register(echoProbeDefinition());
  }
  registry.freeze();
  const policy = new ToolPolicy();
  const clock = new RealRetryClock();
  const tracePool = new TraceBudgetPool({
    limits: TRACE_BUDGET_LIMITS,
    ...(options.maxTraces !== undefined ? { maxTraces: options.maxTraces } : {}),
    clock: () => clock.now(),
  });
  const sharedBudgets = new Map<string, ToolBudgetLedger>();
  const traceScopes = new Map<string, string>();
  const budgetFor = (traceId: string) => sharedBudgets.get(traceScopes.get(traceId) ?? traceId) ?? tracePool.ledgerFor(traceId);
  const runner = new ToolRunner({
    registry,
    policy,
    budget: new ToolBudgetLedger({}, () => clock.now()),
    audit: options.audit,
    clock,
    budgetForTrace: budgetFor,
    globalConcurrency: 4,
    networkToolConcurrency: 2,
  });
  const toolSetByActor = new Map<ToolActor, ToolSet>();
  for (const actor of ["main_agent", "capability", "child_agent", "direct_ui", "developer_probe"] as const) {
    toolSetByActor.set(actor, createTrustedToolSet(actor));
  }
  return {
    registry,
    policy,
    runner,
    audit: options.audit,
    tracePool,
    searchSessions,
    bindBudgetScope(scopeId, limits, consumed) {
      if (!scopeId || sharedBudgets.has(scopeId) || tracePool.has(scopeId) || sharedBudgets.size >= 64) throw new Error("invalid_budget_scope");
      sharedBudgets.set(scopeId, new ToolBudgetLedger(limits, () => clock.now(), consumed));
    },
    attachBudgetScope(traceId, scopeId) {
      if (!sharedBudgets.has(scopeId) || traceScopes.has(traceId) || tracePool.has(traceId)) throw new Error("invalid_budget_binding");
      traceScopes.set(traceId, scopeId);
    },
    bindCodingChild(traceId, binding) {
      if (!options.codingHost || !traceScopes.has(traceId) || codingBindings.has(traceId) || !binding.chatRequestId || traceId === binding.chatRequestId) throw new Error("invalid_coding_child_binding");
      if (binding.childRunId !== undefined && binding.childRunId !== traceId) throw new Error("invalid_coding_child_binding");
      codingBindings.set(traceId, { chatRequestId: binding.chatRequestId, ...(binding.childRunId ? { childRunId: binding.childRunId } : {}), editable: binding.childRunId === traceId && binding.editable === true, readVersions: new Map() });
    },
    invalidateCodingReadVersions(traceId) { codingBindings.get(traceId)?.readVersions.clear(); },
    releaseBudgetScope(scopeId) {
      if (sharedBudgets.get(scopeId)?.activeCount()) return false;
      if ([...traceScopes.values()].includes(scopeId)) return false;
      sharedBudgets.delete(scopeId);
      return true;
    },
    bindSearchProvider(traceId, provider, limits) {
      if (limits !== undefined && !traceScopes.has(traceId)) tracePool.initializeTrace(traceId, limits);
      searchSessions.bind(traceId, provider);
    },
    traceLedgerCount: () => tracePool.size(),
    budgetSnapshot: (traceId) => budgetFor(traceId).snapshot(),
    releaseTrace(traceId) {
      if (traceScopes.has(traceId)) {
        codingBindings.get(traceId)?.commandOutputs?.close();
        codingBindings.get(traceId)?.searchProjection?.close();
        codingBindings.delete(traceId);
        traceScopes.delete(traceId);
        resourceStore.releaseTrace(traceId);
        searchSessions.release(traceId);
        return true;
      }
      const released = tracePool.releaseTrace(traceId);
      if (released) {
        codingBindings.get(traceId)?.commandOutputs?.close();
        codingBindings.get(traceId)?.searchProjection?.close();
        codingBindings.delete(traceId);
        resourceStore.releaseTrace(traceId);
        searchSessions.release(traceId);
      }
      return released;
    },
    async run(request, emit, signal): Promise<ToolExecutionResult> {
      return runner.execute(
        {
          executionId: request.executionId,
          traceId: request.traceId,
          tool: request.tool,
          input: request.input,
        },
        {
          traceId: request.traceId,
          actor: request.actor,
          ...(request.projectId !== undefined ? { projectId: request.projectId } : {}),
        toolSet: toolSetByActor.get(request.actor) ?? createTrustedToolSet(request.actor),
        },
        signal,
        emit,
      );
    },
    async recordSynthetic(record): Promise<void> {
      if (options.audit.recordSynthetic === undefined) {
        throw new Error("synthetic tool audit is unavailable");
      }
      await options.audit.recordSynthetic(record);
      const scope = currentTrace();
      if (scope) startTraceSpan("tool", scope.requestId, { executionId: record.executionId, toolName: record.tool.name, ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}), ...(record.agentTurnIndex !== undefined ? { turn: record.agentTurnIndex } : {}) }).end(record.status === "failed" ? "failed" : record.status);
    },
    createAgentTools(context) {
      if (context.actor === "child_agent" && context.coding !== undefined) throw new Error("child_coding_binding_requires_coordinator");
      const codingEnabled = options.codingHost !== undefined && (context.actor === "main_agent" && context.coding !== undefined || context.actor === "child_agent" && codingBindings.has(context.traceId));
      if (codingEnabled && context.actor === "main_agent") {
        const previous = codingBindings.get(context.traceId);
        if (previous && (previous.chatRequestId !== context.coding!.chatRequestId || previous.editable !== (context.coding!.editable === true))) throw new Error("coding session is already bound");
        if (!previous) codingBindings.set(context.traceId, { chatRequestId: context.coding!.chatRequestId, editable: context.coding!.editable === true, readVersions: new Map() });
      }
      const tools = createPiAgentTools(registry, runner, {
        traceId: context.traceId,
        actor: context.actor,
        ...(context.projectId !== undefined ? { projectId: context.projectId } : {}),
        ...(context.agentTurnIndex !== undefined ? { agentTurnIndex: context.agentTurnIndex } : {}),
        ...(context.batchId !== undefined ? { batchId: context.batchId } : {}),
        ...(context.batchScopeFor !== undefined ? { batchScopeFor: context.batchScopeFor } : {}),
        toolSet: context.networkEnabled === true || codingEnabled
          ? createTrustedToolSet(context.actor, context.networkEnabled === true, codingEnabled, codingBindings.get(context.traceId)?.editable === true)
          : toolSetByActor.get(context.actor) ?? createTrustedToolSet(context.actor),
      });
      const searchTool = tools.find((tool) => tool.name === "web_search");
      if (searchTool && searchSessions.has(context.traceId)) {
        const definition = createSearchWebDefinition(searchSessions.get(context.traceId));
        searchTool.parameters = definition.inputSchema;
        searchTool.description = definition.description;
      }
      return tools;
    },
  };
}

/** Projection of exactly the registered, granted Pi tools, including injected test tools. */
export function chatToolDirectory(runtime: UtilityToolRuntime, networkEnabled: boolean, coding?: CodingToolBinding): Array<{ name: string; description: string }> {
  const toolSet = createTrustedToolSet("main_agent", networkEnabled, coding !== undefined, coding?.editable === true);
  return runtime.registry.list().filter(definition => toolSet.has(definition.identity))
    .map(definition => {
      return { name: definition.userFacing?.name ?? definition.label,
        description: definition.userFacing?.description ?? definition.description };
    });
}

/** Main mirrors the production assembly's registration options without running tools. */
export const memoryToolDirectory = [
  { name: "查找与读取记忆", description: "查找已保存的偏好和约定" },
  { name: "保存与管理记忆", description: "按你的要求记住、修改、忘记或清空偏好" },
];
export function availableChatTools(networkEnabled: boolean, memoryEnabled = false): Array<{ name: string; description: string }> {
  const runtime = createToolRuntime({ audit: { start: async () => {}, finish: async () => {} },
    conversationReader: { listRecent: async () => [], read: async () => undefined, search: async () => [] } });
  return [...chatToolDirectory(runtime, networkEnabled), ...(memoryEnabled ? memoryToolDirectory : []),
    { name: "Agent 协作", description: "委派独立子任务、并行处理和交叉复核，再统一整理结果" }];
}
