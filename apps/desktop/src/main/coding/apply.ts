import { validateWorkspaceDelivery } from '../execution/workspace-delivery.js';
import { workspaceDigest } from '../execution/workspace-checkpoint.js';
import { snapshotWorkspaceSource } from './workspace-source.js';
import { WORKSPACE_ARTIFACT_METADATA_BYTES } from '../execution/workspace-metadata-limits.js';
import { contentPage, fileContent, APPLY_FILE_BYTES } from './file-content.js';
import { createWorkspaceBudget, WorkspaceContentStore, type WorkspaceReference } from '../execution/workspace-content-store.js';
import { validateWorkspaceMetadata } from '../execution/workspace-checkpoint.js';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { buildCodingChangeSet, type CodingChangeSet } from './change-set.js';
import { snapshotOmission, type WorkspaceSnapshot } from './workspace-snapshot.js';
import { validatePublicResourceGrants } from './public-source-resource.js';
import type { InteractiveTerminal } from '../execution/interactive-session.js';
import { EXECUTION_MAX_BYTES, EXECUTION_MAX_ENTRIES, EXECUTION_MAX_FILE, EXECUTION_MAX_FILES } from '../execution/limits.js';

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

const MAX_FILE = APPLY_FILE_BYTES;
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
  const stored = await json(join(directory, 'manifest.json'), 32 * 1024 * 1024);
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
  if (JSON.stringify(stored.links ?? []) !== JSON.stringify(input.links ?? [])) throw new Error('apply_binding_changed');
  snapshotWorkspaceSource(stored as WorkspaceSnapshot, new AbortController().signal);
  return stored as WorkspaceSnapshot;
}
async function frozenTerminal(snapshot: WorkspaceSnapshot, verifyBodies = true): Promise<InteractiveTerminal> {
  const stored = await json(join(snapshot.storagePath, 'execution-result.json'), WORKSPACE_ARTIFACT_METADATA_BYTES);
  const artifact = record(stored.artifact);
  if (stored.status !== 'completed' || stored.stop !== 'stopped' || artifact.runId !== stored.runId || artifact.generation !== stored.generation ||
    typeof stored.runId !== 'string' || typeof stored.generation !== 'string' || typeof artifact.storagePath !== 'string' || !basename(artifact.storagePath).startsWith('candidate-')) throw new Error('apply_candidate_not_frozen');
  const directory = await lstat(artifact.storagePath);
  if (!directory.isDirectory() || directory.isSymbolicLink() || (directory.mode & 0o222) || await realpath(artifact.storagePath) !== artifact.storagePath) throw new Error('apply_candidate_changed');
  const manifestBytes = await bytes(join(artifact.storagePath, 'manifest.json'), WORKSPACE_ARTIFACT_METADATA_BYTES);
  const manifest = record(JSON.parse(manifestBytes.toString('utf8')));
  const manifestInfo = await lstat(join(artifact.storagePath, 'manifest.json'));
  if ((manifestInfo.mode & 0o222) || ![1, 2].includes(manifest.version) || manifest.runId !== stored.runId || manifest.generation !== stored.generation ||
    JSON.stringify(manifest.files) !== JSON.stringify(artifact.files) || !Array.isArray(artifact.files) || artifact.files.length > (manifest.version === 2 ? EXECUTION_MAX_FILES : 1000)) throw new Error('apply_candidate_changed');
  if (manifest.version === 2) {
    const tree = validateWorkspaceMetadata(manifest.workspace);
    if (JSON.stringify(manifest.workspace) !== JSON.stringify(artifact.workspace) || JSON.stringify(manifest.contentReference) !== JSON.stringify(artifact.contentReference)) throw new Error('apply_candidate_changed');
    if (JSON.stringify(manifest.delivery) !== JSON.stringify(artifact.delivery)) throw new Error('apply_candidate_changed');
    if (artifact.delivery) {
      const initial = snapshotWorkspaceSource(snapshot, new AbortController().signal).manifest;
      validateWorkspaceDelivery(manifest.delivery, { revision: initial.revision, entries: initial.entries, digest: workspaceDigest(initial.entries) }, tree, { runId: stored.runId, generation: stored.generation });
    }
    const rows = tree.entries.filter(row => row.kind === 'file');
    if (rows.length !== artifact.files.length || rows.some(row => !artifact.files.some((file: any) => file.path === row.path && file.bytes === row.bytes && file.sha256 === row.sha256))) throw new Error('apply_candidate_changed');
  }
  if (manifest.version !== 2 && (manifest.delivery !== undefined || artifact.delivery !== undefined)) throw new Error('apply_candidate_changed');
  const seen = new Set<string>(); let total = 0;
  const entries = new Set<string>();
  for (const [index, item] of artifact.files.entries()) {
    const file = record(item); safePath(file.path, false);
    const key = file.path.normalize('NFC').toLowerCase();
    if (seen.has(key) || file.object !== String(index) || !hashPattern.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 0 ||
      file.bytes > (manifest.version === 2 ? MAX_FILE : 1024 * 1024) || (total += file.bytes) > (manifest.version === 2 ? EXECUTION_MAX_BYTES : 8 * 1024 * 1024)) throw new Error('apply_candidate_changed');
    const parts = file.path.split('/');
    for (let index = 1; index <= parts.length; index++) {
      entries.add(parts.slice(0, index).join('/').normalize('NFC').toLowerCase());
      if (entries.size > (manifest.version === 2 ? EXECUTION_MAX_ENTRIES : 8192)) throw new Error('apply_candidate_changed');
    }
    seen.add(key);
    if (verifyBodies) {
      try { for await (const _chunk of fileContent(join(artifact.storagePath, file.object), { bytes: file.bytes, sha256: file.sha256, immutable: true })) { /* complete identity verification */ } }
      catch (error) { throw new Error('apply_object_changed', { cause: error }); }
    }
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
  const groupStorage = join(snapshot.storagePath, 'apply');
  await createWorkspaceBudget(snapshot.storagePath).mutate(() => mkdir(groupStorage, { recursive: true, mode: 0o700 }));
  return { snapshot, storagePath, groupStorage, request: { version: 1, operationId: options.operationId, fingerprint: fingerprint(snapshot, { revision, taskId, generation }), revision,
    sourcePath: snapshot.sourcePath, sourceDevice: snapshot.sourceIdentity.device, sourceInode: snapshot.sourceIdentity.inode, baselineLinks: snapshot.links ?? [] } };
}
async function native(options: ApplyOwner, storagePath: string, request: object, streams?: { index: number; path: string; bytes: number; sha256: string }[]): Promise<CodingApplyReceipt | undefined> {
  options.signal?.throwIfAborted();
  const input = JSON.stringify({ ...request, storagePath, ...(options.testing ? { testPause: options.testing.pause } : {}) });
  if (Buffer.byteLength(input) > 1024 * 1024) throw new Error('apply_request_limit');
  const child = spawn(options.helperPath, [], { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = ''; let diagnostic = ''; let totalOutput = 0; let failure: Error | undefined; let result: Record<string, any> | undefined;
  let callbacks: Promise<unknown> = Promise.resolve();
  const frames: Record<string, any>[] = [];
  let waiting: { resolve(frame: Record<string, any>): void; reject(error: Error): void } | undefined;
  let processClosed = false;
  const nextFrame = () => frames.length ? Promise.resolve(frames.shift()!) : processClosed ? Promise.reject(new Error('apply_owner_lost')) : new Promise<Record<string, any>>((resolve, reject) => { waiting = { resolve, reject }; });
  const writeFrame = (frame: object) => new Promise<void>((resolve, reject) => child.stdin.write(JSON.stringify(frame) + '\n', error => error ? reject(error) : resolve()));
  let forced: ReturnType<typeof setTimeout> | undefined;
  let abandoned: ReturnType<typeof setTimeout> | undefined;
  let releaseClosed: ((code: number | null) => void) | undefined;
  const abort = () => {
    failure ??= new Error('apply_interrupted'); child.kill('SIGTERM');
    forced ??= setTimeout(() => child.kill('SIGKILL'), 5000);
    abandoned ??= setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); child.stdin.destroy(); releaseClosed?.(null); }, 10_000);
  };
  const timer = setTimeout(abort, 5 * 60_000);
  options.signal?.addEventListener('abort', abort, { once: true });
  child.stdin.on('error', error => { failure ??= error; child.kill('SIGTERM'); });
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
    if ((totalOutput += chunk.length) > 4 * 1024 * 1024) { failure = new Error('apply_reply_limit'); abort(); return; }
    let end: number;
    while ((end = output.indexOf('\n')) >= 0) {
      const line = output.slice(0, end); output = output.slice(end + 1);
      try {
        const frame = record(JSON.parse(line));
        if (['streamReady', 'streamAck', 'streamFile'].includes(frame.kind)) {
          if (waiting) { const current = waiting; waiting = undefined; current.resolve(frame); }
          else { frames.push(frame); if (frames.length > 1) throw new Error('apply_stream_reply'); }
        } else if (frame.kind === 'checkpoint' && options.testing) callbacks = callbacks.then(() => options.testing!.checkpoint(frame as { phase: string; index?: number }, { resume: () => { child.stdin.write('continue\n'); }, crash: () => { child.kill('SIGKILL'); } })).catch(error => { failure = error instanceof Error ? error : new Error('apply_test_hook'); child.kill('SIGKILL'); });
        else if (frame.kind === 'result') result = frame;
        else if (frame.error) failure = new Error(String(frame.error));
      } catch { failure = new Error('apply_invalid_reply'); child.kill('SIGTERM'); }
    }
  });
  child.stderr.on('data', (chunk: Buffer) => { diagnostic += chunk.toString('utf8'); if (diagnostic.length > 65536) { failure = new Error('apply_diagnostic_limit'); child.kill('SIGTERM'); } });
  try {
    const closed = new Promise<number | null>((done, reject) => { releaseClosed = done; child.once('error', reject); child.once('close', code => { processClosed = true; waiting?.reject(new Error('apply_owner_lost')); waiting = undefined; done(code); }); });
    if (options.signal?.aborted) abort();
    child.stdin.write(input + '\n');
    const sending = streams ? (async () => {
      if ((await nextFrame()).kind !== 'streamReady') throw new Error('apply_stream_reply');
      for (const entry of streams) {
        let offset = 0;
        for await (const chunk of fileContent(entry.path, { ...entry, immutable: true })) {
          await writeFrame({ kind: 'content', index: entry.index, offset, data: chunk.toString('base64') });
          offset += chunk.length;
          const ack = await nextFrame();
          if (ack.kind !== 'streamAck' || ack.index !== entry.index || ack.offset !== offset) throw new Error('apply_stream_reply');
        }
        await writeFrame({ kind: 'contentEnd', index: entry.index });
        const ack = await nextFrame();
        if (ack.kind !== 'streamFile' || ack.index !== entry.index || ack.bytes !== offset) throw new Error('apply_stream_reply');
      }
      await writeFrame({ kind: 'contentComplete' });
    })().catch(error => { failure ??= error instanceof Error ? error : new Error('apply_stream_failed'); if (!processClosed) abort(); }) : Promise.resolve();
    const code = await closed; await sending; await callbacks;
    if (result?.status === 'not_found' && code === 0) return undefined;
    if (result && code === 0 && result.operationId === (request as { operationId: string }).operationId && result.fingerprint === (request as { fingerprint: string }).fingerprint && ['applied', 'partial', 'conflict', 'unknown'].includes(result.status) && Array.isArray(result.files)) {
      return { ...result, storagePath } as CodingApplyReceipt;
    }
    if (failure && !options.signal?.aborted) throw failure;
    // A lost owner/result is unknown; recovery is a separate inspect operation.
    return { operationId: (request as any).operationId, fingerprint: (request as any).fingerprint, revision: (request as any).revision, storagePath, status: 'unknown', files: [], error: 'apply_interrupted' };
  } finally { clearTimeout(timer); if (forced) clearTimeout(forced); if (abandoned) clearTimeout(abandoned); options.signal?.removeEventListener('abort', abort); child.stdin.destroy(); }
}

