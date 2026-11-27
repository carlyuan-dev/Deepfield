import { assertWorkspaceLinksUnchanged, validateWorkspaceLinks } from './workspace-links.js';
import type { WorkspaceBudget } from './workspace-content-store.js';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, open } from 'node:fs/promises';
import { join } from 'node:path';
import { receiveArtifact } from './receive-artifact.js';
import { EXECUTION_MAX_BYTES, EXECUTION_MAX_ENTRIES, EXECUTION_MAX_FILE, EXECUTION_MAX_FILES } from './limits.js';

export const workspaceContent = Symbol('workspaceContent');
export const workspaceReference = Symbol('workspaceReference');
export type WorkspaceEntry = { path: string; kind: 'file' | 'directory' | 'symlink'; target?: string; mode: number; bytes: number; sha256?: string; contentBase64?: string; [workspaceContent]?: () => AsyncIterable<Uint8Array> };
export interface WorkspaceCheckpoint { revision: number; digest: string; entries: WorkspaceEntry[]; [workspaceReference]?: { id: string; owner: { kind: string; id: string; generation: string } } }
export interface WorkspaceIntegration { outcome: 'committed' | 'rolled_back'; revision: number; digest: string; error?: 'integration_failed' }
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
export const workspaceEntryDigestRow = (row: WorkspaceEntry) => [row.path, row.kind, row.mode, row.bytes, row.kind === 'symlink' ? row.target : row.sha256 ?? null];
export function workspaceDigest(entries: readonly WorkspaceEntry[]): string {
  return hash(JSON.stringify([...entries].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
    .map(workspaceEntryDigestRow)));
}

/** Validate the entire tree, including empty directories and portable aliases.
 * Returns an owned copy; caller mutations cannot change a queued transaction. */
function validateCheckpoint(value: unknown, contents: boolean): WorkspaceCheckpoint {
  const fail = (): never => { throw new Error('execution_checkpoint_invalid'); };
  if (!value || typeof value !== 'object') return fail();
  const input = value as WorkspaceCheckpoint;
  if (!Number.isSafeInteger(input.revision) || input.revision < 0 || !Array.isArray(input.entries) || input.entries.length > EXECUTION_MAX_ENTRIES) return fail();
  const seen = new Map<string, WorkspaceEntry>(); let total = 0; let files = 0;
  let inlineBytes = 0, inlineFiles = 0;
  const entries = input.entries.map(item => {
    if (!item || typeof item !== 'object') return fail();
    const { path, kind, mode, bytes, sha256, contentBase64, target } = item;
    if (typeof path !== 'string' || path.length > 4096 || /[\\\x00-\x1f\x7f:]/u.test(path) || path.split('/').length > 128 ||
      path.split('/').some(part => !part || part === '.' || part === '..' || Buffer.byteLength(part) > 255 || part.endsWith('.') || part.endsWith(' ')) ||
      !Number.isInteger(mode) || mode < 0 || mode > 0o777 || !Number.isSafeInteger(bytes) || bytes < 0) return fail();
    const key = path.normalize('NFC').toLowerCase();
    if (seen.has(key)) return fail();
    const row: WorkspaceEntry = { path, kind, mode, bytes };
    if (kind !== 'symlink' && target !== undefined) return fail();
    if (kind === 'file') {
      if (++files > EXECUTION_MAX_FILES || bytes > EXECUTION_MAX_FILE || (total += bytes) > EXECUTION_MAX_BYTES ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sha256)) return fail();
      row.sha256 = sha256;
      if (contents && typeof item[workspaceContent] === 'function' && contentBase64 === undefined) {
        row[workspaceContent] = item[workspaceContent];
      } else if (contents) {
        // Inline checkpoints are the old bounded transport. Increasing the
        // streamed workspace capacity must not enlarge decoded JSON bodies.
        if (++inlineFiles > 1000 || bytes > 1024 * 1024 || (inlineBytes += bytes) > 8 * 1024 * 1024 ||
          typeof contentBase64 !== 'string' || contentBase64.length > Math.ceil(1024 * 1024 / 3) * 4) return fail();
        const data = Buffer.from(contentBase64, 'base64');
        if (data.toString('base64') !== contentBase64 || data.length !== bytes || hash(data) !== sha256) return fail();
        row.contentBase64 = contentBase64;
      } else if (contentBase64 !== undefined) return fail();
    } else if (kind === 'symlink') {
      if (mode !== 0o777 || bytes !== 0 || sha256 !== undefined || contentBase64 !== undefined || typeof target !== 'string') return fail();
      row.target = target;
    } else if (kind !== 'directory' || bytes !== 0 || sha256 !== undefined || contentBase64 !== undefined) return fail();
    seen.set(key, row); return row;
  });
  for (const row of entries) {
    const parts = row.path.split('/');
    for (let index = 1; index < parts.length; index++) {
      const path = parts.slice(0, index).join('/');
      const parent = seen.get(path.normalize('NFC').toLowerCase());
      if (!parent || parent.path !== path || parent.kind !== 'directory') return fail();
    }
  }
  try { validateWorkspaceLinks(entries); } catch { return fail(); }
  if (workspaceDigest(entries) !== input.digest) return fail();
  return { revision: input.revision, digest: input.digest, entries, ...(input[workspaceReference] ? { [workspaceReference]: input[workspaceReference] } : {}) };
}

