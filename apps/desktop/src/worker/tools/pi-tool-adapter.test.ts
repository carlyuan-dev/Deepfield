import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import {
  FakeAuditSink,
  FakeRetryClock,
  ToolBudgetLedger,
  ToolExecutionError,
  ToolPolicy,
  ToolRegistry,
  ToolRunner,
  ToolSet,
} from "@deepfield/tool-platform";
import type { ToolDefinition, ToolRunContext } from "@deepfield/tool-platform";
import { createPiChatAgent } from "../agent/pi-chat-agent.js";
import { assistant, FakePiAgent, makeRuntime, request, stubModel } from "../agent/pi-chat-agent-test-helpers.js";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { createPiAgentTools, deterministicOutputText, type PiToolAdapterContext } from "./pi-tool-adapter.js";
import { createToolRuntime } from "./tool-runtime.js";
import { createSearchWebDefinition } from "../../../../../packages/retrieval/src/search-tool.js";
import { publicationDate } from "../../../../../packages/retrieval/src/publication-date.js";

const factInputSchema = Type.Object(
  { subject: Type.String() },
  { additionalProperties: false },
);
const factOutputSchema = Type.Object(
  { fact: Type.String() },
  { additionalProperties: false },
);

function lookupFactDefinition(
  execute: ToolDefinition<typeof factInputSchema, typeof factOutputSchema>["execute"] = async ({ subject }) => ({ fact: `fact for ${subject}` }),
): ToolDefinition<typeof factInputSchema, typeof factOutputSchema> {
  return {
    identity: { name: "lookup_fact", version: 1 },
    label: "Lookup Fact",
    description: "Looks up a fact offline.",
    inputSchema: factInputSchema,
    outputSchema: factOutputSchema,
    effect: "project.read",
    timeoutMs: 1000,
    retry: { maxRetries: 0, backoffMs: 0 },
    concurrency: 1,
    meter: { category: "none", countsBytes: false, countsTime: true },
    model: { formatOutput: (output) => `fact: ${output.fact}` },
    execute,
  };
}

function makeRunner(registry: ToolRegistry, audit: FakeAuditSink, clock = new FakeRetryClock()): ToolRunner {
  return new ToolRunner({
    registry,
    policy: new ToolPolicy(),
    budget: new ToolBudgetLedger({ maxCalls: 100 }, () => clock.now()),
    audit,
    clock,
  });
}

