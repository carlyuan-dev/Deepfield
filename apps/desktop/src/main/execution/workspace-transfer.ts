import { EXECUTION_MAX_BYTES, EXECUTION_MAX_ENTRIES } from './limits.js';
import type { WorkspaceContentStore, WorkspaceOwner } from './workspace-content-store.js';
import { createHash, randomUUID } from 'node:crypto';
import { workspaceEntryDigestRow, readWorkspaceEntry, validateWorkspaceCheckpoint, validateWorkspaceMetadata, workspaceDigest, type WorkspaceCheckpoint, type WorkspaceEntry } from './workspace-checkpoint.js';

export const WORKSPACE_PROTOCOL = 2;
export const WORKSPACE_CHUNK_BYTES = 256 * 1024;
export const WORKSPACE_FRAME_BYTES = 1024 * 1024;
export const WORKSPACE_MANIFEST_BYTES = 16 * 1024 * 1024;
const PAGE_BYTES = 512 * 1024;
export interface WorkspaceManifest { version: 2; revision: number; digest: string; entries: WorkspaceEntry[] }
/** Trusted host source. It supplies content, never model-selected host paths. */
export interface WorkspaceSource { manifest: WorkspaceManifest; read(index: number): AsyncIterable<Uint8Array> }
export interface WorkspaceChannel { send(frame: Record<string, unknown>): Promise<void>; next(): Promise<Record<string, unknown>> }
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function createWorkspaceManifest(entries: WorkspaceEntry[], revision = 0): WorkspaceManifest {
  if (Buffer.byteLength(JSON.stringify(entries)) > WORKSPACE_MANIFEST_BYTES) throw new Error('workspace_manifest_limit');
  const checked = validateWorkspaceMetadata({ revision, entries, digest: workspaceDigest(entries) });
  const sorted = checked.entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const digest = hash(JSON.stringify(['workspace-v2', sorted.map(workspaceEntryDigestRow)]));
  // Content readers index this canonical order, not the caller's unsorted rows.
  return { version: 2, revision, digest, entries: sorted };
}

/** Acknowledged bounded frames also provide backpressure across the native VM bridge.
 * Publishing is receiver-owned and happens only after all content hashes match. */
