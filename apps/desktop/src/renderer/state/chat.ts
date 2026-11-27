import type { AgentWorkerEvent, ChatMessage, ChatToolSource, ChatAgentTask } from "@deepfield/contracts";

export type DraftStatus = "streaming" | "done" | "failed";

export interface ToolActivityView {
  callKey: string;
  name: string;
  status: "running" | "completed" | "failed" | "skipped" | "reused";
  agentTurnIndex?: number;
  batchId?: string;
  toolCallId?: string;
  budgetConsumed?: boolean;
  summary?: string;
  durationMs?: number;
  errorCode?: string;
  queryOrUrl?: string;
  sources?: ChatToolSource[];
  resultCount?: number;
}

export interface ChatMessageView {
  key: string;
  role: "user" | "assistant";
  content: string;
  status: "done" | DraftStatus;
  requestId: string | undefined;
  pending: boolean;
  /** Display-only skill used for this assistant reply; not persisted. */
  skillName?: string;
  /** Display-only marker for a reply generated with server-side web search. */
  webSearch?: boolean;
  /** Display-only tool activity for this reply; never persisted. */
  toolActivities: ToolActivityView[];
  progressNotes?: string[];
  agentTasks?: ChatAgentTask[];
  agentTaskRevision?: number;
  cancelled?: boolean;
  recovery?: { kind: "continue" };
}

export interface ChatState {
  conversationId: string | undefined;
  loadState: "idle" | "loading" | "ready" | "error";
  loadError: string | undefined;
  messages: ChatMessageView[];
  drafts: Record<string, ChatMessageView>;
  requestConversations: Record<string, string>;
  draftOrder: string[];
  sending: boolean;
  sendError: string | undefined;
  seq: number;
}

export const initialChatState: ChatState = {
  conversationId: undefined,
  loadState: "idle",
  loadError: undefined,
  messages: [],
  drafts: {},
  requestConversations: {},
  draftOrder: [],
  sending: false,
  sendError: undefined,
  seq: 0,
};

export type ChatAction =
  | { type: "LOAD_START"; conversationId: string }
  | { type: "LOAD_SUCCESS"; conversationId: string; messages: ChatMessage[] }
  | { type: "LOAD_ERROR"; conversationId: string; error: string }
  | { type: "USER_SUBMIT"; content: string; requestId: string }
  | { type: "WORKER_EVENT"; conversationId: string | undefined; event: AgentWorkerEvent }
  | { type: "SEND_ERROR"; requestId: string; error: string }
  | { type: "RESET" };

function toView(message: ChatMessage): ChatMessageView {
  return {
    key: message.id,
    role: message.role,
    content: message.content,
    status: message.status ?? "done",
    requestId: message.requestId,
    pending: false,
    ...(message.progressNotes?.length ? { progressNotes: message.progressNotes } : {}),
    ...(message.agentTasks ? { agentTasks: message.agentTasks } : {}),
    ...(message.cancelled ? { cancelled: true } : {}),
    ...(message.recovery ? { recovery: message.recovery } : {}),
    toolActivities: (message.toolExecutions ?? []).map((execution) => ({
      callKey: execution.callKey,
      name: execution.name,
      status: execution.status,
      ...(execution.agentTurnIndex === undefined ? {} : { agentTurnIndex: execution.agentTurnIndex }),
      ...(execution.batchId === undefined ? {} : { batchId: execution.batchId }),
      ...(execution.toolCallId === undefined ? {} : { toolCallId: execution.toolCallId }),
      ...(execution.budgetConsumed === undefined ? {} : { budgetConsumed: execution.budgetConsumed }),
      ...(execution.durationMs === undefined ? {} : { durationMs: execution.durationMs }),
      ...(execution.errorCode === undefined ? {} : { errorCode: execution.errorCode }),
      ...(execution.summary === undefined ? {} : { summary: execution.summary }),
      ...(execution.queryOrUrl === undefined ? {} : { queryOrUrl: execution.queryOrUrl }),
      ...(execution.sources === undefined ? {} : { sources: execution.sources }),
      ...(execution.resultCount === undefined ? {} : { resultCount: execution.resultCount }),
    })),
  };
}

