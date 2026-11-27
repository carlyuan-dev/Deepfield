import type { WorkspaceDeliveryReceipt } from './workspace-delivery.js';
import type { WorkspaceBudget, WorkspaceReference } from './workspace-content-store.js';
import type { WorkspaceCheckpoint } from './workspace-checkpoint.js';
import { constants } from 'node:fs';
import { chmod, open, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { receiveArtifact } from './receive-artifact.js';
import { EXECUTION_MAX_BYTES, EXECUTION_MAX_ENTRIES, EXECUTION_MAX_EXPORT_FRAME, EXECUTION_MAX_FILE, EXECUTION_MAX_FILES } from './limits.js';
import { WORKSPACE_MANIFEST_BYTES } from './workspace-transfer.js';

type Identity = { runId: string; generation: string };
type Frame = Record<string, unknown>;
export interface CommandResult { index: number; exitCode: number; timedOut: boolean; output: string; truncated: boolean }
type Received = Awaited<ReturnType<typeof receiveArtifact>> & Identity & { commands: CommandResult[]; workspace?: WorkspaceCheckpoint; delivery?: WorkspaceDeliveryReceipt; contentReference?: WorkspaceReference };
export type StopEvidence = Identity & { state: 'stopped' | 'unknown' };
// Covers 1000 manifest paths, including JSON control-character escaping.
const MAX_FRAME = EXECUTION_MAX_EXPORT_FRAME;

async function* decode(stream: AsyncIterable<Uint8Array>): AsyncGenerator<Frame> {
  let pending = Buffer.alloc(0);
  let count = 0;
  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array)) throw new Error('guest_frame_type');
    let offset = 0;
    while (offset < chunk.length) {
      const end = chunk.indexOf(10, offset);
      const next = end < 0 ? chunk.length : end;
      if (pending.length + next - offset > MAX_FRAME) throw new Error('guest_frame_limit');
      pending = Buffer.concat([pending, chunk.subarray(offset, next)]);
      if (end < 0) break;
      if (++count > 4 * EXECUTION_MAX_FILES + Math.ceil(EXECUTION_MAX_BYTES / 65536) + 32) throw new Error('guest_frame_count');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(pending);
      pending = Buffer.alloc(0);
      const value: unknown = JSON.parse(text);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('guest_frame_type');
      yield value as Frame;
      offset = end + 1;
    }
  }
  if (pending.length) throw new Error('guest_incomplete_frame');
}

/** Prototype protocol adapter. Transport owner supplies deadlines and terminates
 * its VM on any rejection. No guest frame can serve as host stop evidence. */
export async function receiveGuestExport(options: Identity & {
  storage: string; stream: AsyncIterable<Uint8Array>; signal?: AbortSignal; onReady?: () => void; budget?: WorkspaceBudget;
}): Promise<Received> {
  function mutate<T>(work: () => Promise<T>): Promise<T> { return options.budget ? options.budget.mutate(work) : work(); }
  const iterator = decode(options.stream)[Symbol.asyncIterator]();
  const next = async () => {
    options.signal?.throwIfAborted();
    const item = await iterator.next();
    if (item.done) throw new Error('guest_export_incomplete');
    if (item.value.runId !== options.runId || item.value.generation !== options.generation) throw new Error('guest_identity_mismatch');
    if (item.value.kind === 'error') throw new Error('guest_export_failed');
    return item.value;
  };
  let received: Awaited<ReturnType<typeof receiveArtifact>> | undefined;
  try {
    if ((await next()).kind !== 'ready') throw new Error('guest_protocol_order');
    options.onReady?.();
    let frame = await next();
    let commands = 0;
    const results: CommandResult[] = [];
    while (frame.kind === 'command') {
      if (frame.index !== commands++ || commands > 8 || typeof frame.output !== 'string' ||
        Buffer.byteLength(frame.output) > 3 * 64 * 1024 || typeof frame.timedOut !== 'boolean' ||
        typeof frame.truncated !== 'boolean' || !Number.isInteger(frame.exitCode)) throw new Error('guest_command_frame');
      results.push({ index: frame.index as number, exitCode: frame.exitCode as number, timedOut: frame.timedOut as boolean, output: frame.output as string, truncated: frame.truncated as boolean });
      frame = await next();
    }
    if (frame.kind !== 'quiescent') throw new Error('guest_quiescence_missing');
    const manifest = await next();
    let files = manifest.files;
    if (manifest.kind === 'manifestBegin') {
      if (manifest.protocol !== 2 || typeof manifest.count !== 'number' || !Number.isSafeInteger(manifest.count) || manifest.count < 0 || manifest.count > EXECUTION_MAX_FILES ||
        typeof manifest.totalBytes !== 'number' || !Number.isSafeInteger(manifest.totalBytes) || manifest.totalBytes < 0 || manifest.totalBytes > EXECUTION_MAX_BYTES ||
        typeof manifest.manifestBytes !== 'number' || !Number.isSafeInteger(manifest.manifestBytes) || manifest.manifestBytes < 2 || manifest.manifestBytes > WORKSPACE_MANIFEST_BYTES) throw new Error('guest_manifest_limit');
      const rows: Record<string, unknown>[] = []; let size = 2; let bytes = 0;
      for (;;) {
        const page = await next();
        if (page.kind === 'manifestEnd') break;
        if (page.kind !== 'manifestPage' || page.offset !== rows.length || !Array.isArray(page.files) || !page.files.length || page.files.length > 256 || rows.length + page.files.length > manifest.count) throw new Error('guest_manifest_order');
        const length = Buffer.byteLength(JSON.stringify(page.files));
        if (length > 512 * 1024) throw new Error('guest_manifest_limit');
        size += length - 2 + (rows.length ? 1 : 0);
        if (size > manifest.manifestBytes) throw new Error('guest_manifest_limit');
        for (const row of page.files) {
          if (!row || typeof row !== 'object' || !Number.isSafeInteger(row.bytes) || row.bytes < 0) throw new Error('guest_manifest_entry');
          bytes += row.bytes;
          if (bytes > manifest.totalBytes) throw new Error('guest_manifest_limit');
          rows.push(row);
        }
      }
      if (rows.length !== manifest.count || size !== manifest.manifestBytes || bytes !== manifest.totalBytes) throw new Error('guest_manifest_incomplete');
      files = rows;
    } else if (manifest.kind !== 'manifest') throw new Error('guest_protocol_order');
    received = await receiveArtifact({
      storage: options.storage, manifest: files, ...(options.budget ? { budget: options.budget } : {}),
      limits: manifest.kind === 'manifestBegin'
        ? { files: EXECUTION_MAX_FILES, bytes: EXECUTION_MAX_BYTES, entries: EXECUTION_MAX_ENTRIES, fileBytes: EXECUTION_MAX_FILE }
        : { files: 1000, bytes: 8 * 1024 * 1024, entries: 8192, fileBytes: 1024 * 1024 },
      ...(options.signal ? { signal: options.signal } : {}),
      read: async function* (index) {
        while (true) {
          const part = await next();
          if (part.index !== index) throw new Error('guest_file_order');
          if (part.kind === 'fileEnd') return;
          if (part.kind !== 'data' || typeof part.data !== 'string' || part.data.length > 87384 ||
            !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(part.data)) throw new Error('guest_data_frame');
          const bytes = Buffer.from(part.data, 'base64');
          if (bytes.toString('base64') !== part.data || bytes.length > 65536) throw new Error('guest_data_frame');
          yield bytes;
        }
      },
    });
    if ((await next()).kind !== 'exportEnd') throw new Error('guest_export_incomplete');
    if (!(await iterator.next()).done) throw new Error('guest_trailing_frame');
    options.signal?.throwIfAborted();
    return { ...received, runId: options.runId, generation: options.generation, commands: results };
  } catch (error) {
    if (received) {
      try { const path = received.storagePath; await mutate(() => rm(path, { recursive: true, force: true })); }
      catch (cleanup) { throw new AggregateError([error, cleanup], 'guest_receive_cleanup_failed'); }
    }
    throw error;
  } finally { await iterator.return?.(undefined); }
}

