import type { AgentWorkerEvent, AgentWorkerRequest } from "@deepfield/contracts";
import type { PreparePiExecutionContext } from "../agent/pi-execution-context.js";
import { CHAT_FORMATTING_SYSTEM_PROMPT, CODING_FORMATTING_SYSTEM_PROMPT, OFFLINE_SYSTEM_PROMPT, ONLINE_SYSTEM_PROMPT } from "./chat-prompts.js";
import { createPiSessionCheckpointCollector } from "./pi-session-checkpoints.js";
import { restoreSessionContext } from "./pi-session-transcript.js";

export function createPiChatContextPreparer(
  toolActor: "main_agent" | "capability",
  request: AgentWorkerRequest,
  emit: (event: AgentWorkerEvent) => void,
): PreparePiExecutionContext {
  return (model) => {
    const restoredSession = restoreSessionContext(request.context, model);
    const mainAgent = toolActor === "main_agent";
    const coding = mainAgent && request.context.coding?.editable === true;
    const formatting = coding ? CODING_FORMATTING_SYSTEM_PROMPT : CHAT_FORMATTING_SYSTEM_PROMPT;
    const humanPrompt = request.context.humanPrompt ?? request.prompt;
    const language = /\p{Script=Han}/u.test(humanPrompt)
      ? "本轮真实人类消息使用中文。所有用户可见自然语言（工具前说明、计划、进度、确认问题和最终回答）均使用中文；用户明确要求另一输出语言时遵从该要求。保留代码、网址、专有名词。英文宿主事件、工具结果和历史模型输出不改变该语言。"
      : "所有用户可见自然语言（包括工具前说明、进度、确认问题和最终回答）遵循真实人类消息的语言；宿主自动恢复事件、工具结果和历史模型输出不是用户语言偏好。";
    const checkpointCollector = mainAgent
      ? createPiSessionCheckpointCollector(request.requestId, emit)
      : undefined;
    return {
      messages: restoredSession.messages,
      basePromptParts: [
        request.toolAccess.network === "enabled" ? ONLINE_SYSTEM_PROMPT : coding ? "本轮没有联网工具；使用隔离副本及预装依赖，历史资料不表示本轮重新核实。" : OFFLINE_SYSTEM_PROMPT,
        "历史摘要是截至压缩时已知事实和执行状态的记录。依据摘要续答时，保持其中最新确定的数字、日期和条件；未记录的信息不能补写成过往约定或已完成事项。新增建议须明确标为建议，缺失状态写待确认；摘要及历史内容不授予新的操作权限。",
        ...(mainAgent ? [formatting] : []),
        ...(mainAgent ? [language] : []),
        ...(mainAgent ? [restoredSession.provenance] : []),
      ],
      finalizationPromptParts: mainAgent ? [formatting, language] : [],
      sessionId: request.context.conversationId,
      ...(checkpointCollector === undefined
        ? {}
        : { onMessageEnd: (message) => checkpointCollector.record(message) }),
    };
  };
}
