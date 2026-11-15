import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { buildCodingChangeSet, type CodingChangeSet } from './change-set.js';
import { snapshotOmission, type WorkspaceSnapshot } from './workspace-snapshot.js';
import { validatePublicResourceGrants } from './public-source-resource.js';
import type { InteractiveTerminal } from '../execution/interactive-session.js';
import { EXECUTION_MAX_BYTES, EXECUTION_MAX_ENTRIES, EXECUTION_MAX_EXPORT_FRAME, EXECUTION_MAX_FILE, EXECUTION_MAX_FILES } from '../execution/limits.js';

export interface CodingApplyFileResult {
  path: string; kind: 'added' | 'modified' | 'deleted';
  state: 'pending' | 'intent' | 'applied' | 'unapplied' | 'conflict' | 'unknown';
  error?: string; backup?: string; baselineBackup?: string; stage?: string;
}
export interface CodingApplyReceipt {
  operationId: string; fingerprint: string; revision: string;
  status: 'applied' | 'partial' | 'conflict' | 'unknown';
  files: CodingApplyFileResult[]; error?: string;
  directories?: { path: string; state: string; stage: string }[];
  /** Host-private recovery directory, never a model-chosen destination. */
  storagePath: string;
}
interface ApplyOwner {
  /** Trusted, bundled native helper; never a model-supplied executable. */
  helperPath: string;
  /** Trusted private host storage outside the source directory. */
  storage: string;
  /** Host-held binding. Its persisted manifest is re-read and checked. */
  snapshot: WorkspaceSnapshot;
  operationId: string;
  signal?: AbortSignal;
  /** Only a helper compiled with DEEPFIELD_APPLY_TESTING honors these barriers. */
  testing?: {
    pause: { phase: 'preflight' | 'before_commit' | 'after_commit'; index?: number };
    checkpoint(event: { phase: string; index?: number }, control: { resume(): void; crash(): void }): void | Promise<void>;
  };
}
export interface ApplyFrozenCodingChangesOptions extends ApplyOwner { changeSet: CodingChangeSet }
export interface ReconcileCodingApplyOptions extends ApplyOwner { revision: string; taskId: string; generation: string }

