import type { ExecutionWorkspacePaths } from '@deepfield/base/execution';
import { receiveWorkspaceDelivery, validateWorkspaceDelivery } from './workspace-delivery.js';
import { pageOptions, validateReadPage, validateListPage, validateSearchPage } from './workspace-paging.js';
import { WorkspaceFrameBudget } from './workspace-frame-budget.js';
import type { ExecutionReadPage, ExecutionReadPageOptions, ExecutionListPage, ExecutionListPageOptions, ExecutionSearchPage, ExecutionSearchPageOptions } from '@deepfield/base/execution';
import { receiveArtifact } from './receive-artifact.js';
import { WorkspaceContentStore, type WorkspaceAuthorization, type WorkspaceReference } from './workspace-content-store.js';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { ExecutionRejectedError, type ExecutionSearchResult } from '@deepfield/base/execution';
import { freezeGuestExport, receiveGuestExport, type CommandResult } from './guest-export.js';
import { WORKSPACE_POLICY_VERSION, EXECUTION_MAX_BYTES, EXECUTION_MAX_ENTRIES, EXECUTION_MAX_FILE, EXECUTION_MAX_FILES, EXECUTION_MAX_INITIAL_FRAME } from './limits.js';
import { validatePythonDependencies, type PythonDependencies } from './python-dependencies.js';
import { validateNodeDependencies, type NodeDependencies } from './node-dependencies.js';
import { persistWorkspaceCheckpoint, validateWorkspaceCheckpoint, validateWorkspaceMetadata, readWorkspaceEntry, workspaceDigest, workspaceReference, type WorkspaceCheckpoint, type WorkspaceIntegration } from './workspace-checkpoint.js';

import { checkpointWorkspaceSource, createWorkspaceManifest, receiveWorkspace, sendWorkspace, type WorkspaceSource } from './workspace-transfer.js';

const MAX_FILE = 1024 * 1024;
const LEGACY_FILES = 1000;
const LEGACY_BYTES = 8 * 1024 * 1024;
const MAX_SEND_FRAME = 32 * 1024 * 1024;
// JSON may encode each text byte as a six-byte \u00XX escape. The file limit
// remains 1 MiB; this allowance covers its wire encoding and identity envelope.
const MAX_RECEIVE_FRAME = 32 * 1024 * 1024;
type Frame = Record<string, unknown>;
type Artifact = Awaited<ReturnType<typeof freezeGuestExport>>;
export interface InteractiveCommandResult { version: 1; exitCode: number; timedOut: boolean; output: string; truncated: boolean; outputBytes: number; retainedBytes: number }
export interface InteractiveTerminal {
  runId: string; generation: string; storagePath: string;
  status: 'completed' | 'cancelled' | 'failed'; stop: 'stopped' | 'unknown';
  artifact?: Artifact; error?: string;
}
export interface InteractiveSession {
  readonly runId: string; readonly generation: string;
  /** Trusted fixed startup configuration digest; mutable files/dependencies may change. */
  readonly environmentId?: string;
  /** Backend-confirmed paths into this execution's copy; absent means unknown. */
  readonly workspacePaths?: ExecutionWorkspacePaths;
  read(path: string): Promise<{ text: string; version: string }>;
  readPage?(path: string, options?: ExecutionReadPageOptions): Promise<ExecutionReadPage>;
  listPage?(path: string, options?: ExecutionListPageOptions): Promise<ExecutionListPage>;
  searchPage?(path: string, query: string, options?: ExecutionSearchPageOptions): Promise<ExecutionSearchPage>;
  list(path: string): Promise<{ path: string; kind: 'file' | 'directory' | 'symlink'; bytes: number; target?: string }[]>;
  search(path: string, query: string, offset?: number, limit?: number): Promise<ExecutionSearchResult>;
  write(path: string, text: string, expectedVersion: string | null): Promise<{ version: string }>;
  exec(command: string, timeoutSeconds: number): Promise<InteractiveCommandResult>;
  checkpoint(): Promise<WorkspaceCheckpoint>;
  integrate(expected: { revision: number; digest: string }, desired: WorkspaceCheckpoint): Promise<WorkspaceIntegration>;
  close(): Promise<InteractiveTerminal>;
  cancel(): Promise<InteractiveTerminal>;
}
export interface InteractiveSessionOptions {
  /** Trusted application configuration. Never accept these paths from a model. */
  executable: string; runtimeRoot: string; kernel: string; supervisor: string; storage: string; slotId?: string;
  request: { workspaceSource?: WorkspaceSource; files: { path: string; contentBase64: string }[]; workspaceTree?: WorkspaceCheckpoint; pythonDependencies?: PythonDependencies; nodeDependencies?: NodeDependencies };
  signal?: AbortSignal;
  /** Shared only by this root task and its explicitly granted children. */
  contentStore?: WorkspaceContentStore;
  workspaceGroupRoot?: string;
  /** A shorter owner deadline is useful for tests; it cannot enlarge 20 minutes. */
  deadlineMs?: number;
}

/** Host-only evidence: no helper process was launched, so no VM can be writing. */
export function executionNotStartedError(error: unknown) {
  const cause = error instanceof Error ? error : new Error('execution_start_failed', { cause: error });
  return Object.assign(cause, { receipt: { stop: 'stopped' as const, started: false as const } });
}

