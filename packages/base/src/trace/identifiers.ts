// Providers may pair a call identifier with a server item identifier. Preserve
// that opaque reference for joins without broadening host-owned identifiers.
export const TRACE_TOOL_CALL_ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_.:@+~-]*(?:\\|[A-Za-z0-9][A-Za-z0-9_.:@+~-]*)?$";
const toolCallId = new RegExp(TRACE_TOOL_CALL_ID_PATTERN);
export function isTraceToolCallId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 200 && !/[\r\n]/.test(value) && toolCallId.test(value);
}
