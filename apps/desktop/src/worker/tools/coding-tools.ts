import { formatCommandObservation, formatListObservation } from './coding-output-projection.js';
import { Value } from 'typebox/value';
import { SearchProjectionStore } from './coding-search-projection.js';
import type { ExecutionReadPage } from '@deepfield/base/execution';
import { createBashTool, createEditTool, createWriteTool, err, ExecutionError, FileError, ok, truncateHead, type ExecutionEnv, type Result, type ShellExecOptions } from "@earendil-works/pi-agent-core";
import { Type, type Static } from "typebox";
import { ToolExecutionError, type ToolDefinition, type ToolFailureCode, type ToolRunContext } from "@deepfield/base/tools/runtime";
import type { HostClient } from "../host-client.js";
import { CommandOutputStore, type RecordedCommandOutput } from "./coding-command-output.js";

export const CODING_TOOL_NAMES = ["read", "list_files", "search_files"] as const;
export const CODING_MUTATION_TOOLS = [{ name: "edit", effect: "project.write" }, { name: "write", effect: "project.write" }, { name: "bash", effect: "project.execute" }] as const;
export interface CodingToolBinding { chatRequestId: string; editable?: boolean; childRunId?: string }
export interface CodingToolSession extends CodingToolBinding { readVersions: Map<string, string>; commandOutputs?: CommandOutputStore; searchProjection?: SearchProjectionStore }
const MAX_FILE_BYTES = 1024 * 1024;
// Preserve receipt IDs and trusted output-tool discovery independently of display.
const COMMAND_OUTPUT_RETENTION_THRESHOLD_CHARACTERS = 4000;

