import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { WorkspaceSnapshot } from './workspace-snapshot.js';
import { deliveryExclusion } from './delivery-policy.js';
import type { InteractiveTerminal } from '../execution/interactive-session.js';

export interface CodingChange {
  path: string; kind: 'added' | 'modified' | 'deleted';
  beforeHash: string | null; afterHash: string | null;
  before: string; after: string;
}
export interface CodingChangeSet {
  taskId: string; generation: string; revision: string;
  changes: CodingChange[]; excluded: { path: string; reason: 'protected' | 'generated_cache' | 'binary' | 'size' }[];
}
async function text(path: string, hash: string, bytes: number): Promise<string> {
  if (bytes > 1024 * 1024) throw new Error('candidate_size');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== bytes) throw new Error('candidate_changed');
    const data = Buffer.alloc(bytes + 1); let offset = 0;
    while (offset < data.length) { const chunk = await file.read(data, offset, data.length - offset, null); if (!chunk.bytesRead) break; offset += chunk.bytesRead; }
    const content = data.subarray(0, offset);
    if (offset !== bytes || createHash('sha256').update(content).digest('hex') !== hash) throw new Error('candidate_changed');
    if (content.includes(0)) throw new Error('candidate_binary');
    try { return new TextDecoder('utf-8', { fatal: true }).decode(content); }
    catch { throw new Error('candidate_binary'); }
  } finally { await file.close(); }
}

/** Actual frozen bytes, never model-reported edit lists, determine review changes. */
export async function buildCodingChangeSet(snapshot: WorkspaceSnapshot, terminal: InteractiveTerminal): Promise<CodingChangeSet> {
  if (terminal.status !== 'completed' || terminal.stop !== 'stopped' || !terminal.artifact) throw new Error('candidate_not_frozen');
  const artifact = terminal.artifact;
  const before = new Map(snapshot.files.map(file => [file.path, file]));
  const after = new Map(artifact.files.map(file => [file.path, file]));
  const changes: CodingChange[] = [], excluded: CodingChangeSet['excluded'] = [];
  let total = 0;
  for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const old = before.get(path), next = after.get(path);
    if (old?.sha256 === next?.sha256) continue;
    // Public source exceptions grant import/read access only. Their protected
    // names still exclude additions, edits and deletions from source writeback.
    const exclusion = deliveryExclusion(path, Boolean(old));
    if (exclusion) { excluded.push({ path, reason: exclusion }); continue; }
    if ((total += (old?.bytes ?? 0) + (next?.bytes ?? 0)) > 8 * 1024 * 1024) throw new Error('candidate_review_limit');
    try {
      changes.push({ path, kind: !old ? 'added' : !next ? 'deleted' : 'modified',
        beforeHash: old?.sha256 ?? null, afterHash: next?.sha256 ?? null,
        before: old ? await text(join(snapshot.copyPath, path), old.sha256, old.bytes) : '',
        after: next ? await text(join(artifact.storagePath, next.object), next.sha256, next.bytes) : '',
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      if (reason !== 'candidate_binary' && reason !== 'candidate_size') throw error;
      excluded.push({ path, reason: reason === 'candidate_binary' ? 'binary' : 'size' });
    }
  }
  const revision = createHash('sha256').update(JSON.stringify(changes.map(({path, kind,beforeHash,afterHash}) => ({path,kind,beforeHash,afterHash})))).digest('hex');
  return { taskId: terminal.runId, generation: terminal.generation, revision, changes, excluded };
}