function relativePath(path: string, root = false): string {
  if (root && (path === '' || path === '.')) return path;
  if (typeof path !== 'string' || path.length > 4096 || /[\\\x00-\x1f\x7f:]/u.test(path) ||
    path.split('/').length > 128 || path.split('/').some(part => !part || part === '.' || part === '..' || Buffer.byteLength(part) > 255 || part.endsWith('.') || part.endsWith(' '))) throw new ExecutionRejectedError('execution_invalid_path');
  return path;
}
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const isVersion = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
function object(value: unknown): Frame {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('execution_reply_type');
  return value as Frame;
}

/** Shared with alternate trusted transports; search never grants command access. */
export function validateExecutionSearch(path: string, query: string, offset: number, limit: number) {
  relativePath(path, true);
  if (typeof query !== 'string' || !query || query.length > 200 || !Number.isSafeInteger(offset) || offset < 0 || offset > 50000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new ExecutionRejectedError('execution_invalid_search');
}
export function validateExecutionSearchResult(value: unknown, path: string, offset: number, limit: number): ExecutionSearchResult {
  const row = object(value);
  if (!Array.isArray(row.matches) || row.matches.length > limit || typeof row.truncated !== 'boolean' ||
    (row.nextOffset !== undefined && (!Number.isSafeInteger(row.nextOffset) || (row.nextOffset as number) <= offset || (row.nextOffset as number) > EXECUTION_MAX_FILES))) throw new Error('execution_search_result');
  const root = path === '' || path === '.';
  const seen = new Set<string>();
  const matches = row.matches.map(item => {
    const match = object(item);
    let relative: string;
    try { relative = relativePath(match.path as string); }
    catch { throw new Error('execution_search_result'); }
    const key = `${relative}:${match.line}`;
    if ((!root && relative !== path && !relative.startsWith(path + '/')) || !Number.isSafeInteger(match.line) || (match.line as number) < 1 || (match.line as number) > MAX_FILE + 1 ||
      typeof match.text !== 'string' || Buffer.byteLength(match.text) > 4000 || [...match.text].length > 1000 || match.text.includes('\0') || match.text.includes('\n') || Buffer.from(match.text).toString('utf8') !== match.text || seen.has(key)) throw new Error('execution_search_result');
    seen.add(key);
    return { path: relative, line: match.line as number, text: match.text };
  });
  return { matches, truncated: row.truncated, ...(row.nextOffset !== undefined ? { nextOffset: row.nextOffset as number } : {}) };
}

/** A single bounded iterator owns stdout for the entire session, including export. */
async function* frames(stream: AsyncIterable<Uint8Array>): AsyncGenerator<Frame> {
  let pending = Buffer.alloc(0); let count = 0;
  const budget = new WorkspaceFrameBudget();
  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array)) throw new Error('execution_output_limit');
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      if (pending.length + end - offset > MAX_RECEIVE_FRAME) throw new Error('execution_frame_limit');
      pending = Buffer.concat([pending, chunk.subarray(offset, end)]);
      if (newline < 0) break;
      if (++count > 122 * (4 * EXECUTION_MAX_ENTRIES + Math.ceil(EXECUTION_MAX_BYTES / 65536) + 32) + 256) throw new Error('execution_frame_count');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(pending);
      const frame = object(JSON.parse(text));
      budget.accept(frame, pending.length + 1);
      pending = Buffer.alloc(0);
      yield frame;
      offset = end + 1;
    }
  }
  if (pending.length) throw new Error('execution_incomplete_frame');
}

/** One private VM task, serialized operations, no replay and no host code execution.
 * Chat accesses this host-owned session through its authorized Coding scope. */