function context(overrides: Partial<ToolRunContext> = {}): PiToolAdapterContext {
  return {
    traceId: "trace-1",
    actor: "main_agent",
    toolSet: new ToolSet([
      { identity: { name: "lookup_fact", version: 1 }, actor: "main_agent", effect: "project.read" },
    ]),
    ...overrides,
  };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

describe("pi tool adapter", () => {
  it.each([2, 10])("preserves duplicate-URL result dates by displayed rank with %s results", async (count) => {
    const registry = new ToolRegistry();
    const results = Array.from({ length: count }, (_, index) => ({ title: `来源${index + 1}`, url: "https://example.com/same", snippet: "摘要", rank: index + 1, provider: "doubao", date: index === 0 ? "2026-08-22" : "2026-09-23", sourceDate: publicationDate("doubao", "PublishTime", index === 0 ? "2026-08-22T09:16:00+08:00" : "2026-09-23T10:17:00+08:00") }));
    registry.register(createSearchWebDefinition({ id: "doubao", capabilities: { timeRange: true }, search: async () => ({ provider: "doubao", results }) }));
    const tools = createPiAgentTools(registry, makeRunner(registry, new FakeAuditSink()), context({ toolSet: new ToolSet([{ identity: { name: "web_search", version: 1 }, actor: "main_agent", effect: "network.read.public" }]) }));
    const result = await tools[0]!.execute("duplicate-call", { query: "公司", maxResults: count }, new AbortController().signal, () => {});
    const text = (result.content[0] as { text: string }).text;
    const displayed = JSON.parse(text).results;
    const origin = (result.details as { modelOrigin: { sources: Array<{ title: string; sourceDate: { rawValue: string } }>; formatting: { omittedItems: number } } }).modelOrigin;
    expect(displayed.map((entry: { rank: number }) => entry.rank)).toEqual(Array.from({ length: Math.min(count, 8) }, (_, index) => index + 1));
    expect(displayed.slice(0, 2).map((entry: { date: string }) => entry.date)).toEqual(["2026-08-22", "2026-09-23"]);
    expect(origin.sources.slice(0, 2).map(source => [source.title, source.sourceDate.rawValue])).toEqual([["来源1", "2026-08-22T09:16:00+08:00"], ["来源2", "2026-09-23T10:17:00+08:00"]]);
    expect(origin.sources).toHaveLength(Math.min(count, 8));
    expect(origin.sources.map(source => source.title)).toEqual(displayed.map((entry: { title: string }) => entry.title));
    expect(origin.formatting.omittedItems).toBe(count - Math.min(count, 8));
    expect(text).not.toContain("09:16:00");
  });
  it("keeps the canonical production search tool name", () => {
    const runtime = createToolRuntime({ audit: new FakeAuditSink() });
    const provider = { id: "test", capabilities: { timeRange: false }, search: async () => ({ provider: "test", results: [] }) };
    runtime.bindSearchProvider("trace-search", provider);
    expect(runtime.createAgentTools({ traceId: "trace-search", actor: "main_agent", networkEnabled: true }).map((tool) => tool.name)).toContain("web_search");
  });
  it("generates AgentTools only for granted definitions", () => {
    const registry = new ToolRegistry();
    registry.register(lookupFactDefinition());
    registry.register({
      ...lookupFactDefinition(),
      identity: { name: "fetch_url", version: 1 },
      effect: "network.read.public",
    });
    const audit = new FakeAuditSink();
    const runner = makeRunner(registry, audit);
    const tools = createPiAgentTools(registry, runner, context());
    expect(tools.map((tool) => tool.name)).toEqual(["lookup_fact"]);
  });

  it("sends the Pi input to the runner and returns formatOutput text", async () => {
    const registry = new ToolRegistry();
    registry.register(lookupFactDefinition());
    const audit = new FakeAuditSink();
    const runner = makeRunner(registry, audit);
    const tools = createPiAgentTools(registry, runner, context(), { executionIdFactory: () => "pi-exec-1" });
    const result = await tools[0]!.execute("pi-call-1", { subject: "robot" }, new AbortController().signal, () => {});
    expect(result.content[0]).toEqual({ type: "text", text: "fact: fact for robot" });
    expect(result.details).toEqual({ executionId: "pi-exec-1", budgetConsumed: true });
    expect(audit.records.some((record) => record.kind === "start")).toBe(true);
    expect(audit.records.some((record) => record.kind === "finish")).toBe(true);
  });

  it("resolves the current batch scope when each Pi tool call executes", async () => {
    const registry = new ToolRegistry();
    registry.register(lookupFactDefinition());
    const audit = new FakeAuditSink();
    const runner = makeRunner(registry, audit);
    const tools = createPiAgentTools(registry, runner, {
      ...context(),
      batchScopeFor: (toolCallId) => ({
        agentTurnIndex: 2,
        batchId: "batch-2",
        toolCallId,
      }),
    });

    await tools[0]!.execute(
      "pi-call-2",
      { subject: "robot" },
      new AbortController().signal,
      () => {},
    );

    expect(audit.records.find((record) => record.kind === "start")).toEqual({
      kind: "start",
      record: expect.objectContaining({
        agentTurnIndex: 2,
        batchId: "batch-2",
        toolCallId: "pi-call-2",
      }),
    });
  });

  it("maps controlled tool progress to onUpdate only", async () => {
    const registry = new ToolRegistry();
    registry.register(
      lookupFactDefinition(async (_input, _context, _signal, onProgress) => {
        onProgress?.({ kind: "fetching", message: "working" });
        return { fact: "fact" };
      }),
    );
    const audit = new FakeAuditSink();
    const runner = makeRunner(registry, audit);
    const tools = createPiAgentTools(registry, runner, context());
    const updates: unknown[] = [];
    const result = await tools[0]!.execute("pi-call-1", { subject: "robot" }, new AbortController().signal, (update) => updates.push(update));
    expect(result.content[0]).toEqual({ type: "text", text: "fact: fact" });
    // The runner snapshots controlled progress kinds only; free text never crosses.
    expect(updates).toEqual([{ content: [], details: { progress: { kind: "fetching" } } }]);
    expect(JSON.stringify(updates)).not.toContain("working");
  });

  it("propagates cancellation as a safe error", async () => {
    const registry = new ToolRegistry();
    registry.register(
      lookupFactDefinition(async (): Promise<{ fact: string }> => {
        await new Promise(() => {});
        return { fact: "never" };
      }),
    );
    const audit = new FakeAuditSink();
    const runner = makeRunner(registry, audit);
    const tools = createPiAgentTools(registry, runner, context());
    const controller = new AbortController();
    const promise = tools[0]!.execute("pi-call-1", { subject: "robot" }, controller.signal, () => {});
    controller.abort();
    await expect(promise).rejects.toThrow(/cancelled/);
  });

  it("converts runner failure into a fixed safe error without leaking cause or keys", async () => {
    const registry = new ToolRegistry();
    registry.register(
      lookupFactDefinition(async () => {
        throw new Error("secret executor failure with apiKey sk-leak");
      }),
    );
    const audit = new FakeAuditSink();
    const runner = makeRunner(registry, audit);
    const tools = createPiAgentTools(registry, runner, context());
    let error: unknown;
    try {
      await tools[0]!.execute("pi-call-1", { subject: "robot" }, new AbortController().signal, () => {});
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain("secret executor failure");
    expect(String(error)).not.toContain("sk-leak");
    expect(String(error)).not.toContain("apiKey");
  });

  it("uses the runner's authoritative consumption bit for after-dispatch invalid_input", async () => {
    const registry = new ToolRegistry();
    registry.register(
      lookupFactDefinition(async (_input, executionContext) => {
        executionContext.markBudgetConsumed?.();
        throw new ToolExecutionError("invalid_input");
      }),
    );
    const tools = createPiAgentTools(registry, makeRunner(registry, new FakeAuditSink()), context());

    await expect(
      tools[0]!.execute("pi-call-1", { subject: "robot" }, new AbortController().signal, () => {}),
    ).rejects.toThrow(/"code":"invalid_input".*"budgetConsumed":true/);
  });

  it.each(["timeout", "authentication_failed", "budget_exceeded"] as const)(
    "preserves the safe %s failure classification for the model",
    async (failureCode) => {
      const registry = new ToolRegistry();
      registry.register(
        lookupFactDefinition(async () => {
          throw new ToolExecutionError(failureCode);
        }),
      );
      const audit = new FakeAuditSink();
      const runner = makeRunner(registry, audit);
      const tools = createPiAgentTools(registry, runner, context());

      await expect(
        tools[0]!.execute(
          "pi-call-1",
          { subject: "robot" },
          new AbortController().signal,
          () => {},
        ),
      ).rejects.toThrow(
        `tool_failed {"code":"${failureCode}","message":"${
          failureCode === "timeout"
            ? "tool execution timed out"
            : failureCode === "authentication_failed"
              ? "authentication failed"
              : "budget exceeded"
        }","retryable":false,"attempts":1,"budgetConsumed":${
          "true"
        }${
          failureCode === "budget_exceeded"
            ? ',"instruction":"Do not call this tool again in this run. Use the results already collected and answer the user."'
            : ""
        }`,
      );
    },
  );

  it("shares one runner and audit gate between direct and Pi paths", async () => {
    let calls = 0;
    const registry = new ToolRegistry();
    registry.register({
      ...lookupFactDefinition(async () => {
        calls += 1;
        return { fact: `fact ${calls}` };
      }),
      concurrency: 2,
    });
    const audit = new FakeAuditSink({ deferFinish: true });
    const clock = new FakeRetryClock();
    const runner = makeRunner(registry, audit, clock);
    const runContext = context();
    const direct = runner.execute(
      { executionId: "direct-1", traceId: "trace-1", tool: { name: "lookup_fact", version: 1 }, input: { subject: "a" } },
      runContext,
      new AbortController().signal,
      () => {},
    );
    const tools = createPiAgentTools(registry, runner, runContext);
    const pi = tools[0]!.execute("pi-call-1", { subject: "b" }, new AbortController().signal, () => {});
    let directDone = false;
    let piDone = false;
    void direct.then(() => {
      directDone = true;
    });
    void pi.then(() => {
      piDone = true;
    });
    await audit.finishSeen();
    await flush();
    expect(directDone).toBe(false);
    expect(piDone).toBe(false);
    audit.releaseFinish();
    const [directResult, piResult] = await Promise.all([direct, pi]);
    expect(directResult.status).toBe("completed");
    expect(piResult.content[0]).toEqual({ type: "text", text: "fact: fact 2" });
    expect(calls).toBe(2);
    expect(audit.records.filter((record) => record.kind === "finish")).toHaveLength(2);
  });

  it("keeps createPiChatAgent tools default to [] and injects explicit tools", async () => {
    const defaultAgent = new FakePiAgent({
      events: [{ type: "agent_start" } as AgentEvent, { type: "agent_end", messages: [assistant("完成")] }],
    });
    await createPiChatAgent(makeRuntime(defaultAgent, stubModel)).run(request(), () => {}, new AbortController().signal);
    expect((defaultAgent.receivedOptions?.initialState as { tools?: unknown[] }).tools).toEqual([]);

    const explicitAgent = new FakePiAgent({
      events: [{ type: "agent_start" } as AgentEvent, { type: "agent_end", messages: [assistant("完成")] }],
    });
    const registry = new ToolRegistry();
    registry.register(lookupFactDefinition());
    const audit = new FakeAuditSink();
    const runner = makeRunner(registry, audit);
    const tools = createPiAgentTools(registry, runner, context());
    await createPiChatAgent(makeRuntime(explicitAgent, stubModel), tools).run(request(), () => {}, new AbortController().signal);
    expect((explicitAgent.receivedOptions?.initialState as { tools?: unknown[] }).tools).toEqual(tools);
  });
});

describe("deterministic output text (focused revision)", () => {
  it("caps output by UTF-8 bytes without splitting surrogate pairs", () => {
    const emoji = "😀".repeat(5000);
    const text = deterministicOutputText({ value: emoji });
    expect(text.endsWith("…(truncated)")).toBe(true);
    const body = text.slice(0, -"…(truncated)".length);
    expect(() => new TextDecoder().decode(new TextEncoder().encode(body))).not.toThrow();
    // the body must not end with a lone surrogate (half an emoji)
    const last = body.charCodeAt(body.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
  });

  it("is deterministic and bounded", () => {
    const output = { fact: "x".repeat(20000) };
    const first = deterministicOutputText(output);
    const second = deterministicOutputText(output);
    expect(first).toBe(second);
    expect(Buffer.byteLength(first, "utf8")).toBeLessThanOrEqual(8192 + 16);
  });

  it("passes through small JSON unchanged", () => {
    expect(deterministicOutputText({ fact: "robot" })).toBe('{"fact":"robot"}');
  });
});

const smoke = process.env.DEEPSEEK_API_KEY !== undefined ? describe : describe.skip;

smoke("deepseek tool calling smoke (opt-in, offline echo_probe)", () => {
  it("calls echo_probe and completes after the tool result", async () => {
    const { echoProbeDefinition, createTrustedToolSet } = await import("./tool-runtime.js");
    const registry = new ToolRegistry();
    registry.register(echoProbeDefinition());
    const audit = new FakeAuditSink();
    const runner = makeRunner(registry, audit);
    const tools = createPiAgentTools(registry, runner, {
      traceId: "smoke-1",
      actor: "main_agent",
      toolSet: createTrustedToolSet("main_agent"),
    });
    const agent = createPiChatAgent(undefined, tools);
    const events: { type: string }[] = [];
    await agent.run(
      { ...request(), llm: { ...request().llm, apiKey: process.env.DEEPSEEK_API_KEY as string } },
      (event) => events.push(event),
      new AbortController().signal,
    );
    expect(events.some((event) => event.type === "completed")).toBe(true);
    expect(audit.records.some((record) => record.kind === "finish")).toBe(true);
  }, 30000);
});

it('uses code-only recovery copy after the audited failure and preserves safe failure fields', async () => {
  const registry = new ToolRegistry();
  const received: unknown[][] = [];
  registry.register({ ...lookupFactDefinition(async () => { throw new ToolExecutionError('invalid_input', { secret: 'sk-secret-cause' }); }), model: {
    formatOutput: output => output.fact,
    formatFailure: (...args) => { received.push(args); return args[0] === 'invalid_input' ? 'Supply a subject string; example: {"subject":"topic"}.' : undefined; },
  } });
  const audit = new FakeAuditSink();
  const tools = createPiAgentTools(registry, makeRunner(registry, audit), context());
  let message = '';
  try { await tools[0]!.execute('recover', { subject: 'sk-secret-input' }); }
  catch (error) { message = (error as Error).message; }
  expect(received).toEqual([['invalid_input']]);
  const failure = JSON.parse(message.slice('tool_failed '.length));
  expect(failure).toMatchObject({ code: 'invalid_input', message: 'invalid tool input', attempts: 1, retryable: false, budgetConsumed: true, instruction: expect.stringContaining('example') });
  expect(message).not.toContain('sk-secret');
  expect(audit.records.at(-1)).toMatchObject({ kind: 'finish', record: { status: 'failed', durationMs: expect.any(Number) } });
});