async function settleApplyOwner(snapshot: WorkspaceSnapshot, operationId: string, generation: string, result: CodingApplyReceipt | undefined) {
  if (!result || result.status === 'unknown') return;
  try { await lstat(join(snapshot.storagePath, 'workspace-content/references')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  const store = new WorkspaceContentStore(snapshot.storagePath); await store.initialize();
  await store.releaseOwner({ kind: 'apply', id: operationId, generation }, true);
}
async function inspectGroup(options: ApplyOwner, selected: Awaited<ReturnType<typeof owner>>) {
  const budget = createWorkspaceBudget(selected.snapshot.storagePath);
  const release = await budget.reserve(16 * 1024 * 1024);
  try { return await budget.mutate(() => native(options, selected.groupStorage, { ...selected.request, version: 2, coordinationPath: selected.storagePath, action: 'inspect' })); }
  finally { release(); }
}

/** Only persisted host baseline + frozen candidate objects determine write bytes.
 * The supplied review binds identity/revision; its before/after prose is ignored. */
export async function applyFrozenCodingChanges(options: ApplyFrozenCodingChangesOptions): Promise<CodingApplyReceipt> {
  const approved = structuredClone(options.changeSet);
  if (approved.changes.length === 0) throw new Error('apply_no_source_changes');
  const selected = await owner(options, approved.revision, approved.taskId, approved.generation);
  const previous = await native(options, selected.storagePath, { ...selected.request, action: 'inspect' });
  if (previous) return previous;
  const existing = await inspectGroup(options, selected);
  if (existing) { await settleApplyOwner(selected.snapshot, options.operationId, approved.generation, existing); return existing; }
  const terminal = await frozenTerminal(selected.snapshot);
  const actual = await buildCodingChangeSet(selected.snapshot, terminal, { legacyRevision: approved.formatVersion !== 2 });
  const summaries = (set: CodingChangeSet) => set.changes.map(({ path, kind, beforeHash, afterHash }) => ({ path, kind, beforeHash, afterHash }));
  if (actual.taskId !== approved.taskId || actual.generation !== approved.generation || actual.revision !== approved.revision || JSON.stringify(summaries(actual)) !== JSON.stringify(summaries(approved))) throw new Error('apply_review_changed');
  if (actual.changes.length > 100) throw new Error('apply_change_limit');
  const baseline = new Map(selected.snapshot.files.map(file => [file.path, file]));
  const candidate = new Map(terminal.artifact!.files.map(file => [file.path, file]));
  const changes: { path: string; kind: string; beforeHash: string | null; afterHash: string | null; beforeBytes: number; afterBytes: number; mode: number; afterMode: number }[] = [], streams: { index: number; path: string; bytes: number; sha256: string }[] = [];
  let beforeBytes = 0, afterBytes = 0;
  for (const [index, change] of actual.changes.entries()) {
    safePath(change.path);
    const old = baseline.get(change.path), next = candidate.get(change.path);
    beforeBytes += old?.bytes ?? 0; afterBytes += next?.bytes ?? 0;
    changes.push({ path: change.path, kind: change.kind, beforeHash: change.beforeHash, afterHash: change.afterHash,
      beforeBytes: old?.bytes ?? 0, afterBytes: next?.bytes ?? 0, mode: old?.mode ?? 0o644, afterMode: change.afterMode ?? old?.mode ?? 0o644 });
    if (next) streams.push({ index, path: join(terminal.artifact!.storagePath, next.object), bytes: next.bytes, sha256: next.sha256 });
  }
  const store = new WorkspaceContentStore(selected.snapshot.storagePath);
  let applyReference: WorkspaceReference | undefined;
  const reference = terminal.artifact!.contentReference;
  const budget = createWorkspaceBudget(selected.snapshot.storagePath);
  const release = await budget.reserve(Math.max(beforeBytes + afterBytes, 2 * beforeBytes) + 16 * 1024 * 1024);
  try {
    if (reference) { await store.initialize(); applyReference = await store.grant(reference, { kind: 'apply', id: options.operationId, generation: actual.generation }); }
    // This group is already stopped. Keep native namespace writes exclusive
    // with quota sampling while other task groups remain independent.
    const result = (await budget.mutate(() => native(options, selected.groupStorage, { ...selected.request, version: 2, coordinationPath: selected.storagePath, action: 'apply', changes }, streams)))!;
    if (applyReference && result.status !== 'unknown') await store.release(applyReference, true);
    return result;
  } finally { release(); }

}

/** Reconcile never repeats a write, delete or rollback. Unknown bytes stay kept. */
export async function reconcileCodingApply(options: ReconcileCodingApplyOptions): Promise<CodingApplyReceipt | undefined> {
  const selected = await owner(options, options.revision, options.taskId, options.generation);
  const previous = await native(options, selected.storagePath, { ...selected.request, action: 'inspect' });
  if (previous) return previous;
  const result = await inspectGroup(options, selected);
  await settleApplyOwner(selected.snapshot, options.operationId, options.generation, result);
  return result;
}

/** Review reads bind the persisted candidate and the complete file hash, not an
 * arbitrary host path or the possibly truncated preview stored in old records. */
export async function readFrozenChangePage(snapshot: WorkspaceSnapshot, review: CodingChangeSet, path: string, side: 'before' | 'after', offset: number) {
  const change = review.changes.find(row => row.path === path);
  if (!change) throw new Error('candidate_page_invalid');
  safePath(path);
  const baseline = await storedSnapshot(snapshot);
  let absolute: string, identity: { bytes: number; sha256: string; immutable?: boolean };
  if (side === 'before') {
    const row = baseline.files.find(row => row.path === path);
    if (!row || row.sha256 !== change.beforeHash) throw new Error('candidate_changed');
    absolute = join(baseline.copyPath, path); identity = row;
  } else {
    const frozen = await frozenTerminal(baseline, false);
    if (frozen.runId !== review.taskId || frozen.generation !== review.generation) throw new Error('candidate_changed');
    const row = frozen.artifact!.files.find(row => row.path === path);
    if (!row || row.sha256 !== change.afterHash) throw new Error('candidate_changed');
    absolute = join(frozen.artifact!.storagePath, row.object); identity = { ...row, immutable: true };
  }
  const page = await contentPage(absolute, identity, offset);
  if (page.binary) throw new Error('candidate_binary');
  return { text: page.text, bytes: page.bytes, offset: page.offset, ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}) };
}
