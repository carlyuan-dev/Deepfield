/** Bounded project transport. Keep the native helper and guest constants in sync. */
export const WORKSPACE_POLICY_VERSION = 2;
export const EXECUTION_MAX_FILES = 20_000;
export const EXECUTION_MAX_BYTES = 256 * 1024 * 1024;
export const EXECUTION_MAX_FILE = 64 * 1024 * 1024;
export const EXECUTION_MAX_ENTRIES = 30_000;
export const WORKSPACE_SCAN_MAX_ENTRIES = 100_000;
// Includes Base64 data and JSON-escaped paths (up to 4096 characters per file).
export const EXECUTION_MAX_INITIAL_FRAME = 32 * 1024 * 1024;
export const EXECUTION_MAX_EXPORT_FRAME = 32 * 1024 * 1024;
