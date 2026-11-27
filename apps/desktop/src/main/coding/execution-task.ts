import { legacyReadPage, legacyListPage, legacySearchPage } from '../execution/workspace-paging.js';
import type { ExecutionReadPageOptions, ExecutionListPageOptions, ExecutionSearchPageOptions } from '@deepfield/base/execution';
import { writeWorkspaceMetadata } from '../execution/workspace-metadata.js';
import { createWorkspaceBudget, type WorkspaceBudget, WorkspaceContentStore } from '../execution/workspace-content-store.js';
import { checkpointWorkspaceSource } from '../execution/workspace-transfer.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open } from 'node:fs/promises';
import { join } from 'node:path';
import { ExecutionTask } from '@deepfield/base/execution/runtime';
import { ExecutionRejectedError, type ExecutionMutation } from '@deepfield/base/execution';
import { executionNotStartedError, startInteractiveSession, type InteractiveSession, type InteractiveSessionOptions, type InteractiveTerminal } from '../execution/interactive-session.js';
import { createExecutionReceiptStore } from '../execution/receipt-store.js';
import type { WorkspaceSnapshot } from './workspace-snapshot.js';
import { explainPythonDependencyError, preparePythonDependencies, type PythonDependencies } from '../execution/python-dependencies.js';
import { explainNodeDependencyError, prepareNodeDependencies, type NodeDependencies } from '../execution/node-dependencies.js';

import { validateWorkspaceCheckpoint, type WorkspaceCheckpoint } from '../execution/workspace-checkpoint.js';
import { withRuntimeLease } from '../execution/runtime-lease.js';
import type { ExecutionRuntimeLease } from '../execution/runtime-manager.js';
import { snapshotWorkspaceSource, dependencyFiles } from './workspace-source.js';
import { currentTrace, startTraceSpan } from '@deepfield/base/trace/runtime';
import { BaselineExecutionOwner } from './baseline-execution.js';
import { baselineEnvironment, nativeBaselineEnvironment } from './baseline-environment.js';
import { workspaceDigest } from '../execution/workspace-checkpoint.js';

const LEGACY_FILE_BYTES = 1024 * 1024;
const LEGACY_WORKSPACE_BYTES = 8 * 1024 * 1024;
const LEGACY_FILES = 1000;

