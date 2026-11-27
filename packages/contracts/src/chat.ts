import { CodingContextSchema } from "./coding.js";
import { ChatMemorySnapshotSchema } from "./memory.js";
import { ChatCollaborationStateSchema, ChatCollaborationEventSchema, type ChatAgentTask } from "./chat-collaboration.js";
import { ChatCompactionSchema } from "./compaction.js";
import { Type, type Static } from "typebox";
import { TraceContextSchema } from "@deepfield/base/trace";
import type { ConversationId, MessageId } from "./ids.js";
import type { Conversation } from "./conversations.js";
import { LlmRuntimeSnapshotSchema, SearchRuntimeSnapshotSchema, ToolAccessPolicySchema } from "./settings.js";
import { ChatHistoryTurnSchema, ChatTranscriptMessageSchema, ChatToolSourceSchema, type ChatToolSource } from "./chat-transcript.js";

export { DEFAULT_DEEPSEEK_MODEL_ID } from "@deepfield/base/config";

export const AgentContextMessageSchema = Type.Object(
  {
    role: Type.Union([Type.Literal("user"), Type.Literal("assistant")]),
    content: Type.String(),
    timestamp: Type.Number(),
    requestId: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type AgentContextMessage = Static<typeof AgentContextMessageSchema>;

/** Product-owned system text is kept in order beside its legacy rendering.
 * Unknown sources and callers without matching provenance remain protected. */
export const ProductSystemPromptBlockSchema = Type.Object({ source: Type.String(), text: Type.String() }, { additionalProperties: false });
export type ProductSystemPromptBlock = Static<typeof ProductSystemPromptBlockSchema>;

export const AgentContextSnapshotSchema = Type.Object(
  {
    conversationId: Type.String(),
    systemPrompt: Type.String(),
    productSystemPromptBlocks: Type.Optional(Type.Array(ProductSystemPromptBlockSchema)),
    humanPrompt: Type.Optional(Type.String()),
    memory: Type.Optional(ChatMemorySnapshotSchema),
    coding: Type.Optional(CodingContextSchema),
    compaction: Type.Optional(ChatCompactionSchema),
    collaboration: Type.Optional(ChatCollaborationStateSchema),
    finalizationSystemPrompt: Type.Optional(Type.String()),
    messages: Type.Array(AgentContextMessageSchema),
    historyTurns: Type.Optional(Type.Array(ChatHistoryTurnSchema)),
    capabilityDirectory: Type.Optional(Type.Array(Type.Object({
      capabilityId: Type.String({ minLength: 1 }), capabilityName: Type.String(), packageVersion: Type.String({ minLength: 1 }),
      actionId: Type.String({ minLength: 1 }), title: Type.String(), description: Type.String(),
      mode: Type.Union([Type.Literal("immediate"), Type.Literal("task")]),
      effects: Type.Object({ data: Type.Union([Type.Literal("read"), Type.Literal("write"), Type.Literal("destructive")]), consumesResources: Type.Boolean() }, { additionalProperties: false }),
      contractDigest: Type.String({ minLength: 1 }),
    }, { additionalProperties: false }), { maxItems: 100 })),
    capabilityHelp: Type.Optional(Type.Array(Type.Object({ name: Type.String({ minLength: 1 }),
      markdown: Type.Optional(Type.String({ maxLength: 8192 })) }, { additionalProperties: false }), { maxItems: 100 })),
  },
  { additionalProperties: false },
);
export type AgentContextSnapshot = Static<typeof AgentContextSnapshotSchema>;

/** Exact full rendering checks both source order and positions. Never search
 * mixed prose for a familiar sentence to infer its ownership. */
export function productSystemPromptBlocks(context: Pick<AgentContextSnapshot, 'systemPrompt' | 'productSystemPromptBlocks'>): ProductSystemPromptBlock[] {
  const blocks = context.productSystemPromptBlocks;
  return blocks && blocks.map(block => block.text).join('\n') === context.systemPrompt
    ? blocks.map(block => ({ ...block }))
    : [{ source: 'unattributed', text: context.systemPrompt }];
}

export const ChatRequestOptionsSchema = Type.Object(
  {
    webSearch: Type.Boolean(),
    skillName: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
export type ChatRequestOptions = Static<typeof ChatRequestOptionsSchema>;

export const AgentWorkerRequestSchema = Type.Object(
  {
    requestId: Type.String(),
    kind: Type.Literal("chat.prompt"),
    trace: Type.Optional(TraceContextSchema),
    prompt: Type.String(),
    context: AgentContextSnapshotSchema,
    options: ChatRequestOptionsSchema,
    llm: LlmRuntimeSnapshotSchema,
    search: Type.Optional(SearchRuntimeSnapshotSchema),
    toolAccess: ToolAccessPolicySchema,
  },
  { additionalProperties: false },
);
export type AgentWorkerRequest = Static<typeof AgentWorkerRequestSchema>;

export const ToolActivityStatusSchema = Type.Union([
  Type.Literal("running"),
  Type.Literal("completed"),
  Type.Literal("failed"),
  Type.Literal("skipped"),
  Type.Literal("reused"),
]);
export type ToolActivityStatus = Static<typeof ToolActivityStatusSchema>;

const toolActivityFields = {
  requestId: Type.String(),
  type: Type.Literal("tool_activity"),
  callKey: Type.String({ minLength: 1, maxLength: 64 }),
  name: Type.String({ minLength: 1, maxLength: 48 }),
  summary: Type.Optional(Type.String({ maxLength: 96 })),
  queryOrUrl: Type.Optional(Type.String({ maxLength: 8192 })),
  sources: Type.Optional(Type.Array(ChatToolSourceSchema, { maxItems: 20 })),
  resultCount: Type.Optional(Type.Integer({ minimum: 0 })),
  durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
  errorCode: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  agentTurnIndex: Type.Optional(Type.Integer({ minimum: 0 })),
  batchId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  toolCallId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
};

const ToolActivityEventSchema = Type.Union([
  Type.Object(
    {
      ...toolActivityFields,
      status: Type.Union([
        Type.Literal("running"),
        Type.Literal("completed"),
        Type.Literal("failed"),
      ]),
      budgetConsumed: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...toolActivityFields,
      status: Type.Union([Type.Literal("skipped"), Type.Literal("reused")]),
      budgetConsumed: Type.Literal(false),
    },
    { additionalProperties: false },
  ),
]);

const TransportFailureCodeSchema = Type.Union([
  Type.Literal("ECONNRESET"), Type.Literal("ECONNREFUSED"), Type.Literal("EHOSTUNREACH"), Type.Literal("ENETUNREACH"),
  Type.Literal("ETIMEDOUT"), Type.Literal("EAI_AGAIN"), Type.Literal("ENOTFOUND"), Type.Literal("EPIPE"),
  Type.Literal("UND_ERR_SOCKET"), Type.Literal("UND_ERR_CONNECT_TIMEOUT"), Type.Literal("UND_ERR_HEADERS_TIMEOUT"), Type.Literal("UND_ERR_BODY_TIMEOUT"),
]);
export const ChatFailureDiagnosticSchema = Type.Object({
  stage: Type.Union([Type.Literal("request"), Type.Literal("response_body")]),
  category: Type.Union([Type.Literal("network"), Type.Literal("timeout"), Type.Literal("unknown")]),
  name: Type.Optional(Type.Union([Type.Literal("Error"), Type.Literal("TypeError"), Type.Literal("AbortError"), Type.Literal("TimeoutError")])),
  code: Type.Optional(TransportFailureCodeSchema),
  causeCode: Type.Optional(TransportFailureCodeSchema),
  operationId: Type.String(),
  attemptId: Type.String(),
  requestId: Type.Optional(Type.String()),
  modelRequestId: Type.Optional(Type.String()),
}, { additionalProperties: false });
export type ChatFailureDiagnostic = Static<typeof ChatFailureDiagnosticSchema>;

export const AgentWorkerEventSchema = Type.Union([
  ChatCollaborationEventSchema,
  Type.Object({ requestId: Type.String(), type: Type.Literal("context_compacted"), compaction: ChatCompactionSchema }, { additionalProperties: false }),
  Type.Object({ requestId: Type.String(), type: Type.Literal("transcript_checkpoint"), messages: Type.Array(ChatTranscriptMessageSchema) }, { additionalProperties: false }),
  Type.Object(
    {
      requestId: Type.String(),
      type: Type.Literal("started"),
      skillName: Type.Optional(Type.String({ minLength: 1 })),
      webSearch: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { requestId: Type.String(), type: Type.Literal("text_delta"), delta: Type.String() },
    { additionalProperties: false },
  ),
  Type.Object(
    { requestId: Type.String(), type: Type.Literal("text_reset") },
    { additionalProperties: false },
  ),
  ToolActivityEventSchema,
  Type.Object(
    { requestId: Type.String(), type: Type.Literal("handed_off") },
    { additionalProperties: false },
  ),
  Type.Object(
    { requestId: Type.String(), type: Type.Literal("completed"), text: Type.String() },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      requestId: Type.String(),
      type: Type.Literal("failed"),
      code: Type.String(),
      message: Type.String(),
      failureDiagnostic: Type.Optional(ChatFailureDiagnosticSchema),
      /** Trusted host outcome replacing an unaccepted generated conclusion. */
      outcomeText: Type.Optional(Type.String({ maxLength: 2000 })),
    },
    { additionalProperties: false },
  ),
]);
export type AgentWorkerEvent = Static<typeof AgentWorkerEventSchema>;

export interface ChatMessage {
  id: MessageId;
  conversationId: ConversationId;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  requestId?: string;
  toolExecutions?: ChatToolExecution[];
  progressNotes?: string[];
  agentTasks?: ChatAgentTask[];
  cancelled?: boolean;
  status?: "failed";
  recovery?: { kind: "continue" };
}

export interface ChatToolExecution {
  callKey: string;
  name: string;
  status: ToolActivityStatus;
  agentTurnIndex?: number;
  batchId?: string;
  toolCallId?: string;
  budgetConsumed?: boolean;
  durationMs?: number;
  errorCode?: string;
  summary?: string;
  queryOrUrl?: string;
  sources?: ChatToolSource[];
  resultCount?: number;
}

export interface ChatSendResult {
  requestId: string;
  conversation: Conversation;
}