export async function startInteractiveSession(options: InteractiveSessionOptions): Promise<InteractiveSession> {
  let spawned = false;
  let preflightContent: { store: WorkspaceContentStore; reference: WorkspaceReference } | undefined;
  let recordNotStarted: ((error: Error) => Promise<void>) | undefined;
  try {
    options.signal?.throwIfAborted();
    const deadlineMs = options.deadlineMs ?? 20 * 60_000;
    if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 20 * 60_000) throw new Error('execution_invalid_deadline');
    if (!Array.isArray(options.request.files) || options.request.files.length > LEGACY_FILES) throw new Error('execution_import_limit');
    let imported = 0; const paths = new Set<string>();
    const files = options.request.files.map(file => {
      const path = relativePath(file.path);
      if (typeof file.contentBase64 !== 'string' || file.contentBase64.length > Math.ceil(MAX_FILE / 3) * 4) throw new Error('execution_file_limit');
      const bytes = Buffer.from(file.contentBase64, 'base64');
      if (bytes.toString('base64') !== file.contentBase64 || bytes.length > MAX_FILE) throw new Error('execution_file_limit');
      const key = path.normalize('NFC').toLowerCase();
      if (paths.has(key) || (imported += bytes.length) > LEGACY_BYTES) throw new Error('execution_import_limit');
      paths.add(key);
      return { path, contentBase64: file.contentBase64 };
    });
    const entries = new Map<string, string>();
    for (const { path } of files) {
      const parts = path.split('/');
      for (let index = 1; index <= parts.length; index++) {
        const prefix = parts.slice(0, index).join('/');
        const key = prefix.normalize('NFC').toLowerCase();
        if ((entries.has(key) && entries.get(key) !== prefix) || (index < parts.length && paths.has(key))) throw new Error('execution_import_path_conflict');
        entries.set(key, prefix);
        if (entries.size > 8192) throw new Error('execution_import_limit');
      }
    }
    const runId = randomUUID(); const generation = randomUUID();
    const pythonDependencies = options.request.pythonDependencies ? validatePythonDependencies(options.request.pythonDependencies) : undefined;
    const nodeDependencies = options.request.nodeDependencies ? validateNodeDependencies(options.request.nodeDependencies) : undefined;
    const dependencyPackages = [...pythonDependencies?.wheels ?? [], ...nodeDependencies?.packages ?? []];
    if (dependencyPackages.length > 32 || dependencyPackages.reduce((total, item) => total + Buffer.byteLength(item.contentBase64, 'base64'), 0) > 8 * 1024 * 1024) throw new Error('execution_dependency_limit');
    const workspaceTree = options.request.workspaceTree ? validateWorkspaceCheckpoint(options.request.workspaceTree) : undefined;
    if (workspaceTree) {
      const treeFiles = workspaceTree.entries.filter(row => row.kind === 'file');
      const importedFiles = new Map(files.map(row => [row.path, row.contentBase64]));
      if (treeFiles.length !== files.length || treeFiles.some(row => importedFiles.get(row.path) !== row.contentBase64)) throw new Error('execution_checkpoint_import_mismatch');
    }
    const workspaceSource = options.request.workspaceSource ? { manifest: createWorkspaceManifest(options.request.workspaceSource.manifest.entries, options.request.workspaceSource.manifest.revision), read: options.request.workspaceSource.read.bind(options.request.workspaceSource) } : undefined;
    if (workspaceSource && workspaceTree) throw new Error('execution_import_conflicting_sources');
    if (workspaceSource && (options.request.workspaceSource!.manifest.version !== 2 || workspaceSource.manifest.digest !== options.request.workspaceSource!.manifest.digest)) throw new Error('execution_import_manifest');
    const initial = JSON.stringify({ version: workspaceSource ? 2 : 1, mode: 'interactive', runId, generation, ...(workspaceSource ? { workspaceTransfer: true, workspacePolicy: WORKSPACE_POLICY_VERSION } : { files }), ...(workspaceTree ? { workspaceTree: { ...workspaceTree, entries: workspaceTree.entries.map(({ contentBase64: _content, ...row }) => row) } } : {}), ...(pythonDependencies ? { pythonDependencies } : {}), ...(nodeDependencies ? { nodeDependencies } : {}) }) + '\n';
    if (Buffer.byteLength(initial) > EXECUTION_MAX_INITIAL_FRAME) throw new Error('execution_request_limit');
    const contentStore = workspaceSource ? options.contentStore ?? new WorkspaceContentStore(options.storage) : undefined;
    function mutate<T>(work: () => Promise<T>): Promise<T> { return contentStore ? contentStore.budget.mutate(work) : work(); }
    function pageValues(options: ExecutionReadPageOptions) { return { ...(options.cursor !== undefined ? { cursor: options.cursor } : {}), ...(options.offset !== undefined ? { offset: options.offset } : {}), ...(options.limit !== undefined ? { limit: options.limit } : {}) }; }
    let sessionReference: WorkspaceReference | undefined;
    let contentAuthorization: WorkspaceAuthorization | undefined;
    if (contentStore && workspaceSource) {
      await contentStore.initialize();
      const tree = { revision: workspaceSource.manifest.revision, entries: workspaceSource.manifest.entries, digest: workspaceDigest(workspaceSource.manifest.entries) };
      contentAuthorization = contentStore.createAuthorization({ runId, generation }, tree);
      sessionReference = await contentStore.hold(tree, { kind: 'session', id: runId, generation });
      preflightContent = { store: contentStore, reference: sessionReference };
    }
    const storagePath = await mutate(() => mkdtemp(join(options.storage, 'execution-')));
    type Operation = { operationId: string; sequence: number; operation: string; status: 'intent' | 'completed' | 'failed'; error?: string; version?: string; output?: string };
    const operations: Operation[] = [];
    let state: string = 'starting'; let stopState: 'stopped' | 'unknown' = 'unknown';
    let saveChain: Promise<void> = Promise.resolve();
    function persist(extra: Record<string, unknown> = {}) {
      const value = JSON.stringify({ version: 1, runId, generation, status: state, stop: stopState, operations, ...extra });
      const save = saveChain.then(async () => {
        const release = await contentStore?.budget.reserve(Buffer.byteLength(value));
        try {
          const temporary = join(storagePath, `receipt-${randomUUID()}.tmp`);
          const file = await mutate(() => open(temporary, 'wx', 0o600));
          try { await file.writeFile(value); await file.sync(); }
          finally { await file.close(); }
          await mutate(async () => {
            await rename(temporary, join(storagePath, 'receipt.json'));
            const directory = await open(storagePath, 'r');
            try { await directory.sync(); } finally { await directory.close(); }
          });
        } finally { release?.(); }
      });
      saveChain = save.catch(() => {});
      return save;
    }
    await persist();
    recordNotStarted = async error => {
      state = options.signal?.aborted ? 'cancelled' : 'failed'; stopState = 'stopped';
      await persist({ started: false, error: error.message.slice(0, 500) });
    };
    options.signal?.throwIfAborted();
    const child = spawn(options.executable, ['--interactive', '--runtime-root', options.runtimeRoot, '--kernel', options.kernel, '--supervisor', options.supervisor, ...(options.slotId ? ['--slot-id', options.slotId] : []), ...(options.workspaceGroupRoot ? ['--workspace-group-root', options.workspaceGroupRoot] : [])], {
      stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    });
    spawned = true;
    let stderr = Buffer.alloc(0); let childError: Error | undefined;
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once('error', error => { childError = error; });
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    const iterator = frames(child.stdout)[Symbol.asyncIterator]();
    const transfer = new AbortController();
    let terminal: Promise<InteractiveTerminal> | undefined;
    let accepting = true; let closing: Promise<InteractiveTerminal> | undefined;
    let ownerTimer: ReturnType<typeof setTimeout>;
    let queue: Promise<unknown> = Promise.resolve();
    let sequence = 0; let executions = 0; let workspaceRevision = 0;
    const observed = new Map<string, string>(); const commands: CommandResult[] = [];
    const evidence = () => {
      let result: 'stopped' | 'unknown' = 'unknown';
      for (const line of stderr.toString('utf8').split('\n')) {
        try {
          const row = object(JSON.parse(line));
          if (row.kind === 'hostStop' && row.runId === runId && row.generation === generation && (row.state === 'stopped' || row.state === 'unknown')) result = row.state;
        } catch { /* Native parser diagnostics are not VM stop receipts. */ }
      }
      return result;
    };
    const startupPhase = () => {
      let phase = 'unconfirmed';
      for (const line of stderr.toString('utf8').split('\n')) {
        try {
          const row = object(JSON.parse(line));
          if (row.kind === 'hostDiagnostic' && row.runId === runId && row.generation === generation &&
            (row.phase === 'initializing' || row.phase === 'unpacking' || row.phase === 'starting' || row.phase === 'running')) phase = row.phase;
        } catch { /* Keep only bounded, identity-bound native phase names. */ }
      }
      return phase;
    };
    const onAbort = () => { void terminate('cancelled', new Error('execution_cancelled')); };
    const drainOutput = () => { while (child.stdout.read() !== null) { /* Discard bytes without retaining or parsing them. */ } };
    function cleanup() { clearTimeout(ownerTimer); options.signal?.removeEventListener('abort', onAbort); child.stdout.removeListener('readable', drainOutput); }
    function terminate(status: 'cancelled' | 'failed', reason: Error): Promise<InteractiveTerminal> {
      if (terminal) return terminal;
      accepting = false; state = 'stopping';
      transfer.abort(reason);
      // Keep the pipe open and discard shutdown output until the helper exits.
      // Closing it first can SIGPIPE the helper before its trusted stop receipt.
      child.stdout.on('readable', drainOutput); drainOutput(); child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      terminal = (async () => {
        const killTimer = setTimeout(() => child.kill('SIGKILL'), 10_000);
        let closedTimer: ReturnType<typeof setTimeout> | undefined;
        const helperExit = await Promise.race([closed, new Promise<undefined>(resolve => { closedTimer = setTimeout(() => resolve(undefined), 15_000); })]);
        clearTimeout(killTimer); if (closedTimer) clearTimeout(closedTimer);
        stopState = evidence(); state = status; cleanup();
        if (stopState === 'stopped' && sessionReference) { await contentStore!.release(sessionReference, true); sessionReference = undefined; }
        await persist({ error: reason.message.slice(0, 500), ...(typeof (reason as Error & { diagnostic?: string }).diagnostic === 'string' ? { diagnostic: (reason as Error & { diagnostic: string }).diagnostic.slice(0, 4096) } : {}), startupPhase: startupPhase(), helperExit: helperExit ?? null });
        return { runId, generation, storagePath, status, stop: stopState, error: reason.message.slice(0, 500) };
      })();
      terminal.catch(() => {});
      return terminal;
    }
    child.stdout.on('error', () => { /* The sole async iterator observes this failure. */ });
    child.stdin.on('error', error => { if (!terminal) void terminate('failed', error); });
    child.stderr.on('data', (chunk: Buffer) => {
      if (chunk.length > MAX_FILE - stderr.length) { void terminate('failed', new Error('execution_diagnostic_limit')); return; }
      stderr = Buffer.concat([stderr, chunk]);
    });
    ownerTimer = setTimeout(() => { void terminate('failed', new Error('execution_deadline')); }, deadlineMs);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    async function timed<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('execution_operation_deadline')), milliseconds); })]); }
      finally { if (timer) clearTimeout(timer); }
    }
    async function next() {
      transfer.signal.throwIfAborted();
      const item = await iterator.next();
      transfer.signal.throwIfAborted();
      if (item.done) throw new Error(childError ? 'execution_helper_unavailable' : 'execution_unexpected_eof');
      const frame = item.value;
      if (frame.runId !== runId || frame.generation !== generation) throw new Error('execution_identity_mismatch');
      if (frame.kind === 'error') throw Object.assign(new Error(typeof frame.message === 'string' && /^(?:(?:python|node)_dependencies|workspace)_[a-z_]+$/u.test(frame.message) ? frame.message : 'execution_guest_failed'), { diagnostic: typeof frame.diagnostic === 'string' ? frame.diagnostic.slice(0, 4096) : '' });
      return frame;
    }
    function send(value: object, limit = MAX_SEND_FRAME) {
      transfer.signal.throwIfAborted();
      const text = JSON.stringify(value) + '\n';
      if (Buffer.byteLength(text) > limit) throw new Error('execution_frame_limit');
      return new Promise<void>((resolve, reject) => child.stdin.write(text, error => error ? reject(error) : resolve()));
    }
    try {
      await send(JSON.parse(initial), EXECUTION_MAX_INITIAL_FRAME);
      if (workspaceSource) {
        const ready = await timed(next(), 60_000);
        if (ready.kind !== 'workspaceReady' || ready.protocol !== 2) throw new Error('execution_protocol_order');
        await timed(sendWorkspace(workspaceSource, { send, next: () => timed(next(), 30_000) }, { runId, generation }, transfer.signal), 5 * 60_000);
        const tree = { revision: workspaceSource.manifest.revision, entries: workspaceSource.manifest.entries, digest: workspaceDigest(workspaceSource.manifest.entries) };
        for (let index = 0; index < tree.entries.length; index++) {
          const row = tree.entries[index]!;
          if (row.kind === 'file' && !await contentStore!.hasAuthorized(contentAuthorization!, row)) await contentStore!.put(row, workspaceSource.read(index), transfer.signal, contentAuthorization);
        }
        const retained = await contentStore!.pin(tree, { kind: 'session', id: runId, generation });
        await contentStore!.release(sessionReference!, true); sessionReference = retained;
      }
      const ready = await timed((async () => {
        let frame = await next();
        const seen = new Set<string>();
        while (frame.kind === 'dependencyPreparing') {
          const language = frame.language ?? 'python';
          const expected = language === 'python' ? pythonDependencies : language === 'node' ? nodeDependencies : undefined;
          if (!expected || frame.preparationId !== expected.preparationId || seen.has(String(language))) throw new Error('execution_protocol_order');
          seen.add(String(language));
          state = 'preparing_dependencies'; await persist({ preparationId: expected.preparationId, dependencyLanguage: language, dependencyStatus: 'installing' });
          frame = await next();
        }
        return frame;
      })(), nodeDependencies ? 180_000 : 60_000);
      if (ready.kind !== 'ready' || (pythonDependencies && ready.pythonPreparationId !== pythonDependencies.preparationId) || (nodeDependencies && ready.nodePreparationId !== nodeDependencies.preparationId)) throw new Error('execution_protocol_order');
      state = 'active'; await persist({ ...(pythonDependencies ? { pythonPreparationId: pythonDependencies.preparationId } : {}), ...(nodeDependencies ? { nodePreparationId: nodeDependencies.preparationId } : {}), ...(dependencyPackages.length ? { dependencyStatus: 'installed' } : {}) });
    } catch (error) {
      const cause = error instanceof Error ? error : new Error('execution_start_failed');
      const receipt = await terminate(options.signal?.aborted ? 'cancelled' : 'failed', cause);
      console.warn('[execution] startup_failed', { runId, generation, phase: startupPhase(), stop: receipt.stop, reason: /^execution_[a-z_]+$/.test(cause.message) ? cause.message : cause.name });
      throw Object.assign(cause, { receipt });
    }
    function enqueue<T>(job: () => Promise<T>): Promise<T> {
      if (!accepting) return Promise.reject(new Error('execution_session_closed'));
      const pending = queue.then(async () => {
        if (terminal) throw new Error('execution_session_closed');
        return job();
      });
      queue = pending.catch(() => {});
      return pending;
    }
    async function intent(operation: string): Promise<Operation> {
      if (sequence >= 119 && operation !== 'close') throw new ExecutionRejectedError('execution_operation_budget_exhausted');
      if (sequence >= 120) throw new ExecutionRejectedError('execution_operation_budget_exhausted');
      const record: Operation = { operationId: randomUUID(), sequence: ++sequence, operation, status: 'intent' };
      operations.push(record);
      try { await persist(); }
      catch (error) { await terminate('failed', error instanceof Error ? error : new Error('execution_receipt_failed')); throw error; }
      return record;
    }
    async function call<T>(operation: string, values: object, validate: (result: unknown) => T | Promise<T>, milliseconds = 10_000, exchange?: (record: Operation) => Promise<Frame | undefined>): Promise<T> {
      const record = await intent(operation);
      let rejected = false;
      try {
        await send({ version: 1, runId, generation, ...record, ...values });
        const early = exchange ? await timed(exchange(record), Math.min(5 * 60_000, deadlineMs)) : undefined;
        const reply = early ?? await timed(next(), milliseconds);
        if (reply.kind !== 'operation' || reply.version !== 1 || reply.sequence !== record.sequence || reply.operationId !== record.operationId || typeof reply.ok !== 'boolean') throw new Error('execution_operation_mismatch');
        if (!reply.ok) {
          const allowed = new Set(['invalid_path', 'file_limit', 'workspace_limit', 'unsafe_workspace_entry', 'version_conflict', 'invalid_content', 'binary_file', 'directory_not_found', 'file_not_found', 'invalid_cursor', 'invalid_search', 'invalid_command', 'invalid_timeout', 'command_limit', 'file_operation_failed', 'python_dependencies_manifest_changed', 'node_dependencies_manifest_changed', 'dependency_manifest_changed', 'workspace_guest_space']);
          if (typeof reply.error !== 'string' || !allowed.has(reply.error)) throw new Error('execution_operation_error');
          record.status = 'failed'; record.error = reply.error; await persist();
          rejected = true;
          throw new ExecutionRejectedError(`execution_${reply.error}`);
        }
        const result = await validate(reply.result);
        transfer.signal.throwIfAborted();
        if (operation === 'checkpoint') {
          const saved = await persistWorkspaceCheckpoint(storagePath, result as WorkspaceCheckpoint, { runId, generation }, contentStore?.budget);
          record.output = relative(storagePath, join(saved, 'checkpoint.json'));
        } else if (operation === 'exec' || operation === 'integrate') {
          const output = `operation-${record.sequence}.output.json`;
          const text = JSON.stringify(result); const release = await contentStore?.budget.reserve(Buffer.byteLength(text));
          try {
            const file = await mutate(() => open(join(storagePath, output), 'wx', 0o600));
            try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
          } finally { release?.(); }
          record.output = output;
        } else if (result && typeof result === 'object' && 'version' in result && typeof result.version === 'string') record.version = result.version;
        transfer.signal.throwIfAborted();
        record.status = 'completed'; await persist();
        transfer.signal.throwIfAborted();
        return result;
      } catch (error) {
        if (rejected && error instanceof ExecutionRejectedError) throw error;
        // A malformed backend result must not masquerade as a definite local
        // rejection merely because a shared path validator classified its data.
        const cause = error instanceof ExecutionRejectedError ? new Error('execution_reply_invalid') : error instanceof Error ? error : new Error('execution_operation_failed');
        await terminate(options.signal?.aborted ? 'cancelled' : 'failed', cause);
        throw cause;
      }
    }
    return {
      runId, generation, workspacePaths: { workingDirectory: '/workspace', sameCopyPaths: ['/workspace'] },
      checkpoint() { return enqueue(async () => {
        let received: WorkspaceCheckpoint | undefined;
        return call('checkpoint', {}, value => {
          if (contentStore && !received) throw new Error('execution_checkpoint_transfer_missing');
          if (received) {
            const confirmation = object(value);
            if (confirmation.revision !== workspaceRevision || confirmation.revision !== received.revision || confirmation.digest !== received.digest ||
              Object.keys(confirmation).some(key => key !== 'revision' && key !== 'digest')) throw new Error('execution_checkpoint_revision');
            return received;
          }
          const snapshot = validateWorkspaceCheckpoint(value);
          if (snapshot.revision !== workspaceRevision) throw new Error('execution_checkpoint_revision');
          return snapshot;
        }, 10_000, contentStore ? async record => {
          let first: Frame | undefined = await next();
          if (first.kind === 'operation') return first;
          const channel = { send, next: async () => { const buffered = first; first = undefined; return buffered ?? next(); } };
          received = await receiveWorkspace(channel, { runId, generation }, transfer.signal, contentStore,
            { kind: 'checkpoint', id: record.operationId, generation }, record.operationId, contentAuthorization);
          return undefined;
        } : undefined);
      }); },
      integrate(expected, desired) {
        // Copy before entering the queue; neither caller nor child controls
        // an in-flight batch. A stale parent revision is rejected by the guest.
        let snapshot: WorkspaceCheckpoint;
        try { snapshot = validateWorkspaceCheckpoint(desired); }
        catch { return Promise.reject(new ExecutionRejectedError('execution_checkpoint_invalid')); }
        if (!Number.isSafeInteger(expected.revision) || expected.revision < 0 || !isVersion(expected.digest)) return Promise.reject(new ExecutionRejectedError('execution_checkpoint_invalid'));
        const revision = expected.revision, digest = expected.digest;
        return enqueue(async () => {
          observed.clear();
          const result = await call('integrate', { expectedRevision: revision, expectedDigest: digest, ...(contentStore ? {} : { entries: snapshot.entries }) }, value => {
            const row = object(value);
            if (row.outcome === 'committed' && row.revision === revision + 1 && row.digest === snapshot.digest && row.error === undefined)
              return { outcome: 'committed', revision: revision + 1, digest: snapshot.digest } as WorkspaceIntegration;
            if (row.outcome === 'rolled_back' && row.revision === revision && row.digest === digest && row.error === 'integration_failed')
              return { outcome: 'rolled_back', revision, digest, error: 'integration_failed' } as WorkspaceIntegration;
            throw new Error('execution_integration_unconfirmed');
          }, 10_000, contentStore ? async record => {
            const ready = await next();
            if (ready.kind === 'operation') return ready;
            if (ready.kind !== 'workspaceReady' || ready.protocol !== 2 || ready.operationId !== record.operationId) throw new Error('execution_integration_transfer');
            await sendWorkspace(checkpointWorkspaceSource(snapshot), { send, next }, { runId, generation }, transfer.signal, { operationId: record.operationId, reuse: true });
            return undefined;
          } : undefined);
          if (result.outcome === 'committed' && contentStore) contentStore.grantBaseline(contentAuthorization!, snapshot);
          workspaceRevision = result.revision;
          return result;
        });
      },
      readPage(path, options = {}) { return enqueue(async () => {
        relativePath(path); pageOptions(options);
        const result = await call('read_page', { path, ...pageValues(options) }, value => validateReadPage(value, path, options));
        if (result.kind === 'text') observed.set(path, result.version); return result;
      }); },
      listPage(path, options = {}) { return enqueue(async () => {
        relativePath(path, true); pageOptions(options, 200, false);
        return call('list_page', { path, ...pageValues(options) }, value => {
          const result = validateListPage(value, path, options); for (const row of result.entries) relativePath(row.path); return result;
        });
      }); },
      searchPage(path, query, options = {}) { return enqueue(async () => {
        relativePath(path, true); pageOptions(options, 200, false);
        if (!query || [...query].length > 200) throw new ExecutionRejectedError('execution_invalid_search');
        return call('search_page', { path, query, ...pageValues(options) }, value => {
          const result = validateSearchPage(value, path, query, options); for (const row of result.matches) relativePath(row.path);
          for (const row of result.uncovered) relativePath(row.path, true); return result;
        });
      }); },
      read(path) { return enqueue(async () => {
        relativePath(path);
        const result = await call('read', { path }, value => {
          const row = object(value);
          if (typeof row.text !== 'string' || Buffer.byteLength(row.text) > MAX_FILE || !isVersion(row.version) || hash(row.text) !== row.version) throw new Error('execution_read_result');
          return { text: row.text, version: row.version };
        });
        observed.set(path, result.version); return result;
      }); },
      list(path) { return enqueue(async () => {
        relativePath(path, true);
        return call('list', { path }, value => {
          if (!Array.isArray(value) || value.length > EXECUTION_MAX_ENTRIES) throw new Error('execution_list_result');
          const seen = new Set<string>();
          return value.map(item => {
            const row = object(item);
            const relative = relativePath(row.path as string);
            const prefix = path === '' || path === '.' ? '' : path + '/';
            if (!relative.startsWith(prefix) || relative.slice(prefix.length).includes('/') || seen.has(relative) || (row.kind !== 'file' && row.kind !== 'directory' && row.kind !== 'symlink') || !Number.isSafeInteger(row.bytes) || (row.bytes as number) < 0 || (row.bytes as number) > MAX_FILE) throw new Error('execution_list_result');
            if (row.kind === 'symlink' && (row.bytes !== 0 || typeof row.target !== 'string' || !row.target || Buffer.byteLength(row.target) > 4096 || /[\\\x00-\x1f\x7f]/u.test(row.target))) throw new Error('execution_list_result');
            seen.add(relative); return { path: relative, kind: row.kind, bytes: row.bytes as number, ...(row.kind === 'symlink' ? { target: row.target as string } : {}) };
          });
        });
      }); },
      search(path, query, offset = 0, limit = 100) { return enqueue(async () => {
        validateExecutionSearch(path, query, offset, limit);
        return call('search', { path, query, offset, limit }, value => validateExecutionSearchResult(value, path, offset, limit));
      }); },
      write(path, text, expectedVersion) { return enqueue(async () => {
        relativePath(path);
        if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_FILE) throw new ExecutionRejectedError('execution_file_limit');
        if (expectedVersion !== null && (!isVersion(expectedVersion) || observed.get(path) !== expectedVersion)) throw new ExecutionRejectedError('execution_read_required');
        const result = await call('write', { path, contentBase64: Buffer.from(text).toString('base64'), expectedVersion }, value => {
          const row = object(value);
          if (!isVersion(row.version) || row.version !== hash(text)) throw new Error('execution_write_result');
          return { version: row.version };
        });
        workspaceRevision++; observed.set(path, result.version); return result;
      }); },
      exec(command, timeoutSeconds) { return enqueue(async () => {
        if (typeof command !== 'string' || !command || command.length > 16384 || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 30) throw new ExecutionRejectedError('execution_command_limit');
        if (executions >= 40) throw new ExecutionRejectedError('execution_command_budget_exhausted');
        const result = await call('exec', { command, timeoutSeconds }, value => {
          const row = object(value);
          if (row.version !== 1 || row.index !== executions || !Number.isInteger(row.exitCode) || typeof row.timedOut !== 'boolean' || typeof row.output !== 'string' || Buffer.byteLength(row.output) > 3 * 64 * 1024 || typeof row.truncated !== 'boolean' || !Number.isSafeInteger(row.outputBytes) || !Number.isSafeInteger(row.retainedBytes) || (row.retainedBytes as number) < 0 || (row.retainedBytes as number) > 64 * 1024 || (row.outputBytes as number) < (row.retainedBytes as number)) throw new Error('execution_command_result');
          return { version: 1 as const, exitCode: row.exitCode as number, timedOut: row.timedOut, output: row.output, truncated: row.truncated, outputBytes: row.outputBytes as number, retainedBytes: row.retainedBytes as number };
        }, timeoutSeconds * 1000 + 10_000);
        workspaceRevision++;
        commands.push({ index: executions++, exitCode: result.exitCode, timedOut: result.timedOut, output: result.output, truncated: result.truncated });
        return result;
      }); },
      close() {
        if (terminal) return terminal;
        if (closing) return closing;
        accepting = false;
        closing = queue.then(async () => {
          if (terminal) return terminal;
          state = 'closing';
          let frozen: Artifact | undefined;
          let pendingCandidateReference: WorkspaceReference | undefined;
          async function discardFrozen() {
            if (frozen) {
              const path = frozen.storagePath;
              await mutate(async () => { await chmod(path, 0o700); await rm(path, { recursive: true, force: true }); });
              frozen = undefined;
            }
            if (pendingCandidateReference) { await contentStore!.release(pendingCandidateReference, true); pendingCandidateReference = undefined; }
          }
          try {
            const record = await intent('close');
            await send({ version: 1, runId, generation, ...record });
            async function* exportStream() {
              yield Buffer.from(JSON.stringify({ kind: 'ready', runId, generation }) + '\n');
              while (true) {
                transfer.signal.throwIfAborted();
                const item = await iterator.next();
                if (item.done) return;
                yield Buffer.from(JSON.stringify(item.value) + '\n');
              }
            }
            let received: Parameters<typeof freezeGuestExport>[0];
            if (contentStore) {
              if ((await next()).kind !== 'quiescent') throw new Error('execution_quiescence_missing');
              const receipt = await timed(receiveWorkspaceDelivery({ next }, { runId, generation, operationId: record.operationId }, transfer.signal), 60_000);
              const tree = await timed(receiveWorkspace({ send, next }, { runId, generation }, transfer.signal, contentStore,
                { kind: 'transfer', id: record.operationId, generation }, record.operationId, contentAuthorization), 5 * 60_000);
              pendingCandidateReference = tree[workspaceReference] as WorkspaceReference;
              const delivery = validateWorkspaceDelivery(receipt, { revision: workspaceSource!.manifest.revision, entries: workspaceSource!.manifest.entries, digest: workspaceDigest(workspaceSource!.manifest.entries) }, tree, { runId, generation, operationId: record.operationId, revision: workspaceRevision });
              const files = tree.entries.filter(row => row.kind === 'file');
              const artifact = await receiveArtifact({ storage: storagePath, manifest: files.map(row => ({ ...row, type: 'file' })),
                limits: { files: EXECUTION_MAX_FILES, bytes: EXECUTION_MAX_BYTES, entries: EXECUTION_MAX_ENTRIES, fileBytes: EXECUTION_MAX_FILE },
                read: index => readWorkspaceEntry(files[index]!), signal: transfer.signal, budget: contentStore.budget });
              if ((await next()).kind !== 'exportEnd' || !(await iterator.next()).done) throw new Error('execution_export_incomplete');
              received = { ...artifact, runId, generation, commands, workspace: tree, delivery };
            } else received = await timed(receiveGuestExport({ runId, generation, storage: storagePath, stream: exportStream(), signal: transfer.signal }), 60_000);
            const exit = await timed(closed, 15_000);
            stopState = evidence();
            if (terminal) return terminal;
            if (exit.code !== 0) throw new Error('execution_helper_failed');
            if (stopState !== 'stopped') throw new Error('execution_stop_unconfirmed');
            if (contentStore && received.workspace?.[workspaceReference]) {
              const reference = received.workspace[workspaceReference]! as WorkspaceReference;
              received.contentReference = await contentStore.grant(reference, { kind: 'candidate', id: record.operationId, generation });
              pendingCandidateReference = received.contentReference;
              received.workspace = await contentStore.load(received.contentReference);
              await contentStore.release(reference, true);
            }
            const artifact = await freezeGuestExport({ ...received, commands }, async () => {
              transfer.signal.throwIfAborted(); return { runId, generation, state: stopState };
            }, contentStore?.budget);
            frozen = artifact;
            if (terminal || transfer.signal.aborted) {
              await discardFrozen();
              return terminal ?? terminate('cancelled', new Error('execution_cancelled'));
            }
            record.status = 'completed'; state = 'completed';
            await persist({ candidate: artifact.storagePath });
            if (terminal || transfer.signal.aborted) {
              await discardFrozen();
              return terminal ?? terminate('cancelled', new Error('execution_cancelled'));
            }
            if (sessionReference) { await contentStore!.release(sessionReference, true); sessionReference = undefined; }
            cleanup();
            const result: InteractiveTerminal = { runId, generation, storagePath, status: 'completed', stop: stopState, artifact };
            terminal = Promise.resolve(result); return result;
          } catch (error) {
            try { await discardFrozen(); }
            catch (cleanupError) {
              return terminate('failed', new AggregateError([error, cleanupError], 'execution_candidate_cleanup_failed'));
            }
            return terminate(options.signal?.aborted ? 'cancelled' : 'failed', error instanceof Error ? error : new Error('execution_close_failed'));
          }
        });
        return closing;
      },
      cancel() { return terminate('cancelled', new Error('execution_cancelled')); },
    };
  } catch (error) {
    if (spawned) throw error;
    if (preflightContent) await preflightContent.store.release(preflightContent.reference, true);
    const cause = executionNotStartedError(error);
    if (recordNotStarted) {
      try { await recordNotStarted(cause); }
      catch (receiptError) { throw executionNotStartedError(new AggregateError([cause, receiptError], 'execution_start_receipt_failed')); }
    }
    throw cause;
  }
}