export async function sendWorkspace(source: WorkspaceSource, channel: WorkspaceChannel, identity: { runId: string; generation: string }, signal: AbortSignal, operation?: { operationId: string; reuse?: boolean }) {
  signal.throwIfAborted();
  const manifest = createWorkspaceManifest(source.manifest.entries, source.manifest.revision);
  if (source.manifest.version !== WORKSPACE_PROTOCOL || manifest.digest !== source.manifest.digest ||
    manifest.entries.some((row, index) => row.path !== source.manifest.entries[index]?.path)) throw new Error('workspace_manifest_changed');
  const transferId = randomUUID();
  const progress = async <T>(pending: Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      return await Promise.race([pending, new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason ?? new Error('workspace_transfer_cancelled'));
        signal.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => reject(new Error('workspace_transfer_stalled')), 30_000);
        if (signal.aborted) abort();
      })]);
    } finally { if (timer) clearTimeout(timer); if (abort) signal.removeEventListener('abort', abort); }
  };
  const send = async (kind: string, values: Record<string, unknown> = {}) => {
    signal.throwIfAborted();
    const frame = { version: WORKSPACE_PROTOCOL, ...identity, ...(operation ? { operationId: operation.operationId } : {}), transferId, kind, ...values };
    if (Buffer.byteLength(JSON.stringify(frame)) + 1 > WORKSPACE_FRAME_BYTES) throw new Error('workspace_frame_limit');
    await progress(channel.send(frame)); signal.throwIfAborted();
  };
  const next = async () => {
    signal.throwIfAborted();
    const frame = await progress(channel.next()); signal.throwIfAborted();
    if (frame.runId !== identity.runId || frame.generation !== identity.generation || frame.transferId !== transferId || (operation && frame.operationId !== operation.operationId)) throw new Error('workspace_transfer_reply');
    return frame;
  };
  const ack = async (step: string, offset: number, index?: number) => {
    const frame = await next();
    if (frame.kind !== 'workspaceAck' || frame.step !== step || frame.offset !== offset || (index !== undefined && frame.index !== index)) throw new Error('workspace_transfer_reply');
  };
  const entries = manifest.entries;
  await send('workspaceBegin', { revision: manifest.revision, digest: manifest.digest, entryCount: entries.length,
    totalBytes: entries.reduce((sum, row) => sum + row.bytes, 0), manifestBytes: Buffer.byteLength(JSON.stringify(entries)) });
  await ack('begin', 0);
  for (let offset = 0; offset < entries.length;) {
    const page: WorkspaceEntry[] = []; let size = 2;
    while (offset + page.length < entries.length && page.length < 256) {
      const row = entries[offset + page.length]!;
      const bytes = Buffer.byteLength(JSON.stringify(row)) + (page.length ? 1 : 0);
      if (size + bytes > PAGE_BYTES) break;
      page.push(row); size += bytes;
    }
    if (!page.length) throw new Error('workspace_manifest_limit');
    await send('workspaceManifest', { offset, entries: page }); offset += page.length; await ack('manifest', offset);
  }
  await send('workspaceManifestEnd');
  const served = new Set<number>();
  for (;;) {
    const request = await next();
    if (request.kind !== 'workspaceNeed') throw new Error('workspace_transfer_reply');
    if (request.done === true) break;
    const index = request.index;
    if (!Number.isSafeInteger(index) || typeof index !== 'number' || index < 0 || served.has(index) || entries[index]?.kind !== 'file') throw new Error('workspace_transfer_reply');
    const entry = entries[index]!; served.add(index);
    let offset = 0; const digest = createHash('sha256');
    const reader = source.read(index)[Symbol.asyncIterator]();
    let complete = false;
    try { for (;;) {
      const item = await progress(reader.next());
      if (item.done) { complete = true; break; }
      const part = item.value;
      signal.throwIfAborted();
      if (!(part instanceof Uint8Array) || part.byteLength > entry.bytes - offset) throw new Error('workspace_source_changed');
      for (let start = 0; start < part.byteLength; start += WORKSPACE_CHUNK_BYTES) {
        const chunk = Buffer.from(part.subarray(start, start + WORKSPACE_CHUNK_BYTES));
        digest.update(chunk);
        await send('workspaceChunk', { index, offset, data: chunk.toString('base64') }); offset += chunk.length;
        await ack('chunk', offset, index);
      }
    } } finally {
      // A blocked source must not delay cancellation of the VM owner. Closing
      // the iterator still releases its descriptor once its pending read settles.
      if (!complete) void reader.return?.().catch(() => {});
    }
    if (offset !== entry.bytes || digest.digest('hex') !== entry.sha256) throw new Error('workspace_source_changed');
    await send('workspaceFileEnd', { index }); await ack('file', offset, index);
  }
  // Stage one imports into an empty receiver: no content may be silently omitted.
  if (!operation?.reuse && served.size !== entries.filter(row => row.kind === 'file').length) throw new Error('workspace_transfer_incomplete');
  await send('workspaceEnd', { digest: manifest.digest });
  const accepted = await next();
  if (accepted.kind !== 'workspaceAccepted' || accepted.digest !== manifest.digest) throw new Error('workspace_transfer_reply');
}

/** Metadata-only adapter; symbols bind each row to its authorized content. */
export function checkpointWorkspaceSource(value: WorkspaceCheckpoint): WorkspaceSource {
  const checkpoint = validateWorkspaceCheckpoint(value);
  const readers = new Map(checkpoint.entries.map(row => [row.path, row]));
  const manifest = createWorkspaceManifest(checkpoint.entries.map(({ contentBase64: _body, ...row }) => row), checkpoint.revision);
  return { manifest, read(index) { const row = readers.get(manifest.entries[index]?.path ?? ''); if (!row) throw new Error('workspace_source_index'); return readWorkspaceEntry(row); } };
}

/** Reverse direction of the same acknowledged v2 transfer. A durable pending
 * owner pins the admitted manifest before any object can be written or reused. */
