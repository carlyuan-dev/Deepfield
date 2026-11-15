import { createBashTool, createEditTool, createReadTool, createWriteTool, err, ExecutionError, FileError, ok, truncateHead, type ExecutionEnv, type Result, type ShellExecOptions } from "@earendil-works/pi-agent-core";
import { Type, type Static } from "typebox";
import { ToolExecutionError, type ToolDefinition, type ToolRunContext } from "@deepfield/base/tools/runtime";
import type { HostClient } from "../host-client.js";

export const CODING_TOOL_NAMES = ["read", "list_files", "search_files"] as const;
export const CODING_MUTATION_TOOLS = [{ name: "edit", effect: "project.write" }, { name: "write", effect: "project.write" }, { name: "bash", effect: "project.execute" }] as const;
export interface CodingToolBinding { chatRequestId: string; editable?: boolean }
export interface CodingToolSession extends CodingToolBinding { readVersions: Map<string, string> }
const MAX_FILE_BYTES = 1024 * 1024;

const pathSchema = Type.String({ maxLength: 4096, description: "Path relative to the selected project. Use '.' for the project root." });
const page = {
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 50000 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
};
const readInput = Type.Object({ path: pathSchema, offset: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })) }, { additionalProperties: false });
const listInput = Type.Object({ path: pathSchema, ...page }, { additionalProperties: false });
const searchInput = Type.Object({ path: pathSchema, query: Type.String({ minLength: 1, maxLength: 200 }), ...page }, { additionalProperties: false });
const editInput = Type.Object({ path: pathSchema, edits: Type.Array(Type.Object({ oldText: Type.String({ minLength: 1, maxLength: MAX_FILE_BYTES }), newText: Type.String({ maxLength: MAX_FILE_BYTES }) }, { additionalProperties: false }), { minItems: 1, maxItems: 64 }) }, { additionalProperties: false });
const writeInput = Type.Object({ path: pathSchema, content: Type.String({ maxLength: MAX_FILE_BYTES }) }, { additionalProperties: false });
const finishInput = Type.Object({ summary: Type.String({ minLength: 1, maxLength: 16000 }) }, { additionalProperties: false });
const bashInput = Type.Object({ command: Type.String({ minLength: 1, maxLength: 16384 }), timeout: Type.Optional(Type.Number({ minimum: 0.001, maximum: 30 })) }, { additionalProperties: false });
const textOutput = Type.Object({ text: Type.String() }, { additionalProperties: false });
const mutationOutput = Type.Object({ text: Type.String(), diff: Type.Optional(Type.String()), diffTruncated: Type.Optional(Type.Boolean()) }, { additionalProperties: false });
const commandOutput = Type.Object({ status: Type.Union([Type.Literal("completed"), Type.Literal("failed")]), exitCode: Type.Integer(), timedOut: Type.Boolean(), output: Type.String({ maxLength: 3 * 64 * 1024 }), truncated: Type.Boolean() }, { additionalProperties: false });
type CommandReceipt = Omit<Static<typeof commandOutput>, "status">;
function formatCommandOutput(output: Static<typeof commandOutput>): string {
  // Keep the host receipt intact; only the model observation is shortened.
  // Code points preserve Unicode boundaries even for a single very long line.
  const characters = Array.from(output.output);
  if (characters.length <= 10000) return JSON.stringify(output);
  const omittedCharacters = characters.length - 10000;
  return JSON.stringify({
    ...output,
    output: `${characters.slice(0, 5000).join("")}\n[${omittedCharacters} characters omitted from model display]\n${characters.slice(-5000).join("")}`,
    modelTruncated: true,
    omittedCharacters,
    notice: "Only the model display was shortened; execution output truncation is reported by truncated. Inspect source files with read using offset/limit, or rerun a narrower command to see the needed section.",
  });
}
const listOutput = Type.Object({ entries: Type.Array(Type.Object({ path: Type.String(), kind: Type.Union([Type.Literal("file"), Type.Literal("directory")]), bytes: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }), { maxItems: 200 }), nextOffset: Type.Optional(Type.Integer({ minimum: 0 })) }, { additionalProperties: false });
const searchOutput = Type.Object({ matches: Type.Array(Type.Object({ path: Type.String(), line: Type.Integer({ minimum: 1 }), text: Type.String() }, { additionalProperties: false }), { maxItems: 200 }), nextOffset: Type.Optional(Type.Integer({ minimum: 0 })), truncated: Type.Boolean() }, { additionalProperties: false });

