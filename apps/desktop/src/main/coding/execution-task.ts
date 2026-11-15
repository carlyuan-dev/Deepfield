import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ExecutionTask } from '@deepfield/base/execution/runtime';
import { ExecutionRejectedError, type ExecutionMutation } from '@deepfield/base/execution';
import { executionNotStartedError, startInteractiveSession, type InteractiveSession, type InteractiveSessionOptions, type InteractiveTerminal } from '../execution/interactive-session.js';
import { createExecutionReceiptStore } from '../execution/receipt-store.js';
import type { WorkspaceSnapshot } from './workspace-snapshot.js';
import { EXECUTION_MAX_BYTES, EXECUTION_MAX_FILE, EXECUTION_MAX_FILES } from '../execution/limits.js';
import { explainPythonDependencyError, preparePythonDependencies, type PythonDependencies } from '../execution/python-dependencies.js';
import { explainNodeDependencyError, prepareNodeDependencies, type NodeDependencies } from '../execution/node-dependencies.js';

/** Import exact private snapshot bytes; binary sources are preserved for shell use. */
export async function executionImport(snapshot: WorkspaceSnapshot, signal: AbortSignal) {
  signal.throwIfAborted();
  if (snapshot.files.length > EXECUTION_MAX_FILES || snapshot.files.reduce((total, file) => total + file.bytes, 0) > EXECUTION_MAX_BYTES) throw new Error('execution_import_limit');
  const files: { path: string; contentBase64: string }[] = [];
  for (const entry of snapshot.files) {
    signal.throwIfAborted();
    if (entry.bytes > EXECUTION_MAX_FILE) throw new Error('execution_import_limit');
    const file = await open(join(snapshot.copyPath, entry.path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size !== entry.bytes) throw new Error('workspace_snapshot_changed');
      const bytes = Buffer.alloc(entry.bytes + 1);
      let count = 0;
      while (count < bytes.length) {
        const result = await file.read(bytes, count, bytes.length - count, null);
        if (!result.bytesRead) break;
        count += result.bytesRead;
      }
      const content = bytes.subarray(0, count);
      if (count !== entry.bytes || createHash('sha256').update(content).digest('hex') !== entry.sha256) throw new Error('workspace_snapshot_changed');
      files.push({ path: entry.path, contentBase64: content.toString('base64') });
    } finally { await file.close(); }
  }
  signal.throwIfAborted();
  return { files };
}

/** Host-owned backend injection. Never exposed through model tools or IPC. */
export interface CodingExecutionFactory {
  prepare(request: InteractiveSessionOptions['request'], signal: AbortSignal): Promise<InteractiveSessionOptions['request']>;
  start(options: InteractiveSessionOptions): Promise<InteractiveSession>;
}

