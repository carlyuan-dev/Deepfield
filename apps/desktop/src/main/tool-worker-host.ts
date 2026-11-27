import { Value } from "typebox/value";
import { withTrace, type TraceScope } from '@deepfield/base/trace/runtime';
import { parseUsageAttempt, type UsageAttempt, type UsageDeliveryHealth } from "@deepfield/base/usage";
import {
  HostRequestSchema,
  type HostReply,
  type HostRequest,
  type HostRpcMethod,
} from "@deepfield/contracts";
import { TOOL_FAILURE_MESSAGES, type ToolAuditSink } from "@deepfield/base/tools";
import type { ConversationRepositories } from "./conversation-reader.js";
import { createRepositoryConversationReader } from "./conversation-reader.js";

export interface ToolWorkerHostOptions {
  coding?: { prepareApply?(requestId: string, toolCallId: string): Promise<unknown>; prepare?(requestId: string, toolCallId: string): Promise<unknown>; assertActive(requestId: string): void; call(requestId: string, command: import("@deepfield/contracts").CodingCommand, toolCallId?: string, childRunId?: string): Promise<unknown>; child?(requestId: string, command: import("./coding/child-execution-group.js").CodingChildCommand): Promise<unknown> };
  /** The host checks the originating request/root; the Worker cannot choose a foreign trace. */
  traceForMemory?(requestId: string, toolCallId: string, trace: TraceScope | undefined): TraceScope | undefined;
  collaboration?: { save(requestId: string, state: import("@deepfield/contracts").ChatCollaborationState): Promise<void> };
  memory?: { call(requestId: string, toolCallId: string, command: import("@deepfield/contracts").MemoryCommand): Promise<import("@deepfield/contracts").MemoryToolReply> };
  capabilityChat?: { call(chatRequestId: string, toolCallId: string, operation: "describe" | "invoke" | "task.get" | "task.cancel" | "read" | "open", args: unknown, actor?: "main_agent" | "child_agent"): Promise<unknown> };
  chatInteraction?: { call(chatRequestId: string, toolCallId: string, operation: "question" | "draft.read" | "draft.update" | "draft.transition" | "proposal.create", args: unknown): Promise<unknown> };
  usage?: { record(value: UsageAttempt): Promise<boolean>; health(sessionId: string, health: UsageDeliveryHealth): void };
  audit: ToolAuditSink;
  secrets: { get(name: string): string | undefined };
  conversationRepositories?: ConversationRepositories;
  postMessage(value: unknown): void;
  /** Bounded tombstone size for completed/late-duplicate host request ids. */
  maxCompletedIds?: number;
}

export interface ToolWorkerHost {
  handleRequest(value: unknown): void;
  dispose(): void;
}

const HOST_RPC_METHODS = new Set<HostRpcMethod>([
  "coding.call",
  "coding.child",
  "coding.prepare",
  "chat.collaboration",
  "memory.call",
  "capability.call",
  "chat.interaction",
  "usage.record", "usage.health",
  "audit.start",
  "audit.finish",
  "audit.synthetic",
  "secret.getProviderKey",
  "conversation.listRecent",
  "conversation.read",
  "conversation.search",
]);

function isRpcMethod(value: unknown): value is HostRpcMethod {
  return typeof value === "string" && HOST_RPC_METHODS.has(value as HostRpcMethod);
}

function reply(postMessage: (value: unknown) => void, value: HostReply): void {
  try {
    postMessage(value);
  } catch {
    // postMessage must never produce an unhandled rejection on the caller side.
  }
}

function safeHostRequestId(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as { hostRequestId?: unknown };
  if (typeof record.hostRequestId === "string" && record.hostRequestId.length > 0) {
    return record.hostRequestId;
  }
  return undefined;
}

function safeMethod(value: unknown): unknown {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  return (value as { method?: unknown }).method;
}

/**
 * Main-side narrow host RPC. Conversation access is read-only and limited to
 * list/read/search; no generic database or SQL method crosses this boundary.
 * Every reply is schema-valid: valid pending methods receive same-method
 * replies; malformed/unknown-method inputs receive the host.protocol variant.
 */
