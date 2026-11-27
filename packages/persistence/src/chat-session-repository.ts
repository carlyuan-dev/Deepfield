import { databaseView, type DatabaseInput } from "./database.js";
import { Value } from "typebox/value";
import { ChatCompactionSchema, type ChatCompaction } from "@deepfield/contracts";
import { ChatCollaborationStateSchema, type ChatCollaborationState } from "@deepfield/contracts";
import { AgentWorkerEventSchema, ChatFailureDiagnosticSchema, ChatTranscriptMessageSchema, type ChatFailureDiagnostic, type AgentWorkerEvent, type ChatToolExecution, type ChatTranscriptMessage, type ConversationId } from "@deepfield/contracts";

export interface ChatSessionRecord {
  collaboration?: ChatCollaborationState;
  compaction?: ChatCompaction;
  requestId: string;
  network: "enabled" | "disabled";
  completed: boolean;
  failed?: boolean;
  failureCode?: string;
  failureDiagnostic?: ChatFailureDiagnostic;
  outcomeText?: string;
  awaitingUser?: boolean;
  messages: ChatTranscriptMessage[];
  activities: ChatToolExecution[];
}

/** SQLite is the only durable source; the UI and Pi context are projections. */
export function createChatSessionRepository(connection: DatabaseInput) {
  const db = databaseView(connection);
  const read = (conversationId: ConversationId, requestId: string): ChatSessionRecord | undefined => {
    const row = db.prepare("SELECT data_json FROM chat_sessions WHERE conversation_id = ? AND request_id = ?").get(conversationId, requestId) as { data_json: string } | undefined;
    return row ? JSON.parse(row.data_json) as ChatSessionRecord : undefined;
  };
  const update = (conversationId: ConversationId, requestId: string, network: ChatSessionRecord["network"], change: (record: ChatSessionRecord) => void) => {
    const record = read(conversationId, requestId) ?? { requestId, network, completed: false, messages: [], activities: [] };
    change(record);
    db.prepare("INSERT INTO chat_sessions(conversation_id, request_id, data_json) VALUES (?, ?, ?) ON CONFLICT(conversation_id, request_id) DO UPDATE SET data_json = excluded.data_json").run(conversationId, requestId, JSON.stringify(record));
  };
  return {
    collaboration(conversationId: ConversationId, requestId: string, network: ChatSessionRecord["network"], state: ChatCollaborationState) {
      if (!Value.Check(ChatCollaborationStateSchema, state)) throw new Error("invalid collaboration checkpoint");
      const prior = read(conversationId, requestId)?.collaboration;
      if (prior && (prior.scopeId !== state.scopeId || state.revision < prior.revision)) throw new Error("stale collaboration checkpoint");
      if (prior && state.revision === prior.revision && JSON.stringify(prior) !== JSON.stringify(state)) throw new Error("conflicting collaboration checkpoint");
      update(conversationId, requestId, network, record => { record.collaboration = structuredClone(state); });
    },
    compact(conversationId: ConversationId, requestId: string, network: ChatSessionRecord["network"], compaction: ChatCompaction) {
      if (!Value.Check(ChatCompactionSchema, compaction)) throw new Error("invalid chat compaction");
      const record = read(conversationId, requestId);
      if (!record || record.messages.length < compaction.sourceMessageCount) throw new Error("compaction boundary not persisted");
      update(conversationId, requestId, network, current => { current.compaction = compaction; });
    },
    list(conversationId: ConversationId): ChatSessionRecord[] {
      return (db.prepare("SELECT data_json FROM chat_sessions WHERE conversation_id = ? ORDER BY rowid").all(conversationId) as { data_json: string }[]).map(row => JSON.parse(row.data_json) as ChatSessionRecord);
    },
    checkpoint(conversationId: ConversationId, requestId: string, network: ChatSessionRecord["network"], messages: ChatTranscriptMessage[]) {
      if (!messages.every(message => Value.Check(ChatTranscriptMessageSchema, message))) throw new Error("invalid chat transcript");
      update(conversationId, requestId, network, record => { record.messages = messages; });
    },
    activity(conversationId: ConversationId, requestId: string, network: ChatSessionRecord["network"], event: Extract<AgentWorkerEvent, { type: "tool_activity" }>) {
      if (!Value.Check(AgentWorkerEventSchema, event)) throw new Error("invalid chat activity");
      const { requestId: _requestId, type: _type, ...activity } = event;
      update(conversationId, requestId, network, record => {
        const index = record.activities.findIndex(item => item.callKey === activity.callKey);
        if (index < 0) record.activities.push(activity);
        else record.activities[index] = { ...record.activities[index], ...activity };
      });
    },
    complete(conversationId: ConversationId, requestId: string) {
      const record = read(conversationId, requestId);
      if (record) update(conversationId, requestId, record.network, current => { current.completed = true; });
    },
    awaitUser(conversationId: ConversationId, requestId: string) {
      const record = read(conversationId, requestId);
      if (record) update(conversationId, requestId, record.network, current => { current.awaitingUser = true; });
    },
    fail(conversationId: ConversationId, requestId: string, code = "chat_failed", diagnostic?: ChatFailureDiagnostic, outcomeText?: string) {
      const record = read(conversationId, requestId);
      update(conversationId, requestId, record?.network ?? "disabled", current => {
        current.failed = true;
        current.failureCode = ["network_failed", "provider_failed", "stream_failed", "timeout", "aborted", "cancelled", "worker_send_failed", "worker_stream_failed", "worker_stream_ended_without_terminal", "chat_persistence_failed", "configuration_unavailable", "resume_interrupted"].includes(code) ? code : "chat_failed";
        if (diagnostic && Value.Check(ChatFailureDiagnosticSchema, diagnostic)) current.failureDiagnostic = diagnostic;
        if (outcomeText !== undefined) current.outcomeText = outcomeText;
        current.activities = current.activities.map(activity => activity.status === "running" ? { ...activity, status: "failed" } : activity);
      });
    },
  };
}