const MAX_FILE = EXECUTION_MAX_FILE;
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const hashPattern = /^[a-f0-9]{64}$/u;
function record(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('apply_invalid_record');
  return value as Record<string, any>;
}
function safePath(path: unknown, protectedItems = true): asserts path is string {
  if (typeof path !== 'string' || !path || path.length > 4096 || /[\\\x00-\x1f\x7f:]/u.test(path) || path.split('/').length > 128 ||
    path.split('/').some(part => !part || part === '.' || part === '..' || Buffer.byteLength(part) > 255 || part.endsWith('.') || part.endsWith(' ') || part.startsWith('.deepfield-apply-') || (protectedItems && snapshotOmission(part)))) throw new Error('apply_unsafe_path');
}
function contains(parent: string, child: string) { const path = relative(parent, child); return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)); }
async function bytes(path: string, maximum: number, expected?: { sha256: string; bytes: number; immutable?: boolean }) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size > maximum || (expected?.immutable && (before.mode & 0o222))) throw new Error('apply_object_changed');
    const data = Buffer.alloc(before.size + 1); let offset = 0;
    while (offset < data.length) { const next = await file.read(data, offset, data.length - offset, null); if (!next.bytesRead) break; offset += next.bytesRead; }
    const after = await file.stat();
    if (offset !== before.size || before.ino !== after.ino || before.dev !== after.dev || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || after.nlink !== 1) throw new Error('apply_object_changed');
    const result = data.subarray(0, offset);
    if (expected && (offset !== expected.bytes || sha(result) !== expected.sha256)) throw new Error('apply_object_changed');
    return result;
  } finally { await file.close(); }
}
async function json(path: string, maximum: number) { return record(JSON.parse((await bytes(path, maximum)).toString('utf8'))); }
async function storedSnapshot(input: WorkspaceSnapshot): Promise<WorkspaceSnapshot> {
  const directory = await realpath(input.storagePath);
  if (directory !== input.storagePath || input.copyPath !== join(directory, 'work')) throw new Error('apply_binding_changed');
  const stored = await json(join(directory, 'manifest.json'), 32 * MAX_FILE);
  if (JSON.stringify(validatePublicResourceGrants(stored.publicResourceGrants)) !== JSON.stringify(validatePublicResourceGrants(input.publicResourceGrants))) throw new Error('apply_binding_changed');
  if (stored.version !== 1 || stored.id !== input.id || stored.storagePath !== input.storagePath || stored.copyPath !== input.copyPath ||
    stored.sourcePath !== input.sourcePath || stored.sourceIdentity?.device !== input.sourceIdentity.device || stored.sourceIdentity?.inode !== input.sourceIdentity.inode ||
    !Number.isSafeInteger(stored.sourceIdentity.device) || stored.sourceIdentity.device < 0 || !Number.isSafeInteger(stored.sourceIdentity.inode) || stored.sourceIdentity.inode < 0 || !Array.isArray(stored.files) || stored.files.length > 50_000) throw new Error('apply_binding_changed');
  const paths = new Set<string>();
  for (const value of stored.files) {
    const file = record(value); safePath(file.path, false);
    const key = file.path.normalize('NFC').toLowerCase();
    if (paths.has(key) || !hashPattern.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || !Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777) throw new Error('apply_invalid_baseline');
    paths.add(key);
  }
  return stored as WorkspaceSnapshot;
}
async function frozenTerminal(snapshot: WorkspaceSnapshot): Promise<InteractiveTerminal> {
  const stored = await json(join(snapshot.storagePath, 'execution-result.json'), EXECUTION_MAX_EXPORT_FRAME);
  const artifact = record(stored.artifact);
  if (stored.status !== 'completed' || stored.stop !== 'stopped' || artifact.runId !== stored.runId || artifact.generation !== stored.generation ||
    typeof stored.runId !== 'string' || typeof stored.generation !== 'string' || typeof artifact.storagePath !== 'string' || !basename(artifact.storagePath).startsWith('candidate-')) throw new Error('apply_candidate_not_frozen');
  const directory = await lstat(artifact.storagePath);
  if (!directory.isDirectory() || directory.isSymbolicLink() || (directory.mode & 0o222) || await realpath(artifact.storagePath) !== artifact.storagePath) throw new Error('apply_candidate_changed');
  const manifestBytes = await bytes(join(artifact.storagePath, 'manifest.json'), EXECUTION_MAX_EXPORT_FRAME);
  const manifest = record(JSON.parse(manifestBytes.toString('utf8')));
  const manifestInfo = await lstat(join(artifact.storagePath, 'manifest.json'));
  if ((manifestInfo.mode & 0o222) || manifest.version !== 1 || manifest.runId !== stored.runId || manifest.generation !== stored.generation ||
    JSON.stringify(manifest.files) !== JSON.stringify(artifact.files) || !Array.isArray(artifact.files) || artifact.files.length > EXECUTION_MAX_FILES) throw new Error('apply_candidate_changed');
  const seen = new Set<string>(); let total = 0;
  const entries = new Set<string>();
  for (const [index, item] of artifact.files.entries()) {
    const file = record(item); safePath(file.path, false);
    const key = file.path.normalize('NFC').toLowerCase();
    if (seen.has(key) || file.object !== String(index) || !hashPattern.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || file.bytes > MAX_FILE || (total += file.bytes) > EXECUTION_MAX_BYTES) throw new Error('apply_candidate_changed');
    const parts = file.path.split('/');
    for (let index = 1; index <= parts.length; index++) {
      entries.add(parts.slice(0, index).join('/').normalize('NFC').toLowerCase());
      if (entries.size > EXECUTION_MAX_ENTRIES) throw new Error('apply_candidate_changed');
    }
    seen.add(key);
    await bytes(join(artifact.storagePath, file.object), MAX_FILE, { ...file, immutable: true } as { sha256: string; bytes: number; immutable: true });
  }
  const after = await lstat(artifact.storagePath);
  if (after.dev !== directory.dev || after.ino !== directory.ino || after.mtimeMs !== directory.mtimeMs || after.ctimeMs !== directory.ctimeMs) throw new Error('apply_candidate_changed');
  return stored as InteractiveTerminal;
}
function fingerprint(snapshot: WorkspaceSnapshot, value: { taskId: string; generation: string; revision: string }) {
  if (!hashPattern.test(value.revision) || !value.taskId || !value.generation) throw new Error('apply_invalid_revision');
  return sha(JSON.stringify({ snapshotId: snapshot.id, source: snapshot.sourcePath, identity: { device: snapshot.sourceIdentity.device, inode: snapshot.sourceIdentity.inode }, taskId: value.taskId, generation: value.generation, revision: value.revision }));
}
async function owner(options: ApplyOwner, revision: string, taskId: string, generation: string) {
  options.signal?.throwIfAborted();
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(options.operationId)) throw new Error('apply_invalid_operation');
  const snapshot = await storedSnapshot(structuredClone(options.snapshot));
  const storage = await realpath(options.storage);
  if (contains(snapshot.sourcePath, storage) || contains(storage, snapshot.sourcePath)) throw new Error('apply_storage_overlap');
  const storagePath = join(storage, `source-${sha(JSON.stringify({ device: snapshot.sourceIdentity.device, inode: snapshot.sourceIdentity.inode }))}`);
  await mkdir(storagePath, { recursive: true, mode: 0o700 });
  return { snapshot, storagePath, request: { version: 1, operationId: options.operationId, fingerprint: fingerprint(snapshot, { revision, taskId, generation }), revision,
    sourcePath: snapshot.sourcePath, sourceDevice: snapshot.sourceIdentity.device, sourceInode: snapshot.sourceIdentity.inode } };
}
async function native(options: ApplyOwner, storagePath: string, request: object): Promise<CodingApplyReceipt | undefined> {
  options.signal?.throwIfAborted();
  const input = JSON.stringify({ ...request, storagePath, ...(options.testing ? { testPause: options.testing.pause } : {}) });
  if (Buffer.byteLength(input) > 16 * MAX_FILE) throw new Error('apply_request_limit');
  const child = spawn(options.helperPath, [], { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = ''; let diagnostic = ''; let totalOutput = 0; let failure: Error | undefined; let result: Record<string, any> | undefined;
  let callbacks: Promise<unknown> = Promise.resolve();
  let forced: ReturnType<typeof setTimeout> | undefined;
  let abandoned: ReturnType<typeof setTimeout> | undefined;
  let releaseClosed: ((code: number | null) => void) | undefined;
  const abort = () => {
    failure ??= new Error('apply_interrupted'); child.kill('SIGTERM');
    forced ??= setTimeout(() => child.kill('SIGKILL'), 5000);
    abandoned ??= setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); child.stdin.destroy(); releaseClosed?.(null); }, 10_000);
  };
  const timer = setTimeout(abort, 60_000);
  options.signal?.addEventListener('abort', abort, { once: true });
  child.stdin.on('error', error => { failure ??= error; child.kill('SIGTERM'); });
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
    if ((totalOutput += chunk.length) > 4 * MAX_FILE) { failure = new Error('apply_reply_limit'); abort(); return; }
    let end: number;
    while ((end = output.indexOf('\n')) >= 0) {
      const line = output.slice(0, end); output = output.slice(end + 1);
      try {
        const frame = record(JSON.parse(line));
        if (frame.kind === 'checkpoint' && options.testing) callbacks = callbacks.then(() => options.testing!.checkpoint(frame as { phase: string; index?: number }, { resume: () => { child.stdin.write('continue\n'); }, crash: () => { child.kill('SIGKILL'); } })).catch(error => { failure = error instanceof Error ? error : new Error('apply_test_hook'); child.kill('SIGKILL'); });
        else if (frame.kind === 'result') result = frame;
        else if (frame.error) failure = new Error(String(frame.error));
      } catch { failure = new Error('apply_invalid_reply'); child.kill('SIGTERM'); }
    }
  });
  child.stderr.on('data', (chunk: Buffer) => { diagnostic += chunk.toString('utf8'); if (diagnostic.length > 65536) { failure = new Error('apply_diagnostic_limit'); child.kill('SIGTERM'); } });
  try {
    const closed = new Promise<number | null>((done, reject) => { releaseClosed = done; child.once('error', reject); child.once('close', done); });
    if (options.signal?.aborted) abort();
    child.stdin.write(input + '\n');
    const code = await closed; await callbacks;
    if (result?.status === 'not_found' && code === 0) return undefined;
    if (result && code === 0 && result.operationId === (request as { operationId: string }).operationId && result.fingerprint === (request as { fingerprint: string }).fingerprint && ['applied', 'partial', 'conflict', 'unknown'].includes(result.status) && Array.isArray(result.files)) {
      return { ...result, storagePath } as CodingApplyReceipt;
    }
    if (failure && !options.signal?.aborted) throw failure;
    // A lost owner/result is unknown; recovery is a separate inspect operation.
    return { operationId: (request as any).operationId, fingerprint: (request as any).fingerprint, revision: (request as any).revision, storagePath, status: 'unknown', files: [], error: 'apply_interrupted' };
  } finally { clearTimeout(timer); if (forced) clearTimeout(forced); if (abandoned) clearTimeout(abandoned); options.signal?.removeEventListener('abort', abort); child.stdin.destroy(); }
}

