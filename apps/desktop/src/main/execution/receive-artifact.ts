import type { WorkspaceBudget } from './workspace-content-store.js';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

interface ArtifactFile { path: string; bytes: number; sha256: string; object: string }
interface ReceiveOptions {
  /** Host-owned private directory. Guest and workload must have no access. */
  storage: string;
  /** Already frame-size-bounded by the transport; still untrusted. */
  manifest: unknown;
  read: (index: number) => AsyncIterable<Uint8Array>;
  limits?: { files: number; bytes: number; entries?: number; fileBytes?: number };
  signal?: AbortSignal;
  budget?: WorkspaceBudget;
}

function parseManifest(value: unknown, limits: { files: number; bytes: number; entries?: number; fileBytes?: number }): ArtifactFile[] {
  if (!Array.isArray(value)) throw new Error('artifact_manifest');
  if (value.length > limits.files) throw new Error('artifact_capacity');
  const paths = new Set<string>();
  const entries = new Map<string, string>();
  let total = 0;
  const files = value.map((item: unknown, index) => {
    if (!item || typeof item !== 'object') throw new Error('artifact_manifest');
    const row = item as Record<string, unknown>;
    const { path, bytes, sha256 } = row;
    if (row.type !== 'file' || typeof path !== 'string' || path.length > 4096 ||
      typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0 ||
      typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('artifact_manifest');
    const parts = path.split('/');
    if (parts.length > 128 || /[\\\x00-\x1f\x7f:]/.test(path) || parts.some(part => !part || part === '.' || part === '..' ||
      Buffer.byteLength(part) > 255 || part.endsWith('.') || part.endsWith(' '))) throw new Error('artifact_manifest');
    const key = path.normalize('NFC').toLowerCase();
    if (paths.has(key)) throw new Error('artifact_manifest');
    paths.add(key);
    for (let index = 1; index <= parts.length; index++) {
      const prefix = parts.slice(0, index).join('/');
      const entry = prefix.normalize('NFC').toLowerCase();
      if (entries.has(entry) && entries.get(entry) !== prefix) throw new Error('artifact_manifest');
      entries.set(entry, prefix);
      if (limits.entries !== undefined && entries.size > limits.entries) throw new Error('artifact_capacity');
    }
    if (limits.fileBytes !== undefined && bytes > limits.fileBytes) throw new Error('artifact_capacity');
    total += bytes;
    if (!Number.isSafeInteger(total) || total > limits.bytes) throw new Error('artifact_capacity');
    return { path, bytes, sha256, object: String(index) };
  });
  for (const path of paths) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (paths.has(parts.slice(0, i).join('/'))) throw new Error('artifact_manifest');
    }
  }
  return files;
}

/**
 * Receives an untrusted export into fresh, flat, host-named objects.
 * It never creates a guest-specified path or parses a guest filesystem/archive.
 * Success means bytes received and hashed, NOT quiescence or an approved candidate.
 * The owner must enforce transport deadlines and confirm VM stop before freezing.
 */
export async function receiveArtifact(options: ReceiveOptions): Promise<{ storagePath: string; files: ArtifactFile[] }> {
  const limits = options.limits ?? { files: 50_000, bytes: 2 * 1024 ** 3 };
  if (!Number.isSafeInteger(limits.files) || limits.files < 1 || !Number.isSafeInteger(limits.bytes) || limits.bytes < 1 ||
    (limits.entries !== undefined && (!Number.isSafeInteger(limits.entries) || limits.entries < 1)) ||
    (limits.fileBytes !== undefined && (!Number.isSafeInteger(limits.fileBytes) || limits.fileBytes < 1))) {
    throw new Error('artifact_invalid_limits');
  }
  options.signal?.throwIfAborted();
  const files = parseManifest(options.manifest, limits);
  const selected = resolve(options.storage);
  const info = await lstat(selected);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('artifact_storage');
  // macOS /var and /tmp are system aliases; pin the host-owned canonical root.
  const storage = await realpath(selected);
  function mutate<T>(work: () => Promise<T>): Promise<T> { return options.budget ? options.budget.mutate(work) : work(); }
  const release = await options.budget?.reserve(files.reduce((sum, row) => sum + row.bytes, 0));
  let storagePath: string | undefined;
  try {
    storagePath = await mutate(() => mkdtemp(join(storage, 'receiving-')));
    for (let index = 0; index < files.length; index++) {
      options.signal?.throwIfAborted();
      const file = files[index]!;
      const target = join(storagePath, file.object);
      const handle = await mutate(() => open(target, 'wx', 0o600));
      try {
        let received = 0;
        const hash = createHash('sha256');
        for await (const chunk of options.read(index)) {
          options.signal?.throwIfAborted();
          if (!(chunk instanceof Uint8Array) || chunk.byteLength > 1024 * 1024 || chunk.byteLength > file.bytes - received) throw new Error('artifact_content');
          // Own each bounded frame so the producer cannot mutate bytes during write.
          const data = Buffer.from(chunk);
          await handle.writeFile(data);
          hash.update(data);
          received += data.byteLength;
        }
        options.signal?.throwIfAborted();
        if (received !== file.bytes || hash.digest('hex') !== file.sha256) throw new Error('artifact_content');
        await handle.sync();
      } finally { await handle.close(); }
    }
    options.signal?.throwIfAborted();
    return { storagePath, files };
  } catch (error) {
    try { const path = storagePath; if (path) await mutate(() => rm(path, { recursive: true, force: true })); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'artifact_receive_and_cleanup_failed'); }
    throw error;
  } finally { release?.(); }
}
