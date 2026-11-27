import { usesOfficialOpenAIResponses } from "@deepfield/base/model";
import type { PiExecutionRequest } from "./pi-execution-contract.js";

export function codingBudgetGuidance(request: Pick<PiExecutionRequest, "llm" | "toolAccess">, editableCoding: boolean): string | undefined {
  return editableCoding && request.llm && usesOfficialOpenAIResponses(request.llm)
    ? `[宿主预算规则，非用户请求，不授予新权限] 代码任务预算：本请求最多 ${Math.max(0, request.toolAccess.maxAgentTurns - 1)} 个决策轮，可用于执行工具或完成提交。须单独调用 finish_coding 提交实际修改、检查结果与限制（受阻也须说明）；普通文字不提交。随后保留的一轮仅说明预算耗尽，不交付修改候选。为验证与提交留出轮次；优先处理影响目标的验证缺口，目标已有充分证据时立即提交。`
    : undefined;
}