/** stop comes only from the trusted VM owner, never a model/guest message.
 * Unknown stop or failed verification leaves the receiving area for recovery. */
export async function freezeGuestExport(received: Received, stop: () => Promise<StopEvidence>, budget?: WorkspaceBudget): Promise<Received> {
  function mutate<T>(work: () => Promise<T>): Promise<T> { return budget ? budget.mutate(work) : work(); }
  const evidence = await stop();
  if (evidence.state !== 'stopped' || evidence.runId !== received.runId || evidence.generation !== received.generation) {
    throw new Error('execution_stop_unconfirmed');
  }
  for (let index = 0; index < received.files.length; index++) {
    const file = received.files[index]!;
    if (file.object !== String(index)) throw new Error('artifact_changed');
    const handle = await open(join(received.storagePath, file.object), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size !== file.bytes) throw new Error('artifact_changed');
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(65536);
      let read = 0;
      while (true) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        read += bytesRead;
        if (read > file.bytes) throw new Error('artifact_changed');
        hash.update(buffer.subarray(0, bytesRead));
      }
      if (read !== file.bytes || hash.digest('hex') !== file.sha256) throw new Error('artifact_changed');
      await handle.chmod(0o400);
    } finally { await handle.close(); }
  }
  if (received.delivery && (!received.workspace || received.delivery.runId !== received.runId || received.delivery.generation !== received.generation || received.delivery.projectionDigest !== received.workspace.digest || received.delivery.revision !== received.workspace.revision)) throw new Error('execution_delivery_invalid');
  const metadata = JSON.stringify({ version: received.workspace ? 2 : 1, runId: received.runId, generation: received.generation, files: received.files, commands: received.commands, ...(received.workspace ? { workspace: received.workspace, contentReference: received.contentReference, ...(received.delivery ? { delivery: received.delivery } : {}) } : {}) });
  const release = await budget?.reserve(Buffer.byteLength(metadata));
  let manifest: Awaited<ReturnType<typeof open>> | undefined;
  try {
    manifest = await mutate(() => open(join(received.storagePath, 'manifest.json'), 'wx', 0o400));
    await manifest.writeFile(metadata);
    await manifest.sync();
  } finally { await manifest?.close(); release?.(); }
  const directory = await open(received.storagePath, 'r');
  try { await directory.sync(); } finally { await directory.close(); }
  const destination = join(dirname(received.storagePath), `candidate-${randomUUID()}`);
  await mutate(async () => {
    await chmod(received.storagePath, 0o500);
    await rename(received.storagePath, destination);
    const parent = await open(dirname(destination), 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  });
  return { ...received, storagePath: destination };
}