function finalizeDraft(
  state: ChatState,
  messages: ChatMessageView[],
  requestConversations: Record<string, string>,
  requestId: string,
  draft: ChatMessageView,
): ChatState {
  const userIndex = messages.findIndex((message) => message.requestId === requestId);
  if (userIndex < 0) {
    return {
      ...state,
      messages,
      requestConversations,
      drafts: { ...state.drafts, [requestId]: draft },
    };
  }
  const finalized = { ...draft, key: `assistant-${requestId}`, requestId };
  const finalizedMessages = [...messages];
  finalizedMessages.splice(userIndex + 1, 0, finalized);
  const drafts = { ...state.drafts };
  delete drafts[requestId];
  const cleanedRequestConversations = { ...requestConversations };
  delete cleanedRequestConversations[requestId];
  return {
    ...state,
    messages: finalizedMessages,
    requestConversations: cleanedRequestConversations,
    draftOrder: state.draftOrder.filter((id) => id !== requestId),
    drafts,
  };
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "LOAD_START":
      return {
        ...initialChatState,
        conversationId: action.conversationId,
        loadState: "loading",
        requestConversations: state.requestConversations,
        drafts: state.drafts,
        draftOrder: state.draftOrder,
      };
    case "LOAD_SUCCESS":
      if (state.conversationId !== action.conversationId) {
        return state;
      }
      return {
        ...state,
        loadState: "ready",
        messages: action.messages.filter(message => !(message.status === "failed" && message.requestId !== undefined && state.drafts[message.requestId]?.status === "streaming")).map(toView),
        sending: state.draftOrder.some(
          (requestId) =>
            state.requestConversations[requestId] === action.conversationId &&
            state.drafts[requestId]?.status === "streaming",
        ),
      };
    case "LOAD_ERROR":
      if (state.conversationId !== action.conversationId) {
        return state;
      }
      return { ...state, loadState: "error", loadError: action.error };
    case "USER_SUBMIT":
      return {
        ...state,
        sending: true,
        sendError: undefined,
        seq: state.seq + 1,
        requestConversations:
          state.conversationId === undefined
            ? state.requestConversations
            : { ...state.requestConversations, [action.requestId]: state.conversationId },
        messages: [
          ...state.messages,
          {
            key: `local-${state.seq}`,
            role: "user",
            content: action.content,
            status: "done",
            requestId: action.requestId,
            pending: true,
            toolActivities: [],
          },
        ],
      };
    case "SEND_ERROR":
      const requestConversations = { ...state.requestConversations };
      delete requestConversations[action.requestId];
      return {
        ...state,
        sending: false,
        sendError: action.error,
        messages: state.messages.filter(
          (message) => !(message.pending && message.requestId === action.requestId),
        ),
        requestConversations,
      };
    case "WORKER_EVENT": {
      const { event, conversationId } = action;
      if (event.type === "transcript_checkpoint") return state;
      if (conversationId === undefined) {
        return state;
      }
      const requestId = event.requestId;
      if (
        state.conversationId !== conversationId &&
        state.requestConversations[requestId] !== conversationId
      ) {
        return state;
      }
      const existing = state.drafts[requestId];
      if (existing !== undefined && (existing.status === "done" || existing.status === "failed")) {
        return state;
      }
      if (existing === undefined && state.requestConversations[requestId] === undefined) {
        const finalizedAssistantIndex = state.messages.findIndex(
          (message) => message.key === `assistant-${requestId}`,
        );
        const latestRequestUserIndex = state.messages.findLastIndex(
          (message) => message.role === "user" && message.requestId === requestId,
        );
        if (finalizedAssistantIndex > latestRequestUserIndex) {
          return state;
        }
      }
      const requestConversations = { ...state.requestConversations };
      if (requestConversations[requestId] === undefined) {
        requestConversations[requestId] = conversationId;
      }
      const messages =
        state.conversationId === conversationId
          ? state.messages.map((message) =>
              message.pending && message.requestId === requestId
                ? { ...message, pending: false }
                : message,
            )
          : state.messages;
      let draft: ChatMessageView =
        existing ?? {
          key: `draft-${requestId}`,
          role: "assistant",
          content: "",
          status: "streaming",
          requestId,
          pending: false,
          toolActivities: [],
        };
      const draftOrder =
        existing === undefined ? [...state.draftOrder, requestId] : state.draftOrder;
      let sending = state.conversationId === conversationId && event.type !== "completed" && event.type !== "failed" && event.type !== "handed_off" ? true : state.sending;
      switch (event.type) {
        case "agent_tasks":
          if (event.revision < (draft.agentTaskRevision ?? -1)) return state;
          draft = { ...draft, agentTasks: event.tasks, agentTaskRevision: event.revision };
          break;
        case "started":
          draft = {
            ...draft,
            status: "streaming",
            ...(event.skillName !== undefined ? { skillName: event.skillName } : {}),
            ...(event.webSearch === true ? { webSearch: true } : {}),
          };
          sending = state.conversationId === conversationId ? true : state.sending;
          break;
        case "text_delta":
          draft = { ...draft, content: draft.content + event.delta };
          break;
        case "text_reset":
          draft = { ...draft, content: "", progressNotes: [...(draft.progressNotes ?? []), ...(draft.content.trim() ? [draft.content] : [])] };
          break;
        case "tool_activity": {
          const activityIndex = draft.toolActivities.findIndex(
            (activity) => activity.callKey === event.callKey,
          );
          const activity: ToolActivityView = {
            callKey: event.callKey,
            name: event.name,
            status: event.status,
            ...(event.summary === undefined ? {} : { summary: event.summary }),
            ...(event.errorCode === undefined ? {} : { errorCode: event.errorCode }),
            ...(event.agentTurnIndex === undefined ? {} : { agentTurnIndex: event.agentTurnIndex }),
            ...(event.batchId === undefined ? {} : { batchId: event.batchId }),
            ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
            ...(event.budgetConsumed === undefined ? {} : { budgetConsumed: event.budgetConsumed }),
            ...(event.queryOrUrl === undefined ? {} : { queryOrUrl: event.queryOrUrl }),
            ...(event.sources === undefined ? {} : { sources: event.sources }),
            ...(event.resultCount === undefined ? {} : { resultCount: event.resultCount }),
            ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
          };
          if (activityIndex < 0) {
            draft = { ...draft, toolActivities: [...draft.toolActivities, activity] };
          } else {
            const toolActivities = [...draft.toolActivities];
            toolActivities[activityIndex] = activity;
            draft = { ...draft, toolActivities };
          }
          break;
        }
        case "completed":
          draft = {
            ...draft,
            content: event.text,
            ...(draft.progressNotes ? { progressNotes: draft.progressNotes.filter(note => note.trim() !== event.text.trim()) } : {}),
            status: "done",
            toolActivities: draft.toolActivities.map((activity) =>
              activity.status === "running" ? { ...activity, status: "completed" } : activity,
            ),
          };
          sending = state.conversationId === conversationId ? false : state.sending;
          return { ...finalizeDraft(state, messages, requestConversations, requestId, draft), sending };
        case "handed_off":
          draft = { ...draft, status: "done", toolActivities: draft.toolActivities.map(activity =>
            activity.status === "running" ? { ...activity, status: "completed" } : activity) };
          sending = state.conversationId === conversationId ? false : state.sending;
          return { ...finalizeDraft(state, messages, requestConversations, requestId, draft), sending };
        case "failed":
          draft = {
            ...draft,
            ...(event.outcomeText === undefined ? {} : { content: event.outcomeText }),
            status: "failed",
            cancelled: event.code === "cancelled",
            toolActivities: draft.toolActivities.map((activity) =>
              activity.status === "running" ? { ...activity, status: "failed" } : activity,
            ),
          };
          sending = state.conversationId === conversationId ? false : state.sending;
          return { ...finalizeDraft(state, messages, requestConversations, requestId, draft), sending };
      }
      return {
        ...state,
        sending,
        messages,
        requestConversations,
        draftOrder,
        drafts: { ...state.drafts, [requestId]: draft },
      };
    }
    case "RESET":
      return initialChatState;
  }
}

export function visibleMessages(state: ChatState): ChatMessageView[] {
  const drafts = state.draftOrder
    .filter(
      (requestId) => state.requestConversations[requestId] === state.conversationId,
    )
    .filter(
      (requestId) =>
        !state.messages.some(
          (message) => message.role === "assistant" && message.requestId === requestId,
        ),
    )
    .map((requestId) => state.drafts[requestId])
    .filter((draft): draft is ChatMessageView => draft !== undefined);
  return [...state.messages, ...drafts];
}