export function createToolWorkerHost(options: ToolWorkerHostOptions): ToolWorkerHost {
  let disposed = false;
  const active = new Set<string>();
  const completed = new Set<string>();
  const maxCompletedIds = options.maxCompletedIds ?? 256;
  const conversations =
    options.conversationRepositories === undefined
      ? undefined
      : createRepositoryConversationReader(options.conversationRepositories);

  function rememberCompleted(hostRequestId: string): void {
    completed.add(hostRequestId);
    if (completed.size > maxCompletedIds) {
      const oldest = completed.values().next().value;
      if (oldest !== undefined) {
        completed.delete(oldest);
      }
    }
  }

  async function handleValid(request: HostRequest): Promise<void> {
    const { hostRequestId, method } = request;
    try {
      if (method === "coding.apply.prepare") {
        if(!options.coding?.prepareApply)throw new Error("coding_unavailable");
        options.coding.assertActive(request.payload.chatRequestId);
        const result=await options.coding.prepareApply(request.payload.chatRequestId,request.payload.toolCallId);
        if(!disposed)reply(options.postMessage,{hostRequestId,kind:"host.reply",method,ok:true,payload:{result}});
        return;
      }
      if (method === "coding.prepare") {
        if (!options.coding?.prepare) throw new Error("coding_unavailable");
        options.coding.assertActive(request.payload.chatRequestId);
        const result = await options.coding.prepare(request.payload.chatRequestId, request.payload.toolCallId);
        options.coding.assertActive(request.payload.chatRequestId);
        if (!disposed) reply(options.postMessage, { hostRequestId, kind: "host.reply", method, ok: true, payload: { result } });
        return;
      }
      if (method === "coding.child") {
        if (!options.coding?.child) throw new Error("coding_unavailable");
        options.coding.assertActive(request.payload.chatRequestId);
        let result: unknown;
        try { result = await options.coding.child(request.payload.chatRequestId, request.payload); }
        catch (error) {
          if (request.payload.operation !== 'integrate') throw error;
          const reason = error instanceof Error ? error.message : '';
          const code = reason === 'execution_version_conflict' ? 'version_conflict'
            : reason === 'coding_child_review_required' || reason === 'coding_child_busy' || reason === 'coding_child_result_unavailable' || reason === 'execution_dependency_manifest_changed' ? 'execution_unavailable'
            : reason === 'execution_outcome_unconfirmed' || reason === 'execution_reconcile_required' ? 'execution_unknown' : 'executor_failed';
          result = { status: 'error', code, ...(reason === 'execution_dependency_manifest_changed' ? { message: '依赖清单变更暂不支持集成。父工作区保持不变。' } : reason === 'coding_child_review_required' ? { message: '请先读取完整子任务差异，使用 changeOffset 继续读取剩余部分。' } : {}) };
        }
        options.coding.assertActive(request.payload.chatRequestId);
        if (!disposed) reply(options.postMessage, { hostRequestId, kind: "host.reply", method, ok: true, payload: { result } });
        return;
      }
      if (method === "coding.call") {
        if (!options.coding) throw new Error("coding_unavailable");
        let result: unknown;
        try {
          if (request.payload.actor === "child_agent" && !request.payload.childRunId && (request.payload.command.operation === "write" || request.payload.command.operation === "exec")) throw new Error("coding_permission_denied");
          if (request.payload.childRunId && request.payload.actor !== "child_agent") throw new Error("coding_permission_denied");
          result = await options.coding.call(request.payload.chatRequestId, request.payload.command, request.payload.toolCallId, request.payload.childRunId);
          options.coding.assertActive(request.payload.chatRequestId);
        } catch (error) {
          const reason = error instanceof Error ? error.message : "";
          const code = reason === "coding_permission_denied" ? "permission_denied"
            : reason === "execution_version_conflict" || reason === "execution_read_required" ? "version_conflict"
            : reason === "execution_not_authorized" ? "execution_unavailable"
            : reason === "execution_outcome_unconfirmed" || reason === "execution_reconcile_required" || reason === "execution_receipt_failed" || reason === 'execution_stop_unconfirmed' ? "execution_unknown"
            : reason === 'execution_runtime_busy' ? 'execution_busy'
            : reason === 'execution_operation_conflict' || reason === 'execution_invalid_operation' ? 'invalid_input'
            : reason === 'execution_environment_unavailable' || reason === 'execution_child_unavailable' ? 'execution_unavailable'
            : reason === "execution_command_budget_exhausted" || reason === "execution_operation_budget_exhausted" ? "budget_exceeded"
            : /^execution_(?:operation_limit|command_limit|file_limit|import_limit|workspace_limit|deadline|deadline_exceeded)$/.test(reason) ? "execution_limit"
            : reason === "execution_binary_file" ? "unsupported_content_type"
            : reason === "execution_invalid_cursor" || reason === "execution_invalid_path" || reason === "execution_invalid_search" || reason === "execution_unsafe_workspace_entry" ? "invalid_input"
            : reason === "execution_session_closed" || reason === "execution_scope_closed" || reason === "workspace_scope_revoked" ? "scope_closed"
            : reason === "execution_file_changed" || reason === "workspace_snapshot_changed" || reason === "workspace_source_changed" ? "file_changed"
            : reason === "execution_file_not_found" || reason === "workspace_file_not_found" || reason === "workspace_directory_not_found" ? "file_not_found"
            : reason === "workspace_read_limit" ? "response_too_large"
            : reason === "workspace_binary_file" ? "unsupported_content_type"
            : reason.startsWith("workspace_invalid_") ? "invalid_input" : "executor_failed";
          result = { status: "error", code };
          console.warn("[coding] file_operation_failed", { requestId: request.payload.chatRequestId, operation: request.payload.command.operation, code });
        }
        if (!disposed) reply(options.postMessage, { hostRequestId, kind: "host.reply", method, ok: true, payload: { result } });
        return;
      }
      if (method === "chat.collaboration") {
        if (!options.collaboration) throw new Error("collaboration_unavailable");
        await options.collaboration.save(request.payload.chatRequestId, request.payload.state);
        if (!disposed) reply(options.postMessage, { hostRequestId, kind: "host.reply", method, ok: true, payload: { saved: true } });
        return;
      }
      if (method === "memory.call") {
        let result: import("@deepfield/contracts").MemoryToolReply;
        try {
          const { chatRequestId, toolCallId, command } = request.payload;
          let trace: TraceScope | undefined;
          try { trace = options.traceForMemory?.(chatRequestId, toolCallId, request.payload.trace); } catch { /* Optional association cannot fail the Memory operation. */ }
          result = await withTrace(trace, () => options.memory?.call(chatRequestId, toolCallId, command)) ?? { status: "unavailable" };
        }
        catch { result = { status: "failed", message: "记忆操作未完成，请稍后重试。" }; }
        if (!disposed) reply(options.postMessage, { hostRequestId, kind: "host.reply", method, ok: true, payload: { result } });
        return;
      }
      if (method === "chat.interaction") {
        let result: unknown;
        try {
          if (!options.chatInteraction) throw new Error("interaction_unavailable");
          result = await options.chatInteraction.call(request.payload.chatRequestId, request.payload.toolCallId,
            request.payload.operation, request.payload.arguments);
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          const candidate = error && typeof error === "object" && "code" in error ? error.code : undefined;
          const code = typeof candidate === "string" && ["revision_changed", "contract_changed", "not_found", "expired", "INPUT.INVALID", "proposal_mode_unsupported"].includes(candidate) ? candidate
            : message.startsWith("Stale request") || message === "Stale editor revision" ? "revision_changed"
            : message === "Inactive request" || message === "interaction_unavailable" ? "interaction_unavailable"
            : message === "Contract changed" ? "contract_changed"
            : message === "Package has no editable form bridge" ? "draft_unavailable" : "interaction_failed";
          result = { status: "error", error: { code, operation: request.payload.operation,
            message: code === "revision_changed" ? "交互状态已推进，请读取最新草稿或操作结果。"
              : code === "proposal_mode_unsupported" ? "当前提案形式不适用于该操作，尚未创建确认或执行操作。"
              : "交互操作未完成，请核对当前状态与输入后重试。",
            ...(code === "proposal_mode_unsupported" ? { recovery: "Do not retry the same calls proposal. For a single action, use capability_invoke with the described action, current contractDigest and input; the host prepares its ordinary confirmation and editable form before execution. If the user requested a bounded multi-action task, read each action's taskAuthorization: scope requires firstCall, rules and endCondition; calls is only for compatible exact_input actions. A corrected proposal still requires fresh user confirmation." } : {}),
            retryable: false } };
        }
        if (!disposed) reply(options.postMessage, { hostRequestId, kind: "host.reply", method, ok: true, payload: { result } });
        return;
      }
      if (method === "capability.call") {
        if (!options.capabilityChat) throw new Error("capability_unavailable");
        const result = await options.capabilityChat.call(request.payload.chatRequestId, request.payload.toolCallId,
          request.payload.operation, request.payload.arguments, request.payload.actor);
        if (!disposed) reply(options.postMessage, { hostRequestId, kind: "host.reply", method, ok: true, payload: { result } });
        return;
      }
      if (request.method === "usage.record" || request.method === "usage.health") {
        if (!options.usage) throw new Error("usage_unavailable");
        if (request.method === "usage.record") {
          if (!await options.usage.record(parseUsageAttempt(request.payload))) throw new Error("usage_failed");
        } else options.usage.health(request.payload.sessionId, request.payload.health);
        if (!disposed) reply(options.postMessage, { hostRequestId, kind: "host.reply", method: request.method, ok: true, payload: { acknowledged: true } });
        return;
      }
      if (method === "audit.start") {
        await options.audit.start({
          executionId: request.payload.executionId,
          traceId: request.payload.traceId,
          ...(request.payload.projectId !== undefined
            ? { projectId: request.payload.projectId }
            : {}),
          actor: request.payload.actor,
          tool: { name: request.payload.toolName, version: request.payload.toolVersion },
          attempts: 0,
          ...(request.payload.agentTurnIndex !== undefined
            ? { agentTurnIndex: request.payload.agentTurnIndex }
            : {}),
          ...(request.payload.batchId !== undefined ? { batchId: request.payload.batchId } : {}),
          ...(request.payload.toolCallId !== undefined
            ? { toolCallId: request.payload.toolCallId }
            : {}),
        });
        if (!disposed) {
          reply(options.postMessage, {
            hostRequestId,
            kind: "host.reply",
            method: "audit.start",
            ok: true,
            payload: { acknowledged: true },
          });
        }
        return;
      }
      if (method === "audit.finish") {
        await options.audit.finish({
          executionId: request.payload.executionId,
          traceId: request.payload.traceId,
          status: request.payload.status,
          attempts: request.payload.attempts,
          budgetConsumed: request.payload.budgetConsumed,
          ...(request.payload.status === "cancelled" && request.payload.errorCode !== undefined
            ? {
                failure: {
                  code: request.payload.errorCode,
                  message: TOOL_FAILURE_MESSAGES[request.payload.errorCode] ?? "tool failure",
                  retryable: false,
                  attempts: request.payload.attempts,
                },
              }
            : {}),
          ...(request.payload.status === "failed"
            ? {
                failure: {
                  code: request.payload.errorCode,
                  message: TOOL_FAILURE_MESSAGES[request.payload.errorCode] ?? "tool failure",
                  retryable: false,
                  attempts: request.payload.attempts,
                },
              }
            : {}),
          ...(request.payload.durationMs !== undefined
            ? { durationMs: request.payload.durationMs }
            : {}),
        });
        if (!disposed) {
          reply(options.postMessage, {
            hostRequestId,
            kind: "host.reply",
            method: "audit.finish",
            ok: true,
            payload: { acknowledged: true },
          });
        }
        return;
      }
      if (method === "audit.synthetic") {
        if (options.audit.recordSynthetic === undefined) {
          throw new Error("synthetic audit unavailable");
        }
        await options.audit.recordSynthetic({
          executionId: request.payload.executionId,
          traceId: request.payload.traceId,
          ...(request.payload.projectId !== undefined
            ? { projectId: request.payload.projectId }
            : {}),
          actor: request.payload.actor,
          tool: { name: request.payload.toolName, version: request.payload.toolVersion },
          status: request.payload.status,
          ...(request.payload.errorCode !== undefined
            ? { errorCode: request.payload.errorCode }
            : {}),
          agentTurnIndex: request.payload.agentTurnIndex,
          batchId: request.payload.batchId,
          toolCallId: request.payload.toolCallId,
          attempts: 0,
          budgetConsumed: false,
        });
        if (!disposed) {
          reply(options.postMessage, {
            hostRequestId,
            kind: "host.reply",
            method: "audit.synthetic",
            ok: true,
            payload: { acknowledged: true },
          });
        }
        return;
      }
      if (method === "conversation.listRecent") {
        if (conversations === undefined) throw new Error("conversation reader unavailable");
        const result = await conversations.listRecent(request.payload.limit);
        if (!disposed) {
          reply(options.postMessage, {
            hostRequestId,
            kind: "host.reply",
            method,
            ok: true,
            payload: { conversations: result },
          });
        }
        return;
      }
      if (method === "conversation.read") {
        if (conversations === undefined) throw new Error("conversation reader unavailable");
        const conversation = await conversations.read(
          request.payload.conversationId,
          request.payload.limit,
        );
        if (!disposed) {
          reply(options.postMessage, {
            hostRequestId,
            kind: "host.reply",
            method,
            ok: true,
            payload: { conversation: conversation ?? null },
          });
        }
        return;
      }
      if (method === "conversation.search") {
        if (conversations === undefined) throw new Error("conversation reader unavailable");
        const results = await conversations.search(
          request.payload.query,
          request.payload.maxResults,
        );
        if (!disposed) {
          reply(options.postMessage, {
            hostRequestId,
            kind: "host.reply",
            method,
            ok: true,
            payload: { results },
          });
        }
        return;
      }
      let apiKey: string | null = null;
      try {
        apiKey = options.secrets.get("deepseek.apiKey") ?? null;
      } catch {
        if (!disposed) {
          reply(options.postMessage, {
            hostRequestId,
            kind: "host.reply",
            method: "secret.getProviderKey",
            ok: false,
            code: "secret_unavailable",
          });
        }
        return;
      }
      if (!disposed) {
        reply(options.postMessage, {
          hostRequestId,
          kind: "host.reply",
          method: "secret.getProviderKey",
          ok: true,
          payload: { apiKey },
        });
      }
    } catch {
      if (!disposed) {
        reply(options.postMessage, {
          hostRequestId,
          kind: "host.reply",
          method,
          ok: false,
          code: method === "capability.call" ? "capability_unavailable" : method.startsWith("usage.") ? "usage_failed" : method.startsWith("conversation.")
            ? "conversation_unavailable"
            : "audit_failed",
        });
      }
    }
  }

  return {
    handleRequest(value: unknown): void {
      const hostRequestId = safeHostRequestId(value);
      if (disposed) {
        if (hostRequestId === undefined) {
          return;
        }
        const method = safeMethod(value);
        if (isRpcMethod(method)) {
          reply(options.postMessage, {
            hostRequestId,
            kind: "host.reply",
            method,
            ok: false,
            code: "host_disposed",
          });
        } else {
          reply(options.postMessage, {
            hostRequestId,
            kind: "host.reply",
            method: "host.protocol",
            ok: false,
            code: "host_disposed",
          });
        }
        return;
      }
      if (!Value.Check(HostRequestSchema, value)) {
        if (hostRequestId === undefined) {
          return;
        }
        const method = safeMethod(value);
        if (isRpcMethod(method)) {
          reply(options.postMessage, {
            hostRequestId,
            kind: "host.reply",
            method,
            ok: false,
            code: "invalid_request",
          });
        } else {
          reply(options.postMessage, {
            hostRequestId,
            kind: "host.reply",
            method: "host.protocol",
            ok: false,
            code: "invalid_request",
          });
        }
        return;
      }
      if (hostRequestId === undefined) {
        return;
      }
      if (active.has(hostRequestId) || completed.has(hostRequestId)) {
        // duplicate active request or late duplicate of a completed one:
        // never a second audit/secret call, never a second terminal reply.
        return;
      }
      active.add(hostRequestId);
      void handleValid(value)
        .catch(() => {
          // fully guarded: never an unhandled rejection
        })
        .finally(() => {
          active.delete(hostRequestId);
          rememberCompleted(hostRequestId);
        });
    },
    dispose() {
      disposed = true;
      active.clear();
    },
  };
}