/** Product owner wraps transport in shared durable mutation/replay semantics. */
export async function openCodingExecution(options: {
  snapshot: WorkspaceSnapshot; runtime: Omit<InteractiveSessionOptions, 'request' | 'signal'>; signal: AbortSignal;
  factory?: CodingExecutionFactory;
}) {
  const receipts = join(options.snapshot.storagePath, 'operations');
  const recordPreparationFailure = async (error: unknown) => {
    try {
      await writeFile(join(options.snapshot.storagePath, 'dependency-preparation-error.json'), JSON.stringify({
        status: options.signal.aborted ? 'cancelled' : 'failed', error: error instanceof Error ? error.message.slice(0, 500) : 'python_dependencies_preparation_failed',
        diagnostic: (error as { diagnostic?: string } | null)?.diagnostic?.slice(0, 4096),
      }), { mode: 0o600 });
    } catch (failure) {
      console.warn('[execution] dependency_diagnostic_write_failed', { snapshotId: options.snapshot.id, reason: failure instanceof Error ? failure.name : 'unknown' });
    }
  };
  let request: Awaited<ReturnType<typeof executionImport>> & { pythonDependencies?: PythonDependencies; nodeDependencies?: NodeDependencies };
  let preparingDependencies: 'python' | 'node' | undefined;
  const preparationRecord = (status: string) => ({ status,
    ...(request.pythonDependencies ? {
      preparationId: request.pythonDependencies.preparationId, requirementsSha256: request.pythonDependencies.requirementsSha256,
      sourceSha256: request.pythonDependencies.sourceSha256, wheels: request.pythonDependencies.wheels.map(({ filename, sha256 }) => ({ filename, sha256 })),
    } : {}),
    ...(request.nodeDependencies ? { node: { preparationId: request.nodeDependencies.preparationId,
      sourceSha256: request.nodeDependencies.sourceSha256, packageSha256: request.nodeDependencies.packageSha256, lockSha256: request.nodeDependencies.lockSha256,
      packages: request.nodeDependencies.packages.map(({ path, integrity }) => ({ path, integrity })),
    } } : {}),
  });
  try {
    request = await executionImport(options.snapshot, options.signal);
    await mkdir(options.runtime.storage, { recursive: true, mode: 0o700 });
    await mkdir(receipts, { mode: 0o700 });
    if (options.factory) {
      request = await options.factory.prepare(request, options.signal);
    } else {
      preparingDependencies = request.files.some(file => file.path === 'requirements.txt') ? 'python' : undefined;
      const dependencies = await preparePythonDependencies({ files: request.files, cache: join(options.runtime.storage, 'python-dependency-cache'), signal: options.signal });
      if (dependencies) {
        request.pythonDependencies = dependencies;
      }
      preparingDependencies = request.files.some(file => file.path === 'package.json' || file.path === 'package-lock.json') ? 'node' : dependencies ? 'python' : undefined;
      const pythonBytes = dependencies?.wheels.reduce((total, wheel) => total + Buffer.byteLength(wheel.contentBase64, 'base64'), 0) ?? 0;
      const node = await prepareNodeDependencies({ files: request.files, cache: join(options.runtime.storage, 'node-dependency-cache'), signal: options.signal,
        remainingBytes: 8 * 1024 * 1024 - pythonBytes, remainingPackages: 32 - (dependencies?.wheels.length ?? 0) });
      if (node) request.nodeDependencies = node;
      if ((dependencies?.wheels.length ?? 0) + (node?.packages.length ?? 0) > 32) throw new Error('node_dependencies_package_limit');
      if (dependencies || node) await writeFile(join(options.snapshot.storagePath, 'dependency-preparation.json'), JSON.stringify(preparationRecord('downloaded')), { mode: 0o600 });
    }
  } catch (error) {
    const cause = preparingDependencies === 'python' ? explainPythonDependencyError(error, options.signal.aborted) : preparingDependencies === 'node' ? explainNodeDependencyError(error, options.signal.aborted) : error;
    if (preparingDependencies) await recordPreparationFailure(cause);
    throw executionNotStartedError(cause);
  }
  let session: Awaited<ReturnType<typeof startInteractiveSession>> | undefined;
  try {
    session = await (options.factory?.start ?? startInteractiveSession)({ ...options.runtime, request, signal: options.signal });
    if (request.pythonDependencies || request.nodeDependencies) await writeFile(join(options.snapshot.storagePath, 'dependency-preparation.json'), JSON.stringify(preparationRecord('installed')), { mode: 0o600 });
  } catch (error) {
    const isNode = error instanceof Error && error.message.startsWith('node_dependencies_') || !request.pythonDependencies && request.nodeDependencies;
    const cause = isNode ? explainNodeDependencyError(error, options.signal.aborted) : request.pythonDependencies ? explainPythonDependencyError(error, options.signal.aborted) : error instanceof Error ? error : new Error('execution_start_failed');
    if (session) {
      const receipt = await session.cancel();
      Object.assign(cause, { receipt });
    }
    if (request.pythonDependencies || request.nodeDependencies) await recordPreparationFailure(cause);
    throw cause;
  }
  let terminal: InteractiveTerminal | undefined;
  const remember = async (value: InteractiveTerminal) => {
    terminal = value;
    await writeFile(join(options.snapshot.storagePath, 'execution-result.json'), JSON.stringify({
      runId: value.runId, generation: value.generation, status: value.status, stop: value.stop,
      ...(value.artifact ? { artifact: value.artifact } : {}), ...(value.error ? { error: value.error } : {}),
    }), { mode: 0o600 });
    return { stop: value.stop, ...(value.artifact ? { artifactId: value.artifact.storagePath } : {}) };
  };
  const task = new ExecutionTask({ identity: { taskId: session.runId, generation: session.generation },
    fingerprint: input => createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    receipts: createExecutionReceiptStore(receipts),
    session: { read: path => session.read(path), list: path => session.list(path),
      search: (path, query, offset, limit) => session.search(path, query, offset, limit),
      write: (path, text, version) => session.write(path, text, version), exec: (command, timeout) => session.exec(command, timeout),
      close: async () => remember(await session.close()), cancel: async () => remember(await session.cancel()),
    },
  });
  const observed = new Map<string, string>();
  return {
    taskId: session.runId, generation: session.generation,
    async read(path: string) { const value = await task.read(path); observed.set(path, value.version); return value; },
    list: (path: string) => task.list(path),
    search: (path: string, query: string, offset = 0, limit = 100) => task.search(path, query, offset, limit),
    async write(id: string, path: string, text: string, expectedVersion: string | null) {
      if (expectedVersion !== null && observed.get(path) !== expectedVersion) throw new ExecutionRejectedError("execution_version_conflict");
      const input: ExecutionMutation = { kind: 'write', path, text, expectedVersion };
      const value = await task.mutate(id, input);
      if ('version' in value) observed.set(path, value.version);
      return value;
    },
    async exec(id: string, command: string, timeoutSeconds: number) {
      observed.clear(); return task.mutate(id, { kind: 'exec', command, timeoutSeconds });
    },
    close: () => task.close(), cancel: () => task.cancel(),
    get terminal() { return terminal; },
  };
}
