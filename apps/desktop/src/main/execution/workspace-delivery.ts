import { createHash } from 'node:crypto';
import { EXECUTION_MAX_BYTES, EXECUTION_MAX_ENTRIES, EXECUTION_MAX_FILE, EXECUTION_MAX_FILES } from './limits.js';
import { validateWorkspaceMetadata, workspaceDigest, type WorkspaceCheckpoint, type WorkspaceEntry } from './workspace-checkpoint.js';
import { assertWorkspaceLinksUnchanged } from './workspace-links.js';
import { WORKSPACE_MANIFEST_BYTES, type WorkspaceChannel } from './workspace-transfer.js';

export type DeliveryRuntimeEntry = Omit<WorkspaceEntry, 'sha256' | 'contentBase64'>;
export interface WorkspaceDeliveryReceipt {
  version: 1; runId: string; generation: string; operationId: string; revision: number;
  baselineDigest: string; metadataDigest: string; projectionDigest: string;
  entries: DeliveryRuntimeEntry[];
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const metadata = (row: WorkspaceEntry) => ({ path: row.path, kind: row.kind, bytes: row.bytes,
  ...(row.kind === 'symlink' ? { target: row.target } : {}), mode: row.mode });
const fail = (): never => { throw new Error('execution_delivery_invalid'); };

/** A complete runtime inventory, with new links treated only as bounded data.
 * The ordinary workspace validator continues to validate the source projection. */
export function validateWorkspaceDelivery(value: unknown, baseline: WorkspaceCheckpoint, projection: WorkspaceCheckpoint,
  expected: { runId: string; generation: string; operationId?: string; revision?: number }): WorkspaceDeliveryReceipt {
  validateWorkspaceMetadata(baseline); validateWorkspaceMetadata(projection);
  if (!value || typeof value !== 'object') return fail();
  const input = value as WorkspaceDeliveryReceipt;
  if (input.version !== 1 || input.runId !== expected.runId || input.generation !== expected.generation ||
    typeof input.operationId !== 'string' || !input.operationId || Buffer.byteLength(input.operationId) > 128 ||
    (expected.operationId !== undefined && input.operationId !== expected.operationId) ||
    input.revision !== projection.revision || (expected.revision !== undefined && input.revision !== expected.revision) ||
    input.baselineDigest !== workspaceDigest(baseline.entries) || input.projectionDigest !== projection.digest ||
    !Array.isArray(input.entries) || input.entries.length > EXECUTION_MAX_ENTRIES ||
    Buffer.byteLength(JSON.stringify(input.entries)) > WORKSPACE_MANIFEST_BYTES) return fail();
  const original = new Map(baseline.entries.map(row => [row.path.normalize('NFC').toLowerCase(), row]));
  const seen = new Map<string, DeliveryRuntimeEntry>();
  let total = 0, files = 0, previous: string | undefined;
  const entries = input.entries.map(item => {
    if (!item || typeof item !== 'object') return fail();
    const { path, kind, mode, bytes, target } = item;
    if (typeof path !== 'string' || path.length > 4096 || /[\\\x00-\x1f\x7f:]/u.test(path) || path.split('/').length > 128 ||
      path.split('/').some(part => !part || part === '.' || part === '..' || Buffer.byteLength(part) > 255 || part.endsWith('.') || part.endsWith(' ')) ||
      !Number.isInteger(mode) || mode < 0 || mode > 0o777 || !Number.isSafeInteger(bytes) || bytes < 0 ||
      (previous !== undefined && Buffer.compare(Buffer.from(previous), Buffer.from(path)) >= 0)) return fail();
    previous = path;
    const key = path.normalize('NFC').toLowerCase();
    if (seen.has(key)) return fail();
    const old = original.get(key);
    if (old && (old.path !== path || old.kind !== kind)) return fail();
    if (kind === 'file') {
      if (++files > EXECUTION_MAX_FILES || bytes > EXECUTION_MAX_FILE || (total += bytes) > EXECUTION_MAX_BYTES || target !== undefined) return fail();
    } else if (kind === 'symlink') {
      if (mode !== 0o777 || bytes !== 0 || typeof target !== 'string' || Buffer.byteLength(target) > 4096 || Buffer.from(target).toString('utf8') !== target) return fail();
      if (old && old.target !== target) return fail();
    } else if (kind !== 'directory' || bytes !== 0 || target !== undefined) return fail();
    const row = metadata(item);
    if (JSON.stringify(row) !== JSON.stringify(item)) return fail();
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
  const projected = entries.filter(row => row.kind !== 'symlink' || original.has(row.path.normalize('NFC').toLowerCase()));
  const expectedRows = [...projection.entries].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path))).map(metadata);
  if (hash(JSON.stringify(entries)) !== input.metadataDigest || JSON.stringify(projected) !== JSON.stringify(expectedRows)) return fail();
  try { assertWorkspaceLinksUnchanged(baseline.entries, projection.entries); } catch { return fail(); }
  return { version: 1, runId: input.runId, generation: input.generation, operationId: input.operationId, revision: input.revision,
    baselineDigest: input.baselineDigest, metadataDigest: input.metadataDigest, projectionDigest: input.projectionDigest, entries };
}

/** Read once before the ordinary source transfer. Every page is independently
 * bounded; totals and hashes are checked before the candidate can freeze. */
export async function receiveWorkspaceDelivery(channel: Pick<WorkspaceChannel, 'next'>,
  expected: { runId: string; generation: string; operationId: string }, signal: AbortSignal): Promise<WorkspaceDeliveryReceipt> {
  const next = async () => {
    signal.throwIfAborted();
    const row = await channel.next();
    signal.throwIfAborted();
    if (row.runId !== expected.runId || row.generation !== expected.generation || row.operationId !== expected.operationId) return fail();
    return row;
  };
  const begin = await next();
  if (begin.kind !== 'deliveryBegin' || !Number.isSafeInteger(begin.entryCount) || (begin.entryCount as number) < 0 || (begin.entryCount as number) > EXECUTION_MAX_ENTRIES ||
    !Number.isSafeInteger(begin.manifestBytes) || (begin.manifestBytes as number) < 2 || (begin.manifestBytes as number) > WORKSPACE_MANIFEST_BYTES) return fail();
  const entries: DeliveryRuntimeEntry[] = []; let size = 2;
  for (;;) {
    const page = await next();
    if (page.kind === 'deliveryEnd') break;
    if (page.kind !== 'deliveryPage' || page.offset !== entries.length || !Array.isArray(page.entries) || !page.entries.length || page.entries.length > 256 ||
      entries.length + page.entries.length > (begin.entryCount as number) || Buffer.byteLength(JSON.stringify(page.entries)) > 512 * 1024) return fail();
    size += Buffer.byteLength(JSON.stringify(page.entries)) - 2 + (entries.length ? 1 : 0);
    if (size > (begin.manifestBytes as number)) return fail();
    entries.push(...page.entries);
  }
  if (entries.length !== begin.entryCount || size !== begin.manifestBytes) return fail();
  return { version: begin.version, runId: begin.runId, generation: begin.generation, operationId: begin.operationId, revision: begin.revision,
    baselineDigest: begin.baselineDigest, metadataDigest: begin.metadataDigest, projectionDigest: begin.projectionDigest, entries } as WorkspaceDeliveryReceipt;
}
