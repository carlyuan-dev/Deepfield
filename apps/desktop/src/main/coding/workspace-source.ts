import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { createWorkspaceManifest, type WorkspaceSource } from '../execution/workspace-transfer.js';
import type { WorkspaceEntry } from '../execution/workspace-checkpoint.js';
import type { WorkspaceSnapshot } from './workspace-snapshot.js';

/** Snapshot paths and metadata originate from the host's safe source scanner. */
export function snapshotWorkspaceSource(snapshot: WorkspaceSnapshot, signal: AbortSignal): WorkspaceSource {
  signal.throwIfAborted();
  const entries: WorkspaceEntry[] = [
    ...(snapshot.links ?? []).map(row => ({ ...row, kind: 'symlink' as const, mode: 0o777, bytes: 0 })),
    ...snapshot.directories.map(path => ({ path, kind: 'directory' as const, mode: snapshot.directoryModes?.[path] ?? 0o755, bytes: 0 })),
    ...snapshot.files.map(file => ({ path: file.path, kind: 'file' as const, mode: file.mode, bytes: file.bytes, sha256: file.sha256 })),
  ];
  const manifest = createWorkspaceManifest(entries);
  const copyPath = snapshot.copyPath;
  return { manifest, async *read(index) {
    signal.throwIfAborted();
    const row = manifest.entries[index];
    if (row?.kind !== 'file') throw new Error('workspace_source_entry');
    const file = await open(join(copyPath, row.path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size !== row.bytes) throw new Error('workspace_snapshot_changed');
      const buffer = Buffer.alloc(64 * 1024);
      const hash = createHash('sha256'); let count = 0;
      for (;;) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, row.bytes - count + 1), null);
        if (!bytesRead) break;
        count += bytesRead;
        if (count > row.bytes) throw new Error('workspace_snapshot_changed');
        const chunk = Buffer.from(buffer.subarray(0, bytesRead)); hash.update(chunk); yield chunk;
      }
      const after = await file.stat();
      if (count !== row.bytes || hash.digest('hex') !== row.sha256 || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || after.nlink !== 1) throw new Error('workspace_snapshot_changed');
    } finally { await file.close(); }
  } };
}

/** Only bounded dependency manifests need text; all other source content streams. */
export async function dependencyFiles(source: WorkspaceSource) {
  const files: { path: string; contentBase64: string }[] = [];
  for (const [index, row] of source.manifest.entries.entries()) {
    if (row.kind !== 'file' || !['requirements.txt', 'package.json', 'package-lock.json'].includes(row.path)) continue;
    if (row.bytes > 1024 * 1024) throw new Error('execution_dependency_manifest_limit');
    const chunks: Buffer[] = [];
    for await (const part of source.read(index)) chunks.push(Buffer.from(part));
    files.push({ path: row.path, contentBase64: Buffer.concat(chunks).toString('base64') });
  }
  // Preserve the previous dependency identity algorithm, without reading every body.
  const sourceSha256 = createHash('sha256').update(JSON.stringify(source.manifest.entries.filter(row => row.kind === 'file').map(row => [row.path, row.sha256]).sort())).digest('hex');
  return { files, sourceSha256 };
}
