import { expect, it, vi } from "vitest";
import type { AgentWorkerRequest } from "@deepfield/contracts";
import { createPiChatInteractionTools } from "./pi-chat-interaction-tools.js";
import { createExecutionHandoff } from "../agent/execution-handoff.js";
import { successfulToolOutput, trustedToolTraceStatus } from "../agent/pi-trusted-tool-output.js";

it("records a host interaction rejection as a known failure without granting completion or handoff", async () => {
  const receipt = { status: "error", error: { code: "interaction_unavailable", message: "Interaction unavailable", retryable: false } };
  const handoff = createExecutionHandoff();
  const tools = createPiChatInteractionTools({ requestId: "r" } as AgentWorkerRequest,
    { request: async () => ({ result: receipt }) } as any, handoff);
  const result = await tools[0]!.execute("rejected", { question: "Continue?" });
  expect(trustedToolTraceStatus("request_user_input", result)).toBe("failed");
  expect(successfulToolOutput(result)).toBeUndefined();
  expect(handoff.isRequested()).toBe(false);
  expect(result.content).toEqual([{ type: "text", text: JSON.stringify(receipt) }]);
  expect(trustedToolTraceStatus("request_user_input", structuredClone(result))).toBe("unknown");
});

it.each([undefined, { status: "error" }, { status: "error", error: { code: 1, message: "invalid" } },
  { status: "completed", summary: "claimed success" }])("keeps unrecognized interaction receipts unknown: %j", async receipt => {
  const handoff = createExecutionHandoff();
  const tools = createPiChatInteractionTools({ requestId: "r" } as AgentWorkerRequest,
    { request: async () => ({ result: receipt }) } as any, handoff);
  const result = await tools[0]!.execute("unknown", { question: "Continue?" });
  expect(trustedToolTraceStatus("request_user_input", result)).toBe("unknown");
});
it("registers questions without capabilities and only hands off the asking run", async () => {
  const request = { requestId: "r", context: {} } as AgentWorkerRequest;
  const host = { request: vi.fn(async () => ({ result: { id: "interaction", status: "waiting" } })) };
  const a = createExecutionHandoff(); const b = createExecutionHandoff();
  const tools = createPiChatInteractionTools(request, host, a);
  expect(tools.map(tool => tool.name)).toEqual(["request_user_input", "interaction_draft", "propose_actions"]);
  host.request.mockResolvedValueOnce({ result: { id: "", status: "error" } });
  await tools[0]!.execute("failed", { question: "Which?" });
  expect(a.isRequested()).toBe(false);
  await tools[0]!.execute("tool", { question: "Which?" });
  expect(host.request).toHaveBeenCalledWith("chat.interaction", { chatRequestId: "r", toolCallId: "tool", operation: "question", arguments: { question: "Which?" } });
  expect(a.isRequested()).toBe(true); expect(b.isRequested()).toBe(false);
  expect(tools.some(tool => tool.name.includes("approve"))).toBe(false);
});

it("hands off a concrete proposal without exposing an approval operation", async () => {
  const handoff = createExecutionHandoff();
  const host = { request: vi.fn(async () => ({ result: { id: "proposal", status: "waiting" } })) };
  const tools = createPiChatInteractionTools({ requestId: "r", context: {} } as AgentWorkerRequest, host, handoff);
  const proposal = tools.find(tool => tool.name === "propose_actions");
  expect(proposal).toBeDefined();
  const calls = [{ capabilityId: "records", actionId: "add", contractDigest: `sha256:${"a".repeat(64)}`, input: { name: "甲" } }];
  await proposal!.execute("propose", { calls });
  expect(host.request).toHaveBeenCalledWith("chat.interaction", { chatRequestId: "r", toolCallId: "propose", operation: "proposal.create", arguments: { calls } });
  expect(handoff.isRequested()).toBe(true);
});
