import { projectMemoryHistory } from "@deepfield/contracts";
import type { AgentContextSnapshot, ConversationId, MessageId, ProductSystemPromptBlock } from "@deepfield/contracts";
import type { Repositories } from "@deepfield/persistence";
import { pairedSessionMessages } from "./chat-session-context.js";

export class ContextBuilderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContextBuilderError";
  }
}

const mainAgentSystemPromptBlocks: ProductSystemPromptBlock[] = [
  { source: "deepfield.main.identity", text: "你是 Deepfield 的主 Agent。" },
  { source: "deepfield.main.chat", text: "你处于通用 Chat，本对话不绑定任何研究主题、研究范围或研究条目。" },
  { source: "deepfield.main.authority", text: "只使用实际提供的能力，不要声称使用了未提供的工具。" },
  { source: "deepfield.main.authority", text: "以本轮实际工具权限为准；历史工具结果可以引用，但不授予本轮调用权限。" },
  { source: "deepfield.main.authority", text: "宿主上下文数据中的最新交互状态覆盖同一操作的历史等待状态；取消、提交与完成按真实回执区分，不能自行推断。" },
  { source: "deepfield.main.chat", text: "普通操作回复简洁，具体参数与操作状态交给确认卡和业务表单，不重复罗列字段或输出后台标识；分析与解释按用户需要展开。" },
  { source: "deepfield.main.chat", text: "空队列只说明当前没有队列项，不能据此断言从未执行过任务；历史结论需按需查询已有任务和成果。" },
];
export const MAIN_AGENT_SYSTEM_PROMPT = mainAgentSystemPromptBlocks.map(block => block.text).join("\n");

export interface BuildContextOptions {
  excludeMessageId?: MessageId;
}

export class ContextBuilder {
  constructor(private readonly repositories: Repositories) {}

  build(conversationId: ConversationId, options: BuildContextOptions = {}): AgentContextSnapshot {
    const conversation = this.repositories.conversations.getById(conversationId);
    if (!conversation) {
      throw new ContextBuilderError("conversation not found");
    }

    // Compact owns input reduction. Never silently forget older goals at 40 messages.
    const recent = this.repositories.messages.listByConversation(conversation.id);
    const filtered =
      options.excludeMessageId === undefined
        ? recent
        : recent.filter((message) => message.id !== options.excludeMessageId);
    const sessions = this.repositories.chatSessions.list(conversation.id);
    const compactIndex = sessions.findLastIndex(turn => turn.compaction && turn.messages.length >= turn.compaction.sourceMessageCount);
    const compactTurn = compactIndex < 0 ? undefined : sessions[compactIndex];
    const compaction = compactTurn?.compaction;
    const sourceLastIndex = compactTurn ? filtered.findLastIndex(message => message.requestId === compactTurn.requestId) : -1;
    const latest = compaction && sourceLastIndex >= 0
      ? filtered.filter((message, index) => index > sourceLastIndex || message.requestId === compactTurn!.requestId)
      : filtered;
    const requestIds = new Set(latest.map(message => message.requestId));
    const historyTurns = sessions.slice(compaction && sourceLastIndex >= 0 ? compactIndex : 0)
      .filter(turn => requestIds.has(turn.requestId) && turn.messages.length > 0)
      .map(turn => {
        const raw = turn === compactTurn && compaction && sourceLastIndex >= 0 ? turn.messages.slice(compaction.sourceMessageCount) : turn.messages;
        return { requestId: turn.requestId, network: turn.network,
          messages: projectMemoryHistory(pairedSessionMessages(raw, turn.completed)) };
      });

    return {
      conversationId: conversation.id,
      systemPrompt: MAIN_AGENT_SYSTEM_PROMPT,
      productSystemPromptBlocks: mainAgentSystemPromptBlocks.map(block => ({ ...block })),
      ...(compaction && sourceLastIndex >= 0 ? { compaction } : {}),
      ...(() => { const human = [...recent].reverse().find(message => message.role === "user"); return human ? { humanPrompt: human.content } : {}; })(),
      messages: latest.map((message) => ({
        role: message.role,
        content: message.content,
        timestamp: Date.parse(message.createdAt),
        ...(message.requestId === undefined ? {} : { requestId: message.requestId }),
      })),
      ...(historyTurns.length === 0 ? {} : { historyTurns }),
    };
  }
}