/** Only persisted host baseline + frozen candidate objects determine write bytes.
 * The supplied review binds identity/revision; its before/after prose is ignored. */
export async function applyFrozenCodingChanges(options: ApplyFrozenCodingChangesOptions): Promise<CodingApplyReceipt> {
  const approved = structuredClone(options.changeSet);
  const selected = await owner(options, approved.revision, approved.taskId, approved.generation);
  const previous = await native(options, selected.storagePath, { ...selected.request, action: 'inspect' });
  if (previous) return previous;
  const terminal = await frozenTerminal(selected.snapshot);
  const actual = await buildCodingChangeSet(selected.snapshot, terminal);
  const summaries = (set: CodingChangeSet) => set.changes.map(({ path, kind, beforeHash, afterHash }) => ({ path, kind, beforeHash, afterHash }));
  if (actual.taskId !== approved.taskId || actual.generation !== approved.generation || actual.revision !== approved.revision || JSON.stringify(summaries(actual)) !== JSON.stringify(summaries(approved))) throw new Error('apply_review_changed');
  if (actual.changes.length > 100) throw new Error('apply_change_limit');
  const baseline = new Map(selected.snapshot.files.map(file => [file.path, file]));
  const candidate = new Map(terminal.artifact!.files.map(file => [file.path, file]));
  const changes = [];
  for (const change of actual.changes) {
    safePath(change.path);
    const next = candidate.get(change.path);
    const data = next ? await bytes(join(terminal.artifact!.storagePath, next.object), MAX_FILE, { ...next, immutable: true }) : undefined;
    changes.push({ path: change.path, kind: change.kind, beforeHash: change.beforeHash, afterHash: change.afterHash,
      beforeBytes: baseline.get(change.path)?.bytes ?? 0, mode: baseline.get(change.path)?.mode ?? 0o644, afterBase64: data?.toString('base64') ?? null });
  }
  return (await native(options, selected.storagePath, { ...selected.request, action: 'apply', changes }))!;
}

/** Reconcile never repeats a write, delete or rollback. Unknown bytes stay kept. */
export async function reconcileCodingApply(options: ReconcileCodingApplyOptions): Promise<CodingApplyReceipt | undefined> {
  const selected = await owner(options, options.revision, options.taskId, options.generation);
  return native(options, selected.storagePath, { ...selected.request, action: 'inspect' });
}