export function validateWorkspaceCheckpoint(value: unknown): WorkspaceCheckpoint {
  return validateCheckpoint(value, true);
}

/** Metadata validation is not proof that the referenced content exists. */
export function validateWorkspaceMetadata(value: unknown): WorkspaceCheckpoint {
  return validateCheckpoint(value, false);
}

/** Host-private content bindings survive validation/projection, never JSON. */
export async function* readWorkspaceEntry(entry: WorkspaceEntry): AsyncGenerator<Uint8Array> {
  if (entry.kind !== 'file') throw new Error('execution_checkpoint_file');
  if (entry[workspaceContent]) { yield* entry[workspaceContent]!(); return; }
  if (typeof entry.contentBase64 !== 'string') throw new Error('execution_checkpoint_content');
  const bytes = Buffer.from(entry.contentBase64, 'base64');
  for (let offset = 0; offset < bytes.length; offset += 65536) yield bytes.subarray(offset, offset + 65536);
}

/** Internal snapshot, not a final candidate. Guest paths never become host paths. */
export async function persistWorkspaceCheckpoint(storage: string, checkpoint: WorkspaceCheckpoint, identity: { runId: string; generation: string }, budget?: WorkspaceBudget) {
  if (checkpoint[workspaceReference]) {
    const text = JSON.stringify({ ...identity, ...checkpoint, reference: checkpoint[workspaceReference] });
    const release = await budget?.reserve(Buffer.byteLength(text));
    try {
      const storagePath = await mkdtemp(join(storage, 'checkpoint-'));
      const metadata = await open(join(storagePath, 'checkpoint.json'), 'wx', 0o400);
      try { await metadata.writeFile(text); await metadata.sync(); }
      finally { await metadata.close(); }
      await chmod(storagePath, 0o500); return storagePath;
    } finally { release?.(); }
  }
  const files = checkpoint.entries.filter(row => row.kind === 'file');
  const artifact = await receiveArtifact({ storage,
    manifest: files.map(row => ({ ...row, type: 'file' })),
    limits: { files: EXECUTION_MAX_FILES, bytes: EXECUTION_MAX_BYTES, entries: EXECUTION_MAX_ENTRIES, fileBytes: EXECUTION_MAX_FILE },
    read: async function* (index) { yield Buffer.from(files[index]!.contentBase64!, 'base64'); },
  });
  for (const file of artifact.files) await chmod(join(artifact.storagePath, file.object), 0o400);
  const metadata = await open(join(artifact.storagePath, 'checkpoint.json'), 'wx', 0o400);
  try {
    await metadata.writeFile(JSON.stringify({ ...identity, ...checkpoint, entries: checkpoint.entries.map(({ contentBase64: _content, ...row }) => row), files: artifact.files }));
    await metadata.sync();
  } finally { await metadata.close(); }
  await chmod(artifact.storagePath, 0o500);
  const directory = await open(artifact.storagePath, 'r');
  try { await directory.sync(); } finally { await directory.close(); }
  return artifact.storagePath;
}

/** Apply only child changes; unrelated parent edits remain intact. Same-path
 * changes conflict, including deletes and mode changes. No partial selection. */
export function mergeWorkspaceCheckpoints(base: WorkspaceCheckpoint, child: WorkspaceCheckpoint, parent: WorkspaceCheckpoint): WorkspaceCheckpoint {
  const old = new Map(validateWorkspaceCheckpoint(base).entries.map(row => [row.path, row]));
  const next = new Map(validateWorkspaceCheckpoint(child).entries.map(row => [row.path, row]));
  const current = new Map(validateWorkspaceCheckpoint(parent).entries.map(row => [row.path, row]));
  assertWorkspaceLinksUnchanged([...old.values()], [...next.values()]);
  assertWorkspaceLinksUnchanged([...old.values()], [...current.values()]);
  const equal = (a?: WorkspaceEntry, b?: WorkspaceEntry) => (!a || !b) ? a === b : workspaceDigest([a]) === workspaceDigest([b]);
  for (const path of new Set([...old.keys(), ...next.keys()])) {
    if (equal(old.get(path), next.get(path))) continue;
    // Independent additions may share the same ordinary parent directory.
    if (!old.has(path) && next.get(path)?.kind === 'directory' && equal(next.get(path), current.get(path))) continue;
    if (!equal(old.get(path), current.get(path))) throw new Error('execution_version_conflict');
    const row = next.get(path);
    if (row) current.set(path, row); else current.delete(path);
  }
  const entries = [...current.values()];
  return validateWorkspaceCheckpoint({ revision: parent.revision, digest: workspaceDigest(entries), entries });
}
