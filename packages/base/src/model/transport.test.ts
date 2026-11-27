import { afterEach, expect, it, vi } from "vitest";
import { createUsageCollector } from "../usage/runtime.js";
import { PiModelGateway } from "./runtime.js";

const snapshot = { id: "profile", name: "fixture", provider: "custom" as const, protocol: "openai_compatible" as const, baseUrl: "https://fixture.invalid/v1", modelId: "fixture", contextWindow: 32000, apiKey: "secret" };
const response = (text = "ok") => new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
afterEach(() => vi.unstubAllGlobals());
it("uses host transport for completion and streaming, while preserving per-call overrides and cancellation", async () => {
  const direct = vi.fn(async () => { throw new Error("direct network unavailable"); });
  vi.stubGlobal("fetch", direct);
  const fetcher = vi.fn(async () => response());
  const gateway = new PiModelGateway({ usage: createUsageCollector({ now: () => new Date().toISOString(), createId: () => crypto.randomUUID(), getRecorder: () => undefined }), snapshotIdentity: () => ({}), fetch: fetcher });
  expect(await gateway.completeText(snapshot, "system", "hello")).toBe("ok");
  const stream = gateway.createStream(snapshot);
  const model = gateway.createModel(snapshot);
  const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
  expect((await stream(model, context, { apiKey: "secret" }).result()).stopReason).toBe("stop");
  const override = vi.fn(async () => response("override"));
  expect((await stream(model, context, { apiKey: "secret", fetch: override }).result()).content).toEqual([{ type: "text", text: "override" }]);
  const abort = new AbortController(); abort.abort();
  await expect(gateway.completeText(snapshot, "system", "hello", abort.signal)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(override).toHaveBeenCalledTimes(1);
  expect(direct).not.toHaveBeenCalled();
});
