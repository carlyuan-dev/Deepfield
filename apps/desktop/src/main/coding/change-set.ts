import { validateWorkspaceDelivery } from '../execution/workspace-delivery.js';
import { snapshotWorkspaceSource } from './workspace-source.js';
import { workspaceDigest } from '../execution/workspace-checkpoint.js';
import { assertWorkspaceLinksUnchanged } from '../execution/workspace-links.js';
import { contentPage, APPLY_FILE_BYTES, TEXT_PAGE_BYTES } from './file-content.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { WorkspaceSnapshot } from './workspace-snapshot.js';
import { deliveryExclusion } from './delivery-policy.js';
import type { InteractiveTerminal } from '../execution/interactive-session.js';

export interface CodingChange {
  path: string; kind: 'added' | 'modified' | 'deleted';
  beforeHash: string | null; afterHash: string | null;
  before: string; after: string;
  beforeBytes?: number; afterBytes?: number; beforeMode?: number; afterMode?: number;
}
export interface CodingChangeSet {
  taskId: string; generation: string; revision: string; formatVersion?: 2;
  changes: CodingChange[]; excluded: { path: string; reason: 'protected' | 'generated_cache' | 'binary' | 'size' | 'permissions' | 'unsupported_symlink' }[];
}
export function codingChangeRevision(changes: CodingChange[], legacy = false, delivery?: unknown) {
  const rows = changes.map(({ path, kind, beforeHash, afterHash, beforeMode, afterMode, beforeBytes, afterBytes }) =>
    legacy ? { path, kind, beforeHash, afterHash } : { path, kind, beforeHash, afterHash, beforeMode, afterMode, beforeBytes, afterBytes });
  if (delivery) return createHash('sha256').update(JSON.stringify({ changes: rows, delivery })).digest('hex');
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

/** Actual frozen bytes, never model-reported edit lists, determine review changes. */
export async function buildCodingChangeSet(snapshot: WorkspaceSnapshot, terminal: InteractiveTerminal, options: { legacyRevision?: boolean } = {}): Promise<CodingChangeSet> {
  if (terminal.status !== 'completed' || terminal.stop !== 'stopped' || !terminal.artifact) throw new Error('candidate_not_frozen');
  const artifact = terminal.artifact;
  assertWorkspaceLinksUnchanged((snapshot.links ?? []).map(row => ({ ...row, kind: 'symlink' })), artifact.workspace?.entries ?? []);
  const before = new Map(snapshot.files.map(file => [file.path, file]));
  const after = new Map(artifact.files.map(file => [file.path, file]));
  const changes: CodingChange[] = [], excluded: CodingChangeSet['excluded'] = [];
  if (artifact.delivery) {
    if (!artifact.workspace || options.legacyRevision) throw new Error('execution_delivery_invalid');
    const initial = snapshotWorkspaceSource(snapshot, new AbortController().signal).manifest;
    const receipt = validateWorkspaceDelivery(artifact.delivery, { revision: initial.revision, entries: initial.entries, digest: workspaceDigest(initial.entries) }, artifact.workspace, terminal);
    const baseline = new Set(initial.entries.map(row => row.path));
    for (const row of receipt.entries) if (row.kind === 'symlink' && !baseline.has(row.path)) excluded.push({ path: row.path, reason: 'unsupported_symlink' });
  }
  let total = 0, previewRemaining = TEXT_PAGE_BYTES;
  const modes = new Map(artifact.workspace?.entries.filter(row => row.kind === 'file').map(row => [row.path, row.mode]) ?? []);
  for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const old = before.get(path), next = after.get(path);
    const beforeMode = old?.mode ?? 0o644, candidateMode = next ? modes.get(path) ?? beforeMode : beforeMode;
    const executableChanged = Boolean(next && (beforeMode & 0o111) !== (candidateMode & 0o111));
    // Internal workspaces preserve modes; source Apply preserves the user's
    // original permissions and creates ordinary, non-executable files.
    const afterMode = beforeMode;
    if (old?.sha256 === next?.sha256 && !executableChanged) continue;
    // Public source exceptions grant import/read access only. Their protected
    // names still exclude additions, edits and deletions from source writeback.
    const exclusion = deliveryExclusion(path, Boolean(old));
    if (exclusion) { excluded.push({ path, reason: exclusion }); continue; }
    if (executableChanged) { excluded.push({ path, reason: 'permissions' }); continue; }
    if ((total += (old?.bytes ?? 0) + (next?.bytes ?? 0)) > 512 * 1024 * 1024) throw new Error('candidate_review_limit');
    try {
      if ((old?.bytes ?? 0) > APPLY_FILE_BYTES || (next?.bytes ?? 0) > APPLY_FILE_BYTES) throw new Error('candidate_size');
      const previous = old ? await contentPage(join(snapshot.copyPath, path), old) : undefined;
      const updated = next ? await contentPage(join(artifact.storagePath, next.object), next) : undefined;
      if (previous?.binary || updated?.binary) throw new Error('candidate_binary');
      const preview = (value: string) => {
        const bytes = Buffer.byteLength(value);
        if (bytes > previewRemaining) return '';
        previewRemaining -= bytes; return value;
      };
      changes.push({ path, kind: !old ? 'added' : !next ? 'deleted' : 'modified',
        beforeHash: old?.sha256 ?? null, afterHash: next?.sha256 ?? null,
        beforeBytes: old?.bytes ?? 0, afterBytes: next?.bytes ?? 0, beforeMode, afterMode,
        before: preview(previous?.text ?? ''), after: preview(updated?.text ?? ''),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      if (reason !== 'candidate_binary' && reason !== 'candidate_size') throw error;
      excluded.push({ path, reason: reason === 'candidate_binary' ? 'binary' : 'size' });
    }
  }
  const revision = codingChangeRevision(changes, options.legacyRevision, artifact.delivery);
  return { taskId: terminal.runId, generation: terminal.generation, revision, ...(!options.legacyRevision ? { formatVersion: 2 as const } : {}), changes, excluded };
}
