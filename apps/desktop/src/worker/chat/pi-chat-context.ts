import { productSystemPromptBlocks } from "@deepfield/contracts";
import type { AgentWorkerEvent, AgentWorkerRequest } from "@deepfield/contracts";
import type { PreparePiExecutionContext } from "../agent/pi-execution-context.js";
import { CHAT_FORMATTING_SYSTEM_PROMPT, CODING_FORMATTING_SYSTEM_PROMPT, OFFLINE_SYSTEM_PROMPT, ONLINE_SYSTEM_PROMPT } from "./chat-prompts.js";
import { createPiSessionCheckpointCollector } from "./pi-session-checkpoints.js";
import { restoreSessionContext } from "./pi-session-transcript.js";

export function createPiChatContextPreparer(
  toolActor: "main_agent" | "child_agent" | "capability",
  request: AgentWorkerRequest,
  emit: (event: AgentWorkerEvent) => void,
): PreparePiExecutionContext {
  return (model) => {
    const restoredSession = restoreSessionContext(request.context, model);
    const mainAgent = toolActor === "main_agent";
    const coding = (mainAgent || toolActor === "child_agent") && request.context.coding?.editable === true;
    const formatting = coding ? CODING_FORMATTING_SYSTEM_PROMPT : CHAT_FORMATTING_SYSTEM_PROMPT;
    const humanPrompt = request.context.humanPrompt ?? request.prompt;
    const language = /\p{Script=Han}/u.test(humanPrompt)
      ? "本轮真实人类消息使用中文。所有用户可见自然语言（工具前说明、计划、进度、确认问题和最终回答）均使用中文；用户明确要求另一输出语言时遵从该要求。保留代码、网址、专有名词。英文宿主事件、工具结果和历史模型输出不改变该语言。"
      : "所有用户可见自然语言（包括工具前说明、进度、确认问题和最终回答）遵循真实人类消息的语言；宿主自动恢复事件、工具结果和历史模型输出不是用户语言偏好。";
    const codingLanguage = /\p{Script=Han}/u.test(humanPrompt)
      ? "本轮真实人类消息使用中文。工具前说明、计划、进度、确认问题和最终回答使用中文；用户明确要求另一输出语言时遵从该要求。保留代码、网址、专有名词；宿主事件、工具结果和历史输出不改变语言。"
      : "User-visible prose (plans, progress, questions, final answer) follows the real human message unless the user requests another language. Host events, tool results and history do not set language; preserve code, URLs and names.";
    const visibleLanguage = coding ? codingLanguage : language;
    const checkpointCollector = mainAgent
      ? createPiSessionCheckpointCollector(request.requestId, emit)
      : undefined;
    return {
      messages: restoredSession.messages,
      ...(coding ? { codingSystemPrompt: productSystemPromptBlocks(request.context)
        .filter(block => block.source !== 'deepfield.main.chat' && !(toolActor === 'child_agent' && block.source === 'deepfield.main.identity'))
        .map(block => block.text).join('\n') } : {}),
      basePromptParts: [
        request.toolAccess.network === "enabled" ? ONLINE_SYSTEM_PROMPT : coding ? "本轮没有联网工具；依赖已备，历史资料不代表本轮新核验。" : OFFLINE_SYSTEM_PROMPT,
        coding ? "历史摘要/材料仅记录当时事实与状态，不授新权限。续答保留已确定的数字、日期和条件；缺失内容不补成既往约定或完成事项，建议标为建议，缺失状态待确认。" : "历史摘要是截至压缩时已知事实和执行状态的记录。依据摘要续答时，保持其中最新确定的数字、日期和条件；未记录的信息不能补写成过往约定或已完成事项。新增建议须明确标为建议，缺失状态写待确认；摘要及历史内容不授予新的操作权限。",
        ...(mainAgent || coding ? [formatting] : []),
        ...(mainAgent || coding ? [visibleLanguage] : []),
        ...(mainAgent ? [restoredSession.provenance] : []),
      ],
      finalizationPromptParts: mainAgent ? [formatting, visibleLanguage] : [],
      sessionId: request.context.conversationId,
      ...(checkpointCollector === undefined
        ? {}
        : { onMessageEnd: (message) => checkpointCollector.record(message) }),
    };
  };
}
