export type ToolFailureCode =
  | "version_conflict"
  | "execution_unavailable"
  | "execution_busy"
  | "execution_unknown"
  | "execution_limit"
  | "edit_not_found"
  | "edit_ambiguous"
  | "edit_overlap"

  | "file_not_found"
  | "file_changed"
  | "scope_closed"
  | "invalid_input"
  | "tool_not_found"
  | "tool_not_allowed"
  | "permission_denied"
  | "confirmation_required"
  | "budget_exceeded"
  | "timeout"
  | "cancelled"
  | "rate_limited"
  | "authentication_failed"
  | "network_unavailable"
  | "url_blocked"
  | "redirect_blocked"
  | "response_too_large"
  | "unsupported_content_type"
  | "parse_failed"
  | "access_restricted"
  | "content_unavailable"
  | "invalid_output"
  | "executor_failed"
  | "audit_failed";

/** Fixed safe messages: raw exception/provider text never crosses this boundary. */
export const TOOL_FAILURE_MESSAGES: Record<ToolFailureCode, string> = {
  version_conflict: "文件在读取后发生变化或尚未读取，请重新读取后修改。",
  execution_unavailable: "代码执行环境或本次任务授权尚未就绪，请先准备代码任务。",
  execution_busy: "辅助执行槽位正在使用，本次检查未启动；请等待已有任务结束，不要自动重试或取消其他任务。",
  execution_unknown: "操作结果尚未确认，已停止继续修改；请检查本次任务记录，勿重复执行。",
  execution_limit: "本次代码任务已达到文件、操作或时间限制，请缩小任务后再试。",
  edit_not_found: "未找到需要替换的原文，文件未修改；请重新读取后提供准确原文。",
  edit_ambiguous: "需要替换的原文出现多次，文件未修改；请提供更完整的上下文。",
  edit_overlap: "替换范围相互重叠，文件未修改；请分开修改。",

  file_not_found: "项目中未找到该文件或目录，请先浏览目录确认相对路径。",
  file_changed: "文件或目录身份已变化，请重新选择工作目录后再试。",
  scope_closed: "本次文件访问权限已结束，请在新的请求中重新确认工作目录。",
  invalid_input: "invalid tool input",
  tool_not_found: "tool not found",
  tool_not_allowed: "tool not allowed",
  permission_denied: "permission denied",
  confirmation_required: "confirmation required",
  budget_exceeded: "budget exceeded",
  timeout: "tool execution timed out",
  cancelled: "tool execution cancelled",
  rate_limited: "rate limited",
  authentication_failed: "authentication failed",
  network_unavailable: "network unavailable",
  url_blocked: "url blocked",
  redirect_blocked: "redirect blocked",
  response_too_large: "response too large",
  unsupported_content_type: "unsupported content type",
  parse_failed: "parse failed",
  access_restricted: "网页访问受限：检测到安全验证或登录阻挡，未取得可用正文。",
  content_unavailable: "内容不可用：未取得可读取的正文或内容引用已失效。",
  invalid_output: "invalid tool output",
  executor_failed: "executor failed",
  audit_failed: "audit failed",
};

/**
 * Whitelisted failure metadata: only the stable numeric fields the Runner
 * explicitly needs survive. Provider messages, secrets, headers, causes,
 * stacks and arbitrary nested values are never forwarded.
 */
export interface ToolFailureMetadata {
  httpStatus?: number;
}

export interface ToolFailure {
  code: ToolFailureCode;
  message: string;
  retryable: boolean;
  attempts: number;
  metadata?: Readonly<ToolFailureMetadata>;
}

export function sanitizeFailureMetadata(
  metadata: unknown,
): Readonly<ToolFailureMetadata> | undefined {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    return undefined;
  }
  const record = metadata as Record<string, unknown>;
  const status = record["httpStatus"];
  if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) {
    return Object.freeze({ httpStatus: status });
  }
  return undefined;
}

/**
 * Safe classified failure thrown by executors and the platform. The message is
 * always the fixed message for the stable code; raw causes and enumerable
 * exception properties are never carried. Metadata is defensively copied and
 * whitelisted at construction so later caller mutation cannot change it.
 */
export class ToolExecutionError extends Error {
  readonly code: ToolFailureCode;
  readonly metadata?: Readonly<ToolFailureMetadata>;

  constructor(code: ToolFailureCode, metadata?: unknown) {
    super(TOOL_FAILURE_MESSAGES[code]);
    this.name = "ToolExecutionError";
    this.code = code;
    const safe = sanitizeFailureMetadata(metadata);
    if (safe !== undefined) {
      this.metadata = safe;
    }
  }
}

export function makeToolFailure(
  code: ToolFailureCode,
  attempts: number,
  retryable: boolean,
  metadata?: unknown,
): ToolFailure {
  const failure: ToolFailure = {
    code,
    message: TOOL_FAILURE_MESSAGES[code],
    retryable,
    attempts,
  };
  const safe = sanitizeFailureMetadata(metadata);
  if (safe !== undefined) {
    failure.metadata = safe;
  }
  return Object.freeze(failure);
}