const pathSchema = Type.String({ maxLength: 4096, description: "Project-relative path or fixed /workspace/<relative> alias. Directory root: '.' or /workspace." });
const page = {
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 50000, description: "Zero-based starting item when no cursor is supplied; omitted starts at 0. Do not combine with cursor." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
};
const cursorSchema = Type.Optional(Type.String({ minLength: 1, maxLength: 32768 }));
const inputCursorSchema = Type.Optional(Type.String({ minLength: 1, maxLength: 32768, description: "Opaque continuation token from a previous tool result for this path/query. Omit on the first request; never invent a token such as '0'. When supplied, omit offset. For read, a search result's readCursor is also accepted." }));
const readInput = Type.Object({ path: pathSchema, cursor: inputCursorSchema, offset: Type.Optional(Type.Integer({ minimum: 1, maximum: 64 * 1024 * 1024 + 1, description: "One-based starting line when no cursor is supplied; omitted starts at line 1. Do not combine with cursor." })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })) }, { additionalProperties: false });
const listInput = Type.Object({ path: pathSchema, cursor: inputCursorSchema, ...page }, { additionalProperties: false });
const searchInput = Type.Object({ path: pathSchema, cursor: inputCursorSchema, query: Type.String({ minLength: 1, maxLength: 200 }), ...page }, { additionalProperties: false });
const editInput = Type.Object({ path: pathSchema, edits: Type.Array(Type.Object({ oldText: Type.String({ minLength: 1, maxLength: MAX_FILE_BYTES }), newText: Type.String({ maxLength: MAX_FILE_BYTES }) }, { additionalProperties: false }), { minItems: 1, maxItems: 64 }) }, { additionalProperties: false });
const writeInput = Type.Object({ path: pathSchema, content: Type.String({ maxLength: MAX_FILE_BYTES }) }, { additionalProperties: false });
const discoverInput = Type.Object({ group: Type.Union([Type.Literal("files"), Type.Literal("collaboration"), Type.Literal("all")]) }, { additionalProperties: false });
const finishInput = Type.Object({ summary: Type.String({ minLength: 1, maxLength: 16000 }) }, { additionalProperties: false });
const bashInput = Type.Object({ command: Type.String({ minLength: 1, maxLength: 16384 }), timeout: Type.Optional(Type.Number({ minimum: 0.001, description: "Requested seconds; the host caps execution at 30 seconds and reports the effective timeout when reduced." })), workspace: Type.Optional(Type.Union([Type.Literal('working'), Type.Literal('baseline')])) }, { additionalProperties: false });
const commandReadInput = Type.Object({
  outputId: Type.String({ format: "uuid" }),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based Unicode character offset in the recorded output." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000, description: "Maximum characters to return; defaults to 4000." })),
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Literal text to find at or after offset; returns a page starting at the first match." })),
}, { additionalProperties: false });
const textOutput = Type.Object({ text: Type.String() }, { additionalProperties: false });
const mutationOutput = Type.Object({ text: Type.String(), diff: Type.Optional(Type.String()), diffTruncated: Type.Optional(Type.Boolean()) }, { additionalProperties: false });
const workspacePathsSchema = Type.Object({
  workingDirectory: Type.String({ minLength: 1, maxLength: 4096 }),
  sameCopyPaths: Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { minItems: 1, maxItems: 4, uniqueItems: true }),
}, { additionalProperties: false });
function validWorkspacePaths(value: unknown): value is Static<typeof workspacePathsSchema> {
  return Value.Check(workspacePathsSchema, value) && value.sameCopyPaths.includes(value.workingDirectory) &&
    [value.workingDirectory, ...value.sameCopyPaths].every(path => path.startsWith('/') && !/[\\\x00-\x1f\x7f]/u.test(path) &&
      path.slice(1).split('/').every(part => !!part && part !== '.' && part !== '..'));
}
function environmentNotices(metadata: { environmentId?: string; workspacePaths?: Static<typeof workspacePathsSchema> }) {
  return {
    ...(metadata.workspacePaths && metadata.workspacePaths.sameCopyPaths.length > 1 ? { workspaceNotice: 'Same copy within this execution.' } : {}),
    ...(metadata.environmentId ? { environmentNotice: 'startup configuration only; files/dependencies may change.' } : {}),
  };
}
const commandOutput = Type.Object({ status: Type.Union([Type.Literal("completed"), Type.Literal("failed")]), exitCode: Type.Integer(), timedOut: Type.Boolean(), output: Type.String({ maxLength: 3 * 64 * 1024 }), truncated: Type.Boolean(), outputId: Type.Optional(Type.String({ format: "uuid" })), outputAvailable: Type.Optional(Type.Boolean()),
  effectiveTimeoutSeconds: Type.Optional(Type.Number({ minimum: 0.001, maximum: 30 })),
  workspace: Type.Optional(Type.Union([Type.Literal('working'), Type.Literal('baseline')])),
  workspacePaths: Type.Optional(workspacePathsSchema),
  baselineDigest: Type.Optional(Type.String()), environmentId: Type.Optional(Type.String()), commandDigest: Type.Optional(Type.String()), executionId: Type.Optional(Type.String()), executionGeneration: Type.Optional(Type.String()), stop: Type.Optional(Type.Literal('stopped')),
  elapsedMs: Type.Optional(Type.Number()), preparationMs: Type.Optional(Type.Number()), commandMs: Type.Optional(Type.Number()), cleanupMs: Type.Optional(Type.Number()),
}, { additionalProperties: false });
type CommandReceipt = Omit<RecordedCommandOutput, "status">;
const listEntry = Type.Union([
  Type.Object({ path: Type.String(), kind: Type.Union([Type.Literal("file"), Type.Literal("directory")]), bytes: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  Type.Object({ path: Type.String(), kind: Type.Literal("symlink"), bytes: Type.Literal(0), target: Type.String({ minLength: 1, maxLength: 4096 }) }, { additionalProperties: false }),
]);
const listOutput = Type.Object({ entries: Type.Array(listEntry, { maxItems: 200 }),
  version: Type.String(), complete: Type.Boolean(), nextCursor: cursorSchema, nextOffset: Type.Optional(Type.Integer({ minimum: 0 })) }, { additionalProperties: false });
const searchOutput = Type.Object({ matches: Type.Array(Type.Object({ path: Type.String(), line: Type.Integer({ minimum: 1 }), text: Type.String(),
  byteOffset: Type.Optional(Type.Integer({ minimum: 0 })), version: Type.Optional(Type.String()), readCursor: cursorSchema }, { additionalProperties: false }), { maxItems: 200 }),
  scannedBytes: Type.Integer({ minimum: 0, maximum: 4 * 1024 * 1024 }), hashedBytes: Type.Integer({ minimum: 0 }), scannedFiles: Type.Integer({ minimum: 0, maximum: 200 }), complete: Type.Boolean(),
  uncovered: Type.Array(Type.Object({ path: Type.String(), reason: Type.Union(['binary', 'size', 'budget', 'match_excerpt', 'legacy_backend'].map(value => Type.Literal(value))), count: Type.Optional(Type.Integer({ minimum: 1 })) }, { additionalProperties: false }), { maxItems: 200 }),
  nextCursor: cursorSchema, nextOffset: Type.Optional(Type.Integer({ minimum: 0 })) }, { additionalProperties: false });

/** Recovery instructions contain constants only: no rejected input or host error text. */
function readFailureFormatter(name: typeof CODING_TOOL_NAMES[number]) {
  return (code: ToolFailureCode): string | undefined => {
    if (code === "file_changed" || code === "version_conflict") return "The file or directory changed. Restart the same path/query without cursor and offset to obtain a fresh version and nextCursor; never reuse the stale cursor.";
    if (code === "content_unavailable") return "This read reference expired or belongs to another task. Refresh it with a new read or search; no read was performed.";
    if (code !== "invalid_input") return undefined;
    const example = name === "read" ? { path: "src/main.ts" } : name === "list_files" ? { path: "." } : { path: ".", query: "text to find" };
    return `Check path, cursor, offset and limit${name === "search_files" ? ", query" : ""}. path must be project-relative or use the exact /workspace/<relative> alias (no other absolute paths, '..', backslashes or control characters)${name === "read" ? " and name a file" : "; '.' selects the root"}. Omit cursor on the first request; continuation requires the exact nextCursor returned for the same path/query${name === "read" ? " (or a search result's readCursor)" : ""}. Do not invent a cursor or use null. Do not combine cursor with offset. A rejected cursor must be refreshed by restarting without cursor and offset. offset must be an integer >= ${name === "read" ? "1 and <= 67108865" : "0 and <= 50000"}; limit must be an integer from 1 to ${name === "read" ? "2000" : "200"}${name === "search_files" ? "; query must be literal text of 1-200 characters" : ""}. Use only the declared fields. First request example: ${JSON.stringify(example)}.`;
  };
}

function checkPagination(input: { cursor?: string; offset?: number }): void {
  if (input.cursor !== undefined && input.offset !== undefined) throw new ToolExecutionError("invalid_input");
}

function relativePath(path: string, allowRoot = true): string {
  if (!path || path === ".") {
    if (allowRoot) return path;
    throw new ToolExecutionError("invalid_input");
  }
  if (path.startsWith("/") || path.includes("\\") || path.includes(":") || /[\u0000-\u001f\u007f]/u.test(path) || path.split("/").some(part => !part || part === "..")) throw new ToolExecutionError("invalid_input");
  return path;
}

function codingPath(path: string, allowRoot = true): string {
  const relative = path === '/workspace' ? '.' : path.startsWith('/workspace/') ? path.slice('/workspace/'.length) : path;
  if (path === '/workspace/') throw new ToolExecutionError('invalid_input');
  return relativePath(relative, allowRoot);
}

/** The only filesystem is the host project port; Pi diagnostic logs stay in
 * bounded memory. No Node environment or host shell is ever constructed. */
function restrictedEnvironment(ports: {
  read(path: string, signal?: AbortSignal): Promise<string>;
  write?(path: string, text: string, signal?: AbortSignal): Promise<void>;
  exec?(command: string, options?: ShellExecOptions): ReturnType<ExecutionEnv["exec"]>;
}): ExecutionEnv {
  const unsupported = async (): Promise<Result<never, FileError>> => err(new FileError("not_supported", "operation unavailable"));
  const cached = new Map<string, string>();
  const logs = new Map<string, string>();
  const result = async <T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<Result<T, FileError>> => {
    try { signal?.throwIfAborted(); const value = await operation(); signal?.throwIfAborted(); return ok(value); }
    catch (error) { return err(new FileError(signal?.aborted ? "aborted" : "permission_denied", "project file read failed", undefined, error instanceof Error ? error : undefined)); }
  };
  const addressed = (path: string) => {
    const relative = path.startsWith("/workspace/") ? path.slice("/workspace/".length) : path;
    return `/workspace/${relativePath(relative, false)}`;
  };
  const text = async (path: string, signal?: AbortSignal) => {
    const absolute = addressed(path);
    if (!cached.has(absolute)) cached.set(absolute, await ports.read(absolute.slice("/workspace/".length), signal));
    return cached.get(absolute)!;
  };
  return {
    cwd: "/workspace",
    absolutePath: (path, signal) => result(async () => addressed(path), signal),
    joinPath: (parts, signal) => result(async () => addressed(parts.join("/")), signal),
    readTextFile: (path, signal) => result(() => text(path, signal), signal),
    readTextLines: (path, options) => result(async () => (await text(path, options?.abortSignal)).split("\n").slice(0, options?.maxLines), options?.abortSignal),
    readBinaryFile: (path, signal) => result(async () => new TextEncoder().encode(await text(path, signal)), signal),
    exists: (path, signal) => result(async () => { await text(path, signal); return true; }, signal),
    writeFile: (path, content, signal) => result(async () => {
      if (!ports.write || typeof content !== "string") throw new FileError("not_supported", "write unavailable");
      const absolute = addressed(path);
      await ports.write(absolute.slice("/workspace/".length), content, signal);
      cached.set(absolute, content);
    }, signal),
    fileInfo: (path, signal) => result(async () => {
      const absolute = addressed(path);
      const content = await text(path, signal);
      return { name: absolute.slice(absolute.lastIndexOf("/") + 1), path: absolute, kind: "file" as const, size: Buffer.byteLength(content), mtimeMs: 0 };
    }, signal),
    // Pi capture may request a full-output log after 50 KiB. Its data is already
    // bounded by the host and is never persisted into the user's project.
    createTempFile: options => result(async () => {
      if (!ports.exec || logs.size >= 1) throw new FileError("not_supported", "temporary log unavailable");
      const path = "/tool-output/command.log"; logs.set(path, ""); return path;
    }, options?.abortSignal),
    appendFile: (path, content, signal) => result(async () => {
      if (!logs.has(path) || typeof content !== "string") throw new FileError("not_supported", "append unavailable");
      const next = logs.get(path)! + content;
      if (Buffer.byteLength(next) > 256 * 1024) throw new FileError("invalid", "diagnostic log limit");
      logs.set(path, next);
    }, signal),
    createDir: (path, options) => result(async () => {
      if (!ports.write) throw new FileError("not_supported", "directory creation unavailable");
      if (path !== "/workspace") addressed(path);
      // The atomic host write creates and checks its own parent directories.
    }, options?.abortSignal),
    renameFile: unsupported, listDir: unsupported, canonicalPath: unsupported,
    remove: unsupported, createTempDir: unsupported,
    exec: ports.exec ?? (async () => err(new ExecutionError("shell_unavailable", "shell unavailable"))),
    cleanup: async () => { cached.clear(); logs.clear(); },
  };
}

export function createCodingToolDefinitions(host: Pick<HostClient, "request">, bindingFor: (traceId: string) => CodingToolSession | undefined) {
  const queues = new Map<string, Promise<unknown>>();
  function requireMutable(context: ToolRunContext) {
    const binding = bindingFor(context.traceId);
    if (binding?.editable !== true || (context.actor === "child_agent" ? binding.childRunId !== context.traceId : context.actor !== "main_agent" || binding.childRunId !== undefined)) throw new ToolExecutionError("permission_denied");
  }
  async function serial<T>(context: ToolRunContext, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const pending = (queues.get(context.traceId) ?? Promise.resolve()).catch(() => {}).then(() => { signal.throwIfAborted(); return work(); });
    queues.set(context.traceId, pending);
    try { return await pending; }
    finally { if (queues.get(context.traceId) === pending) queues.delete(context.traceId); }
  }
  const call = async <T>(context: ToolRunContext, command: object, signal: AbortSignal): Promise<T> => {
    const binding = bindingFor(context.traceId);
    if ((context.actor !== "main_agent" && context.actor !== "child_agent") || !binding || !context.toolCallId) throw new ToolExecutionError("permission_denied");
    if ("operation" in command && (command.operation === "write" || command.operation === "exec")) requireMutable(context);
    signal.throwIfAborted();
    const reply = await host.request("coding.call", { chatRequestId: binding.chatRequestId, toolCallId: context.actor === "child_agent" ? `${context.traceId}:${context.toolCallId}` : context.toolCallId, ...(context.actor === "child_agent" ? { actor: context.actor, ...(binding.childRunId ? { childRunId: binding.childRunId } : {}) } : {}), command });
    signal.throwIfAborted();
    if (!reply || typeof reply !== "object" || !("result" in reply)) throw new ToolExecutionError("invalid_output");
    const result = reply.result;
    if (result && typeof result === "object" && "status" in result && result.status === "error") {
      const code = "code" in result ? result.code : undefined;
      if (code === "scope_closed" || code === "file_changed" || code === "file_not_found" || code === "response_too_large" || code === "unsupported_content_type" || code === "invalid_input") throw new ToolExecutionError(code);
      if (code === "version_conflict" || code === "execution_unavailable" || code === 'execution_busy' || code === "execution_unknown" || code === "execution_limit" || code === "budget_exceeded") throw new ToolExecutionError(code);
      throw new ToolExecutionError("executor_failed");
    }
    return result as T;
  };
  function rememberObservation(session: CodingToolSession, context: ToolRunContext, work: (projection: SearchProjectionStore) => void) {
    if (!context.executionId || bindingFor(context.traceId) !== session) return;
    try { work(session.searchProjection ??= new SearchProjectionStore()); }
    catch { /* Optional model projection must preserve the full successful receipt. */ }
  }
  const formatRemembered = (output: { text: string }, context?: Readonly<Pick<ToolRunContext, "executionId" | "traceId">>) => context?.executionId
    ? bindingFor(context.traceId)?.searchProjection?.display(context.executionId) ?? output.text : output.text;
  const common = { effect: "project.read" as const, timeoutMs: 50_000, retry: { maxRetries: 0 as const, backoffMs: 0 }, concurrency: 4, meter: { category: "none" as const, countsBytes: true, countsTime: true } };
  function environment(context: ToolRunContext, signal: AbortSignal, exec?: ExecutionEnv["exec"], writeVersions?: ReadonlyMap<string, string>) {
    let failure: unknown;
    const versions = new Map<string, string>();
    const env = restrictedEnvironment({
      read: async path => {
        try {
          const output = await call<{ text: string; version: string }>(context, { operation: "read", path }, signal);
          if (!output || typeof output.text !== "string" || Buffer.byteLength(output.text) > MAX_FILE_BYTES || typeof output.version !== "string" || !output.version || output.version.length > 128) throw new ToolExecutionError("invalid_output");
          versions.set(path, output.version); bindingFor(context.traceId)?.readVersions.set(path, output.version);
          return output.text;
        } catch (error) { failure = error; throw error; }
      },
      ...(bindingFor(context.traceId)?.editable === true ? { write: async (path: string, text: string) => {
        try {
          if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new ToolExecutionError("response_too_large");
          const expectedVersion = writeVersions
            ? writeVersions.get(path) ?? null
            : versions.get(path) ?? bindingFor(context.traceId)?.readVersions.get(path) ?? null;
          const output = await call<{ version: string }>(context, { operation: "write", path, text, expectedVersion }, signal);
          if (!output || typeof output.version !== "string" || !output.version || output.version.length > 128) throw new ToolExecutionError("invalid_output");
          versions.set(path, output.version); bindingFor(context.traceId)?.readVersions.set(path, output.version);
        } catch (error) { failure = error; throw error; }
      } } : {}),
      ...(exec ? { exec } : {}),
    });
    return { env, failure: () => failure };
  }
  const piEdit = createEditTool();
  const piWrite = createWriteTool();
  const piBash = createBashTool();
  const read: ToolDefinition<typeof readInput, typeof textOutput> =
    { ...common, identity: { name: "read", version: 1 }, label: "read", userFacing: { name: "读取项目文件", description: "分页读取文本；二进制返回摘要元数据" },
      description: "Read up to 50 KiB / 2000 lines from the selected project. Paths are project-relative or use /workspace/<relative>. Offset is a 1-based initial line; pass nextCursor to continue with the same host-checked complete file version. The text header gives lines=[first,last], fragment and eof; fragments include bytes=[start,end,total]. Binary files return type, bytes and SHA-256 without text. A changed cursor version must be restarted.", inputSchema: readInput, outputSchema: textOutput,
      model: { formatOutput: formatRemembered, formatFailure: readFailureFormatter("read") },
      execute: (input, context, signal) => {
        const session = bindingFor(context.traceId);
        return serial(context, signal, async () => {
          if (!session || bindingFor(context.traceId) !== session) throw new ToolExecutionError("scope_closed");
          const path = codingPath(input.path, false);
          checkPagination(input);
          let cursor = input.cursor;
          if (cursor?.startsWith("sr:")) {
            if (!session?.searchProjection) throw new ToolExecutionError("content_unavailable");
            cursor = session.searchProjection.resolve(path, cursor);
          }
          const limit = input.limit ?? (session.editable ? 120 : undefined);
          const output = await call<ExecutionReadPage>(context, { operation: "read_page", ...input, path, ...(limit === undefined ? {} : { limit }), ...(cursor === undefined ? {} : { cursor }) }, signal);
          if (bindingFor(context.traceId) !== session) throw new ToolExecutionError("scope_closed");
          if (!output || output.path !== path || !/^[a-f0-9]{64}$/.test(output.version) || !Number.isSafeInteger(output.bytes) || output.bytes < 0 || output.bytes > 64 * 1024 * 1024) throw new ToolExecutionError("invalid_output");
          if (output.kind === 'binary') {
            rememberObservation(session, context, projection => projection.rememberRead(context.executionId!, output));
            return { text: JSON.stringify({ kind: output.kind, path: output.path, bytes: output.bytes, version: output.version }) };
          }
          if (output.kind !== 'text' || typeof output.text !== 'string' || Buffer.byteLength(output.text) > 50 * 1024 || output.text.includes('\0') ||
            Buffer.from(output.text).toString('utf8') !== output.text || !Number.isSafeInteger(output.startByte) || !Number.isSafeInteger(output.endByte) ||
            !Number.isSafeInteger(output.startLine) || !Number.isSafeInteger(output.endLine) || output.startLine < 1 || output.endLine < output.startLine || output.endLine - output.startLine + 1 > (limit ?? 2000) || typeof output.fragment !== 'boolean' || output.startByte < 0 || output.endByte > output.bytes || output.endByte - output.startByte !== Buffer.byteLength(output.text) || typeof output.eof !== 'boolean' ||
            (!output.eof && (typeof output.nextCursor !== 'string' || !output.nextCursor || output.nextCursor.length > 32768 || !output.text))) throw new ToolExecutionError("invalid_output");
          session.readVersions.set(path, output.version);
          rememberObservation(session, context, projection => projection.rememberRead(context.executionId!, output));
          const next = output.nextCursor ? `; nextCursor=${output.nextCursor}` : '';
          return { text: output.text + `\n\n[version=${output.version}; bytes=${output.startByte}-${output.endByte}/${output.bytes}; lines=${output.startLine}-${output.endLine}; fragment=${output.fragment}; eof=${output.eof}${next}]` };
        });
      },
    };
  const list: ToolDefinition<typeof listInput, typeof listOutput> =
    { ...common, identity: { name: "list_files", version: 1 }, label: "list_files", userFacing: { name: "浏览项目目录", description: "分页列出文件和目录" },
      description: "List up to 200 direct children as entries rows in columns order (path, kind, bytes, optional link target). Start with {\"path\":\".\"} for root (omit cursor and offset); pass nextCursor to continue the same directory inventory. Changes invalidate the cursor.", inputSchema: listInput, outputSchema: listOutput,
      model: { formatOutput: formatListObservation, formatFailure: readFailureFormatter("list_files") },
      execute: (input, context, signal) => {
        const session = bindingFor(context.traceId);
        return serial(context, signal, async () => {
          if (!session || bindingFor(context.traceId) !== session) throw new ToolExecutionError("scope_closed");
          checkPagination(input);
          const output = await call<Static<typeof listOutput>>(context, { operation: "list_page", ...input, path: codingPath(input.path) }, signal);
          if (bindingFor(context.traceId) !== session) throw new ToolExecutionError("scope_closed");
          return output;
        });
      },
    };
  const search: ToolDefinition<typeof searchInput, typeof searchOutput> =
    { ...common, identity: { name: "search_files", version: 1 }, label: "search_files", userFacing: { name: "搜索项目文本", description: "有界检索并明确未覆盖范围" },
      description: "Search literal text (not regex). Each call matches at most 4 MiB / 200 files / 200 results; complete-file SHA verification I/O is reported separately as hashedBytes. Pass nextCursor to continue inside a file or across files. Model results group consecutive hits by file path. Each files entry has hits rows in columns order: line, byteOffset, readCursor, text; null means unavailable. Pass readCursor unchanged to read with that file path; short references are task-local and can expire. Host-checked cursors read around the hit, including long lines. complete=false or uncovered reasons forbid claiming exhaustive coverage; legacy backends explicitly report their missing coverage.", inputSchema: searchInput, outputSchema: searchOutput,
      model: { formatOutput: (output, context) => context?.executionId
        ? bindingFor(context.traceId)?.searchProjection?.format(output, context.executionId) ?? JSON.stringify(output)
        : JSON.stringify(output), formatFailure: readFailureFormatter("search_files") },
      execute: (input, context, signal) => {
        const session = bindingFor(context.traceId);
        return serial(context, signal, async () => {
          if (!session || bindingFor(context.traceId) !== session) throw new ToolExecutionError("scope_closed");
          checkPagination(input);
          const limit = input.limit ?? (session.editable ? 20 : undefined);
          const output = await call<Static<typeof searchOutput>>(context, { operation: "search_page", ...input, path: codingPath(input.path), ...(limit === undefined ? {} : { limit }) }, signal);
          if (bindingFor(context.traceId) !== session) throw new ToolExecutionError("scope_closed");
          if (!Value.Check(searchOutput, output)) throw new ToolExecutionError("invalid_output");
          if (session && bindingFor(context.traceId) === session && context.executionId) {
            try {
              const projection = session.searchProjection ??= new SearchProjectionStore();
              projection.remember(context.executionId, output);
            } catch {
              // Display storage failure preserves the complete successful receipt.
              session.searchProjection?.close(); delete session.searchProjection;
            }
          }
          return output;
        });
      },
    };
  const edit: ToolDefinition<typeof editInput, typeof mutationOutput> = {
    ...common, effect: "project.write", identity: { name: "edit", version: 1 }, label: "edit",
    userFacing: { name: "修改项目文件", description: "在受控副本中按唯一文本匹配修改文件" }, description: piEdit.description + " Paths must be project-relative or use /workspace/<relative>; changes stay in its controlled copy.",
    inputSchema: editInput, outputSchema: mutationOutput,
    model: { formatOutput: output => `${output.text}${output.diff ? `\n${output.diff}` : ""}${output.diffTruncated ? "\n[Diff truncated.]" : ""}` },
    execute: (input, context, signal) => serial(context, signal, async () => {
      requireMutable(context);
      const path = codingPath(input.path, false);
      const { env, failure } = environment(context, signal);
      try {
        const output = await piEdit.execute(context.toolCallId!, { ...input, path }, signal, undefined, { env });
        const diff = output.details?.diff === undefined ? undefined : truncateHead(output.details.diff, { maxBytes: 32 * 1024, maxLines: 1000 });
        return { text: output.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n"), ...(diff ? { diff: diff.content, diffTruncated: diff.truncated } : {}) };
      } catch (error) {
        if (failure()) throw failure();
        const message = error instanceof Error ? error.message : "";
        if (/^Could not find (?:the exact text|edits\[\d+\])/u.test(message)) throw new ToolExecutionError("edit_not_found");
        if (/^Found \d+ occurrences of /u.test(message)) throw new ToolExecutionError("edit_ambiguous");
        if (/^edits\[\d+\] and edits\[\d+\] overlap /u.test(message)) throw new ToolExecutionError("edit_overlap");
        if (/^(?:No changes made to |oldText must not be empty |edits\[\d+\]\.oldText must not be empty )/u.test(message)) throw new ToolExecutionError("invalid_input");
        throw error;
      } finally { await env.cleanup(); }
    }),
  };
  const write: ToolDefinition<typeof writeInput, typeof mutationOutput> = {
    ...common, effect: "project.write", identity: { name: "write", version: 1 }, label: "write",
    userFacing: { name: "编写项目文件", description: "在受控副本中新建文件，或覆盖已读取的文件" },
    description: "Write a whole text file in the controlled project copy. Inputs are path and content. Use the read tool on an existing file first; the host records its version automatically, so do not send a version parameter. Viewing it through bash does not record a version. An unread or stale overwrite is rejected. New parent directories are checked by the host. Paths must be project-relative or use /workspace/<relative>.",
    inputSchema: writeInput, outputSchema: mutationOutput, model: { formatOutput: output => output.text },
    execute: (input, context, signal) => {
      // Bind the caller's known versions before waiting behind another write.
      // Earlier queued content must never acquire a later mutation's version.
      const writeVersions = new Map(bindingFor(context.traceId)?.readVersions);
      return serial(context, signal, async () => {
        requireMutable(context);
        const path = codingPath(input.path, false);
        const { env, failure } = environment(context, signal, undefined, writeVersions);
        try {
          const output = await piWrite.execute(context.toolCallId!, { ...input, path }, signal, undefined, { env });
          return { text: output.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") };
        } catch (error) { throw failure() ?? error; } finally { await env.cleanup(); }
      });
    },
  };
  const bash: ToolDefinition<typeof bashInput, typeof commandOutput> = {
    ...common, timeoutMs: 20 * 60_000, effect: "project.execute", identity: { name: "bash", version: 1 }, label: "bash",
    userFacing: { name: "运行项目检查", description: "在当前副本或起点快照的隔离副本检查，返回实际状态和有界输出" },
    description: "Run a shell command offline in the isolated project copy. workspace defaults to working; baseline uses a fresh disposable copy of the scope's fixed starting snapshot and startup environment. Baseline results grant no working-file read versions. Optional timeout requests seconds; the host reduces values above its 30-second hard limit and reports effectiveTimeoutSeconds (default 30); preparation and cleanup share the root deadline. The current shell enables pipefail: a failed pipeline component makes the pipeline nonzero (including SIGPIPE from an early-closing head). Explicit recovery and subsequent commands retain normal shell semantics. Run validation commands directly to retain their exit status and failure details; inspect a failed check's diagnostics before changing code or rerunning it. Returns the real exit code, timeout state and bounded combined output; a failed command can be corrected and checked again.",
    inputSchema: bashInput, outputSchema: commandOutput, model: { formatOutput: (output, context) => context?.executionId
      ? bindingFor(context.traceId)?.searchProjection?.display(context.executionId) ?? formatCommandObservation(output) : formatCommandObservation(output),
      formatFailure: code => code === 'execution_busy' ? 'No auxiliary runtime slot is available. This check did not start. Let existing work finish; do not automatically retry or cancel sibling tasks.' : undefined },
    execute: (input, context, signal, onProgress) => {
      // Bind before queueing as well as before awaiting the host: neither a
      // queued command nor its late output may inherit a replacement session.
      const session = bindingFor(context.traceId);
      return serial(context, signal, async () => {
        if (!session || bindingFor(context.traceId) !== session) throw new ToolExecutionError("scope_closed");
        requireMutable(context);
        const outputs = session.commandOutputs ??= new CommandOutputStore();
        let receipt: CommandReceipt | undefined;
        let hostFailure: unknown;
        const requestedTimeout = input.timeout ?? 30;
        if (!Number.isFinite(requestedTimeout) || requestedTimeout < 0.001) throw new ToolExecutionError("invalid_input");
        const timeout = Math.min(requestedTimeout, 30);
        const { env } = environment(context, signal, async (command, options) => {
          try {
            if (options?.cwd !== undefined && options.cwd !== "/workspace") throw new ToolExecutionError("invalid_input");
            const result = await call<CommandReceipt>(context, { operation: "exec", command, timeoutSeconds: timeout, ...(input.workspace ? { workspace: input.workspace } : {}) }, signal);
            if (!result || !Number.isInteger(result.exitCode) || typeof result.timedOut !== "boolean" || typeof result.output !== "string" || Buffer.byteLength(result.output) > 3 * 64 * 1024 || typeof result.truncated !== "boolean") throw new ToolExecutionError("invalid_output");
            if (result.workspacePaths !== undefined && !validWorkspacePaths(result.workspacePaths)) throw new ToolExecutionError('invalid_output');
            if (result.workspace !== undefined && result.workspace !== (input.workspace ?? 'working')) throw new ToolExecutionError('invalid_output');
            if (input.workspace === 'baseline' && (result.workspace !== 'baseline' || result.stop !== 'stopped' || !result.executionId || !result.executionGeneration ||
              ![result.baselineDigest, result.environmentId, result.commandDigest].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) ||
              ![result.elapsedMs, result.preparationMs, result.commandMs, result.cleanupMs].every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0))) throw new ToolExecutionError('invalid_output');
            receipt = result;
            options?.onStdout?.(result.output);
            return result.timedOut ? err(new ExecutionError("timeout", "isolated command timed out")) : ok({ stdout: result.output, stderr: "", exitCode: result.exitCode });
          } catch (error) { hostFailure = error; return err(new ExecutionError(signal.aborted ? "aborted" : "unknown", "isolated command failed")); }
        });
        try {
          await piBash.execute(context.toolCallId!, { command: input.command, timeout }, signal, update => {
            const output = update.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
            onProgress?.({ kind: "coding.command", bytes: Buffer.byteLength(output) });
          }, { env });
        } catch (error) {
          if (hostFailure) throw hostFailure;
          if (!receipt || (receipt.exitCode === 0 && !receipt.timedOut)) throw error;
          // Pi throws on a real nonzero exit or timeout. Preserve the independently
          // captured host receipt as failed command feedback for the next turn.
        } finally { await env.cleanup(); }
        if (!receipt) throw new ToolExecutionError("invalid_output");
        const result: RecordedCommandOutput = { status: receipt.exitCode === 0 && !receipt.timedOut ? "completed" : "failed", exitCode: receipt.exitCode, timedOut: receipt.timedOut, output: receipt.output, truncated: receipt.truncated,
          ...(requestedTimeout > timeout ? { effectiveTimeoutSeconds: timeout } : {}),
          ...(receipt.workspacePaths ? { workspacePaths: structuredClone(receipt.workspacePaths) } : {}),
          workspace: input.workspace ?? 'working', ...(receipt.workspace === 'baseline' ? { baselineDigest: receipt.baselineDigest!, environmentId: receipt.environmentId!, commandDigest: receipt.commandDigest!, executionId: receipt.executionId!, executionGeneration: receipt.executionGeneration!, stop: receipt.stop!, elapsedMs: receipt.elapsedMs!, preparationMs: receipt.preparationMs!, commandMs: receipt.commandMs!, cleanupMs: receipt.cleanupMs! }
            : { ...(receipt.environmentId ? { environmentId: receipt.environmentId } : {}), ...(receipt.commandDigest ? { commandDigest: receipt.commandDigest } : {}), ...(receipt.executionId ? { executionId: receipt.executionId } : {}), ...(receipt.executionGeneration ? { executionGeneration: receipt.executionGeneration } : {}) }) };
        let recorded: Static<typeof commandOutput> = result;
        if (Array.from(result.output).length > COMMAND_OUTPUT_RETENTION_THRESHOLD_CHARACTERS) {
          try { recorded = bindingFor(context.traceId) === session ? { ...result, outputId: outputs.put(result) } : { ...result, outputAvailable: false }; }
          catch { recorded = { ...result, outputAvailable: false }; }
        }
        rememberObservation(session, context, projection => projection.rememberCommand(context.executionId!, recorded));
        return recorded;
      });
    },
  };
  const readCommandOutput: ToolDefinition<typeof commandReadInput, typeof textOutput> = {
    ...common, identity: { name: "read_command_output", version: 1 }, label: "read_command_output",
    userFacing: { name: "读取命令输出", description: "按需查看当前任务已执行命令的输出" },
    description: "Read a recorded bash output by outputId without executing a command. Offsets count Unicode characters; optionally locate the first literal query at/after offset. Returns original exitCode/timedOut/truncated, page bounds and nextOffset. This is a past output snapshot, not current file contents. End/no match only covers retained output; truncated=true means execution omitted additional output. References are local to this task and can expire. An unavailable reference never warrants automatically rerunning a command.",
    inputSchema: commandReadInput, outputSchema: textOutput,
    model: { formatOutput: formatRemembered, formatFailure: code => code === "content_unavailable"
      ? "This recorded command output is unavailable or expired. No command was run; do not automatically repeat the original command."
      : code === "invalid_input" ? "Use an outputId from bash in this task. offset is a zero-based character position within the retained output; limit is 1-10000; query is optional literal text of 1-200 characters." : undefined },
    execute: async (input, context, signal) => {
      requireMutable(context);
      signal.throwIfAborted();
      const session = bindingFor(context.traceId);
      const outputs = session?.commandOutputs;
      if (!outputs) throw new ToolExecutionError("content_unavailable");
      try {
        const receipt = outputs.read(input.outputId, input.offset, input.limit, input.query);
        const { output, ...metadata } = receipt;
        rememberObservation(session!, context, projection => projection.rememberCommand(context.executionId!, receipt));
        return { text: `${JSON.stringify({ ...metadata, ...environmentNotices(metadata) })}\n${output}` };
      } catch (error) {
        throw new ToolExecutionError(error instanceof Error && error.message === "invalid_output_range" ? "invalid_input" : "content_unavailable");
      }
    },
  };
  const discover: ToolDefinition<typeof discoverInput, typeof discoverInput> = {
    ...common, effect: "local.compute", identity: { name: "discover_coding_tools", version: 1 }, label: "discover_coding_tools",
    userFacing: { name: "展开 Coding 工具", description: "按需查看当前任务可用的文件与协作工具" },
    description: "Expose additional authorized tools on the next model turn. files: read/edit/write (file content and changes), list_files (directory listing), search_files (literal search), read_command_output (retained output). collaboration: spawn_agent and list_agents; task-management tools follow the existing task lifecycle. all: all originally authorized tools, subject to lifecycle limits. Does not execute those tools or grant permissions. Call the exposed tools on a subsequent turn.",
    inputSchema: discoverInput, outputSchema: discoverInput,
    model: { formatOutput: output => `Requested ${output.group} tool schemas. Authorized tools in this group are available next turn; existing permission and lifecycle limits still apply.` },
    execute: async (input, context, signal) => {
      requireMutable(context);
      signal.throwIfAborted();
      return { group: input.group };
    },
  };
  const finish: ToolDefinition<typeof finishInput, typeof finishInput> = {
    ...common, effect: "local.compute", identity: { name: "finish_coding", version: 1 }, label: "finish_coding",
    userFacing: { name: "提交 Coding 结果", description: "结束当前执行并提交修改及验证情况" },
    description: "Required to end an editable Coding task; a plain text response does not submit it. Call this tool alone, with a nonempty summary of actual changes, verification and remaining limitations, or the reason no changes were needed or work was blocked. Ends execution without another model response. Submission does not verify correctness or apply changes to the original project.",
    inputSchema: finishInput, outputSchema: finishInput, model: { formatOutput: output => output.summary },
    execute: async (input, context, signal) => {
      requireMutable(context);
      signal.throwIfAborted();
      if (!input.summary.trim()) throw new ToolExecutionError("invalid_input");
      return { summary: input.summary };
    },
  };
  return [read, list, search, edit, write, bash, finish, readCommandOutput, discover] as const;
}
