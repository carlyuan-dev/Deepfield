/** Bounded project transport. Keep the native helper and guest constants in sync. */
export const EXECUTION_MAX_FILES = 1000;
export const EXECUTION_MAX_BYTES = 8 * 1024 * 1024;
export const EXECUTION_MAX_FILE = 1024 * 1024;
export const EXECUTION_MAX_ENTRIES = 8192;
// Includes Base64 data and JSON-escaped paths (up to 4096 characters per file).
export const EXECUTION_MAX_INITIAL_FRAME = 32 * 1024 * 1024;
export const EXECUTION_MAX_EXPORT_FRAME = 32 * 1024 * 1024;