export async function receiveWorkspace(channel: WorkspaceChannel, identity: { runId: string; generation: string }, signal: AbortSignal,
  store: WorkspaceContentStore, owner: WorkspaceOwner, operationId: string, authorization = store.createAuthorization(identity)): Promise<WorkspaceCheckpoint> {
  store.assertAuthorization(authorization, identity);
  let transferId: string | undefined, count = 0, maximum = 1;
  async function progress<T>(value: Promise<T>): Promise<T> {
    signal.throwIfAborted(); let timer: ReturnType<typeof setTimeout> | undefined; let abort: (() => void) | undefined;
    try { return await Promise.race([value, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason ?? new Error('workspace_transfer_cancelled')); signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => reject(new Error('workspace_transfer_stalled')), 30_000); if (signal.aborted) abort();
    })]); } finally { if (timer) clearTimeout(timer); if (abort) signal.removeEventListener('abort', abort); }
  }
  const next = async () => {
    signal.throwIfAborted();
    const frame = await progress(channel.next()); signal.throwIfAborted();
    if (++count > maximum || frame.runId !== identity.runId || frame.generation !== identity.generation || frame.operationId !== operationId ||
      (transferId !== undefined && frame.transferId !== transferId) || Buffer.byteLength(JSON.stringify(frame)) + 1 > WORKSPACE_FRAME_BYTES) throw new Error('workspace_transfer_reply');
    return frame;
  };
  const send = (kind: string, values: Record<string, unknown> = {}) => {
    signal.throwIfAborted();
    return progress(channel.send({ version: 2, ...identity, operationId, transferId, kind, ...values }));
  };
  const ack = (step: string, offset: number, index?: number) => send('workspaceAck', { step, offset, ...(index !== undefined ? { index } : {}) });
  const begin = await next();
  if (begin.kind !== 'workspaceBegin' || typeof begin.transferId !== 'string' || !begin.transferId || begin.transferId.length > 128 ||
    !Number.isSafeInteger(begin.entryCount) || (begin.entryCount as number) < 0 || (begin.entryCount as number) > EXECUTION_MAX_ENTRIES ||
    !Number.isSafeInteger(begin.totalBytes) || (begin.totalBytes as number) < 0 || (begin.totalBytes as number) > EXECUTION_MAX_BYTES ||
    !Number.isSafeInteger(begin.manifestBytes) || (begin.manifestBytes as number) < 2 || (begin.manifestBytes as number) > WORKSPACE_MANIFEST_BYTES) throw new Error('workspace_manifest_limit');
  transferId = begin.transferId; maximum = 4 * (begin.entryCount as number) + Math.ceil((begin.totalBytes as number) / 65536) + 32;
  await ack('begin', 0);
  const entries: WorkspaceEntry[] = []; let size = 2;
  for (;;) {
    const frame = await next(); if (frame.kind === 'workspaceManifestEnd') break;
    if (frame.kind !== 'workspaceManifest' || frame.offset !== entries.length || !Array.isArray(frame.entries) || !frame.entries.length || frame.entries.length > 256 || entries.length + frame.entries.length > (begin.entryCount as number)) throw new Error('workspace_manifest_order');
    const bytes = Buffer.byteLength(JSON.stringify(frame.entries)); if (bytes > PAGE_BYTES) throw new Error('workspace_manifest_limit');
    size += bytes - 2 + (entries.length ? 1 : 0); if (size > (begin.manifestBytes as number)) throw new Error('workspace_manifest_limit');
    entries.push(...frame.entries as WorkspaceEntry[]); await ack('manifest', entries.length);
  }
  const manifest = createWorkspaceManifest(entries, begin.revision as number);
  if (manifest.digest !== begin.digest || entries.some((row, i) => row.path !== manifest.entries[i]?.path) || size !== begin.manifestBytes || entries.length !== begin.entryCount ||
    entries.reduce((sum, row) => sum + row.bytes, 0) !== begin.totalBytes) throw new Error('workspace_manifest_invalid');
  store.assertBaselineLinks(authorization, entries);
  const tree: WorkspaceCheckpoint = { revision: manifest.revision, digest: workspaceDigest(entries), entries };
  const hold = await store.hold(tree, { kind: 'transfer', id: transferId, generation: identity.generation });
  try {
    await store.withWriteReservation(entries.reduce((sum, entry) => sum + (entry.kind === 'file' ? entry.bytes : 0), 0), async put => {
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index]!; if (entry.kind !== 'file' || await store.hasAuthorized(authorization, entry)) continue;
        await send('workspaceNeed', { index });
        let offset = 0;
        await put(entry, (async function* () {
          for (;;) {
            const frame = await next(); if (frame.index !== index) throw new Error('workspace_file_order');
            if (frame.kind === 'workspaceFileEnd') return;
            if (frame.kind !== 'workspaceChunk' || frame.offset !== offset || typeof frame.data !== 'string' || frame.data.length > Math.ceil(WORKSPACE_CHUNK_BYTES / 3) * 4) throw new Error('workspace_chunk_invalid');
            const chunk = Buffer.from(frame.data, 'base64'); if (!chunk.length || chunk.length > WORKSPACE_CHUNK_BYTES || chunk.toString('base64') !== frame.data || chunk.length > entry.bytes - offset) throw new Error('workspace_chunk_invalid');
            offset += chunk.length; yield chunk; await ack('chunk', offset, index);
          }
        })());
        await ack('file', offset, index);
      }
    }, signal, authorization);
    await send('workspaceNeed', { done: true });
    const end = await next(); if (end.kind !== 'workspaceEnd' || end.digest !== manifest.digest) throw new Error('workspace_transfer_incomplete');
    const reference = await store.pin(tree, owner); const result = await store.load(reference);
    await send('workspaceAccepted', { digest: manifest.digest }); await store.release(hold, true);
    return result;
  } catch (error) { await store.release(hold, true); throw error; }
}