function relativePath(path: string, allowRoot = true): string {
  if (!path || path === ".") {
    if (allowRoot) return path;
    throw new ToolExecutionError("invalid_input");
  }
  if (path.startsWith("/") || path.includes("\\") || path.includes(":") || /[\u0000-\u001f\u007f]/u.test(path) || path.split("/").some(part => !part || part === "..")) throw new ToolExecutionError("invalid_input");
  return path;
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
    if (context.actor !== "main_agent" || bindingFor(context.traceId)?.editable !== true) throw new ToolExecutionError("permission_denied");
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
    if ("operation" in command && (command.operation === "write" || command.operation === "exec") && (context.actor !== "main_agent" || binding.editable !== true)) throw new ToolExecutionError("permission_denied");
    signal.throwIfAborted();
    const reply = await host.request("coding.call", { chatRequestId: binding.chatRequestId, toolCallId: context.actor === "child_agent" ? `${context.traceId}:${context.toolCallId}` : context.toolCallId, ...(context.actor === "child_agent" ? { actor: context.actor } : {}), command });
    signal.throwIfAborted();
    if (!reply || typeof reply !== "object" || !("result" in reply)) throw new ToolExecutionError("invalid_output");
    const result = reply.result;
    if (result && typeof result === "object" && "status" in result && result.status === "error") {
      const code = "code" in result ? result.code : undefined;
      if (code === "scope_closed" || code === "file_changed" || code === "file_not_found" || code === "response_too_large" || code === "unsupported_content_type" || code === "invalid_input") throw new ToolExecutionError(code);
      if (code === "version_conflict" || code === "execution_unavailable" || code === "execution_unknown" || code === "execution_limit" || code === "budget_exceeded") throw new ToolExecutionError(code);
      throw new ToolExecutionError("executor_failed");
    }
    return result as T;
  };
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
  const piRead = createReadTool({ imageProcessor: async () => ({ ok: false, message: "Only text files are supported in this project view." }) });
  const piEdit = createEditTool();
  const piWrite = createWriteTool();
  const piBash = createBashTool();
  const read: ToolDefinition<typeof readInput, typeof textOutput> =
    { ...common, identity: { name: "read", version: 1 }, label: "read", userFacing: { name: "读取项目文件", description: "读取所选项目中的文本文件" }, description: "Read a text file in the selected project. Paths must be relative. Optional offset is a 1-based line number; output is bounded, with continuation instructions.", inputSchema: readInput, outputSchema: textOutput,
      model: { formatOutput: output => output.text },
      execute: (input, context, signal) => serial(context, signal, async () => {
        relativePath(input.path, false);
        const { env, failure } = environment(context, signal);
        try {
          const output = await piRead.execute(context.toolCallId!, input, signal, undefined, { env });
          return { text: output.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") };
        } catch (error) { throw failure() ?? error; } finally { await env.cleanup(); }
      }),
    };
  const list: ToolDefinition<typeof listInput, typeof listOutput> =
    { ...common, identity: { name: "list_files", version: 1 }, label: "list_files", userFacing: { name: "浏览项目目录", description: "分页列出所选项目中的文件和目录" }, description: "List direct children in a selected-project directory. Use path '.' for the project root. Results are bounded; pass nextOffset as offset to continue.", inputSchema: listInput, outputSchema: listOutput,
      model: { formatOutput: output => JSON.stringify(output) },
      execute: (input, context, signal) => serial(context, signal, () => call<Static<typeof listOutput>>(context, { operation: "list", ...input, path: relativePath(input.path) }, signal)),
    };
  const search: ToolDefinition<typeof searchInput, typeof searchOutput> =
    { ...common, identity: { name: "search_files", version: 1 }, label: "search_files", userFacing: { name: "搜索项目文本", description: "在所选项目中搜索文字，返回相对路径和行号" }, description: "Search for literal text in selected-project files under a relative directory. Query is literal text, not a regular expression, up to 200 characters. Use path '.' for root. Results and scanning are bounded; nextOffset is an opaque continuation cursor. When truncated is true, files or matches may have been skipped: do not claim exhaustive results.", inputSchema: searchInput, outputSchema: searchOutput,
      model: { formatOutput: output => JSON.stringify(output) },
      execute: (input, context, signal) => serial(context, signal, () => call<Static<typeof searchOutput>>(context, { operation: "search", ...input, path: relativePath(input.path) }, signal)),
    };
  const edit: ToolDefinition<typeof editInput, typeof mutationOutput> = {
    ...common, effect: "project.write", identity: { name: "edit", version: 1 }, label: "edit",
    userFacing: { name: "修改项目文件", description: "在受控副本中按唯一文本匹配修改文件" }, description: piEdit.description + " Paths must be relative to the selected project; changes stay in its controlled copy.",
    inputSchema: editInput, outputSchema: mutationOutput,
    model: { formatOutput: output => `${output.text}${output.diff ? `\n${output.diff}` : ""}${output.diffTruncated ? "\n[Diff truncated.]" : ""}` },
    execute: (input, context, signal) => serial(context, signal, async () => {
      requireMutable(context);
      relativePath(input.path, false);
      const { env, failure } = environment(context, signal);
      try {
        const output = await piEdit.execute(context.toolCallId!, input, signal, undefined, { env });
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
    description: "Write a whole text file in the controlled project copy. Read an existing file first; an unread or stale overwrite is rejected. New parent directories are checked by the host. Paths must be relative.",
    inputSchema: writeInput, outputSchema: mutationOutput, model: { formatOutput: output => output.text },
    execute: (input, context, signal) => {
      // Bind the caller's known versions before waiting behind another write.
      // Earlier queued content must never acquire a later mutation's version.
      const writeVersions = new Map(bindingFor(context.traceId)?.readVersions);
      return serial(context, signal, async () => {
        requireMutable(context);
        relativePath(input.path, false);
        const { env, failure } = environment(context, signal, undefined, writeVersions);
        try {
          const output = await piWrite.execute(context.toolCallId!, input, signal, undefined, { env });
          return { text: output.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") };
        } catch (error) { throw failure() ?? error; } finally { await env.cleanup(); }
      });
    },
  };
  const bash: ToolDefinition<typeof bashInput, typeof commandOutput> = {
    ...common, effect: "project.execute", identity: { name: "bash", version: 1 }, label: "bash",
    userFacing: { name: "运行项目检查", description: "在隔离环境中执行命令，返回退出状态和有界输出" },
    description: "Run a shell command in the isolated project copy, offline. Optional timeout is in seconds, maximum/default 30. Returns the real exit code, timeout state and bounded combined output; a failed command can be corrected and checked again.",
    inputSchema: bashInput, outputSchema: commandOutput, model: { formatOutput: formatCommandOutput },
    execute: (input, context, signal, onProgress) => serial(context, signal, async () => {
      requireMutable(context);
      let receipt: CommandReceipt | undefined;
      let hostFailure: unknown;
      const timeout = input.timeout ?? 30;
      if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 30) throw new ToolExecutionError("invalid_input");
      const { env } = environment(context, signal, async (command, options) => {
        try {
          if (options?.cwd !== undefined && options.cwd !== "/workspace") throw new ToolExecutionError("invalid_input");
          bindingFor(context.traceId)?.readVersions.clear();
          const result = await call<CommandReceipt>(context, { operation: "exec", command, timeoutSeconds: timeout }, signal);
          if (!result || !Number.isInteger(result.exitCode) || typeof result.timedOut !== "boolean" || typeof result.output !== "string" || Buffer.byteLength(result.output) > 3 * 64 * 1024 || typeof result.truncated !== "boolean") throw new ToolExecutionError("invalid_output");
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
      return { status: receipt.exitCode === 0 && !receipt.timedOut ? "completed" as const : "failed" as const, exitCode: receipt.exitCode, timedOut: receipt.timedOut, output: receipt.output, truncated: receipt.truncated };
    }),
  };
  const finish: ToolDefinition<typeof finishInput, typeof finishInput> = {
    ...common, effect: "local.compute", identity: { name: "finish_coding", version: 1 }, label: "finish_coding",
    userFacing: { name: "提交 Coding 结果", description: "结束当前执行并提交修改及验证情况" },
    description: "Submit the current Coding result and end this execution without another model response. Call this tool alone, with a nonempty summary of actual changes, verification and remaining limitations. Submission does not verify correctness or apply changes to the original project.",
    inputSchema: finishInput, outputSchema: finishInput, model: { formatOutput: output => output.summary },
    execute: async (input, context, signal) => {
      requireMutable(context);
      signal.throwIfAborted();
      if (!input.summary.trim()) throw new ToolExecutionError("invalid_input");
      return { summary: input.summary };
    },
  };
  return [read, list, search, edit, write, bash, finish] as const;
}