/** Import exact private snapshot bytes; binary sources are preserved for shell use. */
export async function executionImport(snapshot: WorkspaceSnapshot, signal: AbortSignal) {
  signal.throwIfAborted();
  if (snapshot.files.length > LEGACY_FILES || snapshot.files.reduce((total, file) => total + file.bytes, 0) > LEGACY_WORKSPACE_BYTES) throw new Error('execution_import_limit');
  const files: { path: string; contentBase64: string }[] = [];
  for (const entry of snapshot.files) {
    signal.throwIfAborted();
    if (entry.bytes > LEGACY_FILE_BYTES) throw new Error('execution_import_limit');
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
  supportsWorkspaceStreaming?: true;
  childRuntime?(groupRoot: string): Promise<ExecutionRuntimeLease>;
  prepare(request: InteractiveSessionOptions['request'], signal: AbortSignal): Promise<InteractiveSessionOptions['request']>;
  start(options: InteractiveSessionOptions): Promise<InteractiveSession>;
}

/** Product owner wraps transport in shared durable mutation/replay semantics. */
export async function openCodingExecution(options: {
  snapshot: WorkspaceSnapshot; runtime: Omit<InteractiveSessionOptions, 'request' | 'signal'>; signal: AbortSignal;
  factory?: CodingExecutionFactory;
  childRuntime?: () => Promise<ExecutionRuntimeLease>;
}) {
  const deadline = Date.now() + Math.min(options.runtime.deadlineMs ?? 20 * 60_000, 20 * 60_000);
  const rootSignal = AbortSignal.any([options.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]);
  const receipts = join(options.snapshot.storagePath, 'operations');
  const recordPreparationFailure = async (error: unknown) => {
    try {
      await writeWorkspaceMetadata(options.snapshot.storagePath, join(options.snapshot.storagePath, 'dependency-preparation-error.json'), {
        status: rootSignal.aborted ? 'cancelled' : 'failed', error: error instanceof Error ? error.message.slice(0, 500) : 'python_dependencies_preparation_failed',
        diagnostic: (error as { diagnostic?: string } | null)?.diagnostic?.slice(0, 4096),
      });
    } catch (failure) {
      console.warn('[execution] dependency_diagnostic_write_failed', { snapshotId: options.snapshot.id, reason: failure instanceof Error ? failure.name : 'unknown' });
    }
  };
  let request: InteractiveSessionOptions['request'];
  let sourceSha256: string | undefined;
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
    if (options.factory && !options.factory.supportsWorkspaceStreaming) request = await executionImport(options.snapshot, rootSignal);
    else {
      const workspaceSource = snapshotWorkspaceSource(options.snapshot, rootSignal);
      const dependencies = await dependencyFiles(workspaceSource);
      sourceSha256 = dependencies.sourceSha256;
      request = { files: dependencies.files, workspaceSource };
    }
    await mkdir(options.runtime.storage, { recursive: true, mode: 0o700 });
    await mkdir(receipts, { mode: 0o700 });
    if (options.factory) {
      request = await options.factory.prepare(request, rootSignal);
    } else {
      preparingDependencies = request.files.some(file => file.path === 'requirements.txt') ? 'python' : undefined;
      const dependencies = await preparePythonDependencies({ files: request.files, ...(sourceSha256 ? { sourceSha256 } : {}), cache: join(options.runtime.storage, 'python-dependency-cache'), signal: rootSignal });
      if (dependencies) {
        request.pythonDependencies = dependencies;
      }
      preparingDependencies = request.files.some(file => file.path === 'package.json' || file.path === 'package-lock.json') ? 'node' : dependencies ? 'python' : undefined;
      const pythonBytes = dependencies?.wheels.reduce((total, wheel) => total + Buffer.byteLength(wheel.contentBase64, 'base64'), 0) ?? 0;
      const node = await prepareNodeDependencies({ files: request.files, ...(sourceSha256 ? { sourceSha256 } : {}), cache: join(options.runtime.storage, 'node-dependency-cache'), signal: rootSignal,
        remainingBytes: 8 * 1024 * 1024 - pythonBytes, remainingPackages: 32 - (dependencies?.wheels.length ?? 0) });
      if (node) request.nodeDependencies = node;
      if ((dependencies?.wheels.length ?? 0) + (node?.packages.length ?? 0) > 32) throw new Error('node_dependencies_package_limit');
      if (dependencies || node) await writeWorkspaceMetadata(options.snapshot.storagePath, join(options.snapshot.storagePath, 'dependency-preparation.json'), preparationRecord('downloaded'));
    }
  } catch (error) {
    const cause = preparingDependencies === 'python' ? explainPythonDependencyError(error, rootSignal.aborted) : preparingDependencies === 'node' ? explainNodeDependencyError(error, rootSignal.aborted) : error;
    if (preparingDependencies) await recordPreparationFailure(cause);
    throw executionNotStartedError(cause);
  }
  const contentStore = options.factory && !options.factory.supportsWorkspaceStreaming ? undefined : new WorkspaceContentStore(options.snapshot.storagePath);
  let nativeEnvironment: string | undefined;
  let session: Awaited<ReturnType<typeof startInteractiveSession>> | undefined;
  try {
    if (!options.factory) nativeEnvironment = await nativeBaselineEnvironment(options.runtime).catch(error => { throw executionNotStartedError(error); });
    session = await (options.factory?.start ?? startInteractiveSession)({ ...options.runtime, deadlineMs: Math.max(1, deadline - Date.now()), ...(contentStore ? { storage: options.snapshot.storagePath } : {}), request, signal: rootSignal, workspaceGroupRoot: options.snapshot.storagePath, ...(contentStore ? { contentStore } : {}) });
    if (request.pythonDependencies || request.nodeDependencies) await writeWorkspaceMetadata(options.snapshot.storagePath, join(options.snapshot.storagePath, 'dependency-preparation.json'), preparationRecord('installed'));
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
  const childStops = new Map<string, { generation: string; stop: 'stopped' | 'unknown' }>();
  let baselineUnknown = false;
  const backendEnvironment = options.factory ? session.environmentId : nativeEnvironment;
  let environmentId: string | undefined;
  try { environmentId = backendEnvironment ? baselineEnvironment(backendEnvironment, request) : undefined; }
  catch (error) { const receipt = await session.cancel(); throw Object.assign(error instanceof Error ? error : Error('execution_environment_invalid'), { receipt }); }
  const baselineOwner = new BaselineExecutionOwner({ receipts: createExecutionReceiptStore(receipts, createWorkspaceBudget(options.snapshot.storagePath)), signal: rootSignal, deadline });
  const terminalWithBaseline = (value: InteractiveTerminal): InteractiveTerminal => baselineUnknown
    ? { runId: value.runId, generation: value.generation, storagePath: value.storagePath, status: 'failed', stop: 'unknown', error: 'execution_baseline_stop_unconfirmed' } : value;
  const parent = bindExecutionSession(session, receipts, createWorkspaceBudget(options.snapshot.storagePath), async value => {
    const aggregate = terminalWithBaseline(value);
    await writeWorkspaceMetadata(options.snapshot.storagePath, join(options.snapshot.storagePath, 'execution-result.json'), {
      ...aggregate, ...(baselineUnknown ? { rootStop: value.stop } : {}),
    });
    if (contentStore && !baselineUnknown && value.stop === 'stopped' && [...childStops.values()].every(child => child.stop === 'stopped')) {
      await contentStore.releaseStoppedGenerations(new Set([value.generation, ...[...childStops.values()].map(child => child.generation)]));
    }
  }, environmentId);
  return { ...parent, get terminal() { return parent.terminal ? terminalWithBaseline(parent.terminal) : undefined; },
    async close() { try { await baselineOwner.close(); } catch (error) { baselineUnknown = true; await parent.cancel(); throw error; } return parent.close(); },
    async cancel() { let failure: unknown; try { await baselineOwner.close(); } catch (error) { baselineUnknown = true; failure = error; } const result = await parent.cancel(); if (failure) throw failure; return result; },
    waitBaseline: (scopeId: string) => baselineOwner.waitScope(scopeId),
    async execBaseline(operationId: string, command: string, timeoutSeconds: number, branch?: { tree: WorkspaceCheckpoint; scopeId: string; generation: string; signal: AbortSignal }) {
      if (!environmentId) throw new ExecutionRejectedError('execution_environment_unavailable');
      const source = branch ? checkpointWorkspaceSource(validateWorkspaceCheckpoint(branch.tree)) : snapshotWorkspaceSource(options.snapshot, rootSignal);
      const tree = { revision: source.manifest.revision, entries: source.manifest.entries, digest: workspaceDigest(source.manifest.entries) };
      return baselineOwner.execute({ operationId, command, timeoutSeconds, scopeId: branch?.scopeId ?? parent.taskId, generation: branch?.generation ?? parent.generation,
        baselineDigest: tree.digest, environmentId }, async signal => {
        const childRuntime = options.childRuntime ?? options.factory?.childRuntime;
        if (!childRuntime) throw executionNotStartedError(new ExecutionRejectedError('execution_child_unavailable'));
        let reference: Awaited<ReturnType<WorkspaceContentStore['hold']>> | undefined;
        let launched = false;
        try {
          if (contentStore) reference = await contentStore.hold(tree, { kind: 'transfer', id: `baseline:${operationId}`.slice(0, 256), generation: branch?.generation ?? parent.generation });
          const storage = await mkdtemp(join(options.snapshot.storagePath, 'baseline-'));
          return await withRuntimeLease(await childRuntime(options.snapshot.storagePath), async runtime => {
            try {
              signal.throwIfAborted();
              if (!options.factory && await nativeBaselineEnvironment(runtime) !== backendEnvironment) throw Error('execution_environment_changed');
            } catch (error) { throw executionNotStartedError(error); }
            launched = true;
            const auxiliary = await (options.factory?.start ?? startInteractiveSession)({ ...runtime, storage, signal, workspaceGroupRoot: options.snapshot.storagePath,
              deadlineMs: Math.max(1, deadline - Date.now()), ...(contentStore ? { contentStore } : {}), request: { files: [], workspaceSource: source,
                ...(request.pythonDependencies ? { pythonDependencies: request.pythonDependencies } : {}), ...(request.nodeDependencies ? { nodeDependencies: request.nodeDependencies } : {}) } });
            childStops.set(auxiliary.runId, { generation: auxiliary.generation, stop: 'unknown' });
            let terminal: InteractiveTerminal | undefined;
            const cancel = async () => {
              terminal = await auxiliary.cancel();
              childStops.set(auxiliary.runId, { generation: auxiliary.generation, stop: terminal.stop });
              if (terminal.stop === 'stopped' && reference) { await contentStore!.release(reference, true); reference = undefined; }
              await writeWorkspaceMetadata(options.snapshot.storagePath, join(storage, 'execution-result.json'), terminal);
              return terminal;
            };
            if (options.factory && auxiliary.environmentId !== backendEnvironment) { await cancel(); throw Object.assign(Error('execution_environment_changed'), { receipt: terminal }); }
            return { runId: auxiliary.runId, generation: auxiliary.generation, ...(auxiliary.workspacePaths ? { workspacePaths: structuredClone(auxiliary.workspacePaths) } : {}), exec: auxiliary.exec.bind(auxiliary), close: cancel, cancel, get terminal() { return terminal; } };
          });
        } catch (error) {
          const stopped = !launched || (error as { receipt?: { stop?: string } })?.receipt?.stop === 'stopped';
          if (stopped && reference) await contentStore!.release(reference, true);
          if (!stopped) baselineUnknown = true;
          throw !launched ? executionNotStartedError(error) : error;
        }
      }, branch?.signal);
    },
    async openChild(tree: WorkspaceCheckpoint, signal: AbortSignal) {
      let attempted = false;
      try {
      const childRuntime = options.childRuntime ?? options.factory?.childRuntime;
      if (!childRuntime) throw new ExecutionRejectedError('execution_child_unavailable');
      const snapshot = validateWorkspaceCheckpoint(tree);
      for (const path of ['requirements.txt', 'package.json', 'package-lock.json']) {
        if (snapshot.entries.find(row => row.path === path)?.sha256 !== (request.files.find(row => row.path === path) ? createHash('sha256').update(Buffer.from(request.files.find(row => row.path === path)!.contentBase64, 'base64')).digest('hex') : undefined))
          throw new ExecutionRejectedError('execution_dependency_manifest_changed');
      }
      const combined = AbortSignal.any([rootSignal, signal]);
      combined.throwIfAborted();
      const storage = await mkdtemp(join(options.snapshot.storagePath, 'child-'));
      const childReceipts = join(storage, 'operations'); await mkdir(childReceipts, { mode: 0o700 });
      return await withRuntimeLease(await childRuntime(options.snapshot.storagePath), async runtime => {
        try { combined.throwIfAborted(); } catch (error) { throw executionNotStartedError(error); }
        if (!options.factory) {
          try { if (await nativeBaselineEnvironment(runtime) !== backendEnvironment) throw Error('execution_environment_changed'); }
          catch (error) { throw executionNotStartedError(error); }
        }
        attempted = true;
        const childSession = await (options.factory?.start ?? startInteractiveSession)({ ...runtime, storage, signal: combined, workspaceGroupRoot: options.snapshot.storagePath,
          deadlineMs: Math.max(1, Math.min(20 * 60_000, deadline - Date.now())),
          ...(contentStore ? { contentStore } : {}),
          request: { ...(contentStore ? { files: [], workspaceSource: checkpointWorkspaceSource(snapshot) } : {
            files: snapshot.entries.filter(row => row.kind === 'file').map(row => ({ path: row.path, contentBase64: row.contentBase64! })), workspaceTree: snapshot }),
            ...(request.pythonDependencies ? { pythonDependencies: request.pythonDependencies } : {}),
            ...(request.nodeDependencies ? { nodeDependencies: request.nodeDependencies } : {}) },
        });
        childStops.set(childSession.runId, { generation: childSession.generation, stop: 'unknown' });
        if (options.factory && backendEnvironment && childSession.environmentId !== backendEnvironment) {
          const receipt = await childSession.cancel(); childStops.set(childSession.runId, { generation: childSession.generation, stop: receipt.stop });
          throw Object.assign(Error('execution_environment_changed'), { receipt });
        }
        return bindExecutionSession(childSession, childReceipts, createWorkspaceBudget(options.snapshot.storagePath), async value => {
          childStops.set(childSession.runId, { generation: childSession.generation, stop: value.stop });
          await writeWorkspaceMetadata(options.snapshot.storagePath, join(storage, 'execution-result.json'), value);
        }, environmentId);
      });
      } catch (error) { throw attempted ? error : executionNotStartedError(error); }
    },
  };
}

/** Parent and child owners share the same durable mutation and stop semantics. */
function bindExecutionSession(session: InteractiveSession, receipts: string, budget: WorkspaceBudget, recordTerminal: (value: InteractiveTerminal) => Promise<void>, environmentId?: string) {
  let terminal: InteractiveTerminal | undefined;
  const snapshots = new Map<string, WorkspaceCheckpoint>();
  const remember = async (value: InteractiveTerminal) => {
    terminal = value; await recordTerminal(value);
    return { stop: value.stop, ...(value.artifact ? { artifactId: value.artifact.storagePath } : {}) };
  };
  const task = new ExecutionTask({ identity: { taskId: session.runId, generation: session.generation },
    fingerprint: input => createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    receipts: createExecutionReceiptStore(receipts, budget),
    session: { read: path => session.read(path),
      readPage: (path, options) => session.readPage ? session.readPage(path, options) : legacyReadPage(session, path, options),
      listPage: (path, options) => session.listPage ? session.listPage(path, options) : legacyListPage(session, path, options),
      searchPage: (path, query, options) => session.searchPage ? session.searchPage(path, query, options) : legacySearchPage(session, path, query, options),
      list: path => session.list(path),
      search: (path, query, offset, limit) => session.search(path, query, offset, limit),
      write: (path, text, version) => session.write(path, text, version), exec: (command, timeout) => session.exec(command, timeout),
      checkpoint: async () => {
        const tree = await session.checkpoint(), checkpointId = randomUUID();
        snapshots.set(checkpointId, tree);
        return { checkpointId, revision: tree.revision, digest: tree.digest };
      },
      integrate: async input => {
        const tree = snapshots.get(input.checkpointId);
        if (!tree) throw new ExecutionRejectedError('execution_checkpoint_unavailable');
        return session.integrate({ revision: input.expectedRevision, digest: input.expectedDigest }, tree) as Promise<import('@deepfield/base/execution').ExecutionIntegrationResult>;
      },
      close: async () => remember(await session.close()), cancel: async () => remember(await session.cancel()),
    },
  });
  const observed = new Map<string, string>();
  return {
    taskId: session.runId, generation: session.generation,
    async read(path: string) { const value = await task.read(path); observed.set(path, value.version); return value; },
    async readPage(path: string, options?: ExecutionReadPageOptions) { const value = await task.readPage(path, options); if (value.kind === 'text') observed.set(path, value.version); return value; },
    listPage: (path: string, options?: ExecutionListPageOptions) => task.listPage(path, options),
    searchPage: (path: string, query: string, options?: ExecutionSearchPageOptions) => task.searchPage(path, query, options),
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
      const result = await task.mutate(id, { kind: 'exec', command, timeoutSeconds });
      return { ...result, ...(session.workspacePaths ? { workspacePaths: structuredClone(session.workspacePaths) } : {}), workspace: 'working' as const, ...(environmentId ? { environmentId } : {}), commandDigest: createHash('sha256').update(command).digest('hex'), executionId: session.runId, executionGeneration: session.generation };
    },
    async checkpoint() {
      const span = currentTrace() ? startTraceSpan('stage', currentTrace()!.requestId, { stage: 'coding.checkpoint', executionId: session.runId }) : undefined;
      try {
        const reference = await task.checkpoint();
        const tree = validateWorkspaceCheckpoint(snapshots.get(reference.checkpointId));
        span?.state('running', { revision: reference.revision, receiptId: reference.checkpointId });
        span?.end('succeeded'); return tree;
      } catch (error) { span?.end('failed', 'execution_failed'); throw error; }
    },
    async integrate(id: string, expected: WorkspaceCheckpoint, desired: WorkspaceCheckpoint) {
      const tree = validateWorkspaceCheckpoint(desired), checkpointId = `integration:${tree.digest}`;
      snapshots.set(checkpointId, tree); observed.clear();
      const span = currentTrace() ? startTraceSpan('stage', currentTrace()!.requestId, { stage: 'coding.integrate', executionId: session.runId, receiptId: id, artifactId: tree.digest, revision: expected.revision }) : undefined;
      try {
        const result = await task.mutate(id, { kind: 'integrate', checkpointId, expectedRevision: expected.revision, expectedDigest: expected.digest });
        span?.end('outcome' in result && result.outcome === 'committed' ? 'succeeded' : 'failed'); return result;
      } catch (error) { span?.end('failed', 'execution_failed'); throw error; }
    },
    close: () => task.close(), cancel: () => task.cancel(),
    get terminal() { return terminal; },
  };
}
