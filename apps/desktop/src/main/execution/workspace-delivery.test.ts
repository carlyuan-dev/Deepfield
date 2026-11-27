import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { receiveWorkspaceDelivery, validateWorkspaceDelivery } from './workspace-delivery.js';
import { workspaceDigest, type WorkspaceEntry } from './workspace-checkpoint.js';
import { EXECUTION_MAX_ENTRIES, EXECUTION_MAX_FILE } from './limits.js';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const identity = { runId: 'run', generation: 'generation', operationId: 'close', revision: 3 };
const file = (path: string, text: string): WorkspaceEntry => ({ path, kind: 'file', bytes: Buffer.byteLength(text), mode: 0o644, sha256: hash(text) });
function fixture() {
  const baseEntries = [file('source.py', 'before')];
  const projected = [file('new.py', 'new'), file('source.py', 'after')];
  const entries = [{ path: 'absolute', kind: 'symlink' as const, bytes: 0, target: '/private/secret\nonly data', mode: 0o777 },
    { path: 'dangling', kind: 'symlink' as const, bytes: 0, target: 'missing', mode: 0o777 },
    ...projected.map(({ sha256: _hash, ...row }) => row)];
  const baseline = { revision: 0, entries: baseEntries, digest: workspaceDigest(baseEntries) };
  const projection = { revision: 3, entries: projected, digest: workspaceDigest(projected) };
  const receipt = { version: 1 as const, ...identity, baselineDigest: baseline.digest, projectionDigest: projection.digest, metadataDigest: hash(JSON.stringify(entries)), entries };
  return { baseline, projection, receipt };
}
describe('final source projection', () => {
  it('keeps ordinary new source and treats absolute and dangling link text as data', () => {
    const { baseline, projection, receipt } = fixture();
    expect(validateWorkspaceDelivery(receipt, baseline, projection, identity)).toEqual(receipt);
    expect(projection.entries.map(row => row.path)).toEqual(['new.py', 'source.py']);
  });
  it.each(['runId', 'generation', 'operationId', 'revision', 'baselineDigest', 'metadataDigest', 'projectionDigest'] as const)('rejects forged %s', key => {
    const { baseline, projection, receipt } = fixture();
    expect(() => validateWorkspaceDelivery({ ...receipt, [key]: key === 'revision' ? 4 : 'forged' }, baseline, projection, identity)).toThrow('execution_delivery_invalid');
  });
  it.each(['source.py', 'tree', 'link'])('does not hide baseline %s as a new link', path => {
    const { baseline, projection, receipt } = fixture();
    if (path === 'tree') baseline.entries.push({ path, kind: 'directory', bytes: 0, mode: 0o755 });
    if (path === 'link') baseline.entries.push({ path, kind: 'symlink', bytes: 0, mode: 0o777, target: 'source.py' });
    baseline.digest = workspaceDigest(baseline.entries);
    receipt.baselineDigest = baseline.digest;
    receipt.entries = receipt.entries.filter(row => row.path !== path);
    receipt.entries.push({ path, kind: 'symlink', bytes: 0, mode: 0o777, target: '/outside' });
    receipt.entries.sort((a,b) => Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)));
    receipt.metadataDigest = hash(JSON.stringify(receipt.entries));
    expect(() => validateWorkspaceDelivery(receipt, baseline, projection, identity)).toThrow();
  });
  it('rejects incomplete inventories, overlapping paths, invalid ancestry and runtime budget excess', () => {
    for (const change of [
      (rows: WorkspaceEntry[]) => rows.filter(row => row.path !== 'new.py'),
      (rows: WorkspaceEntry[]) => [...rows, rows[0]!],
      (rows: WorkspaceEntry[]) => [...rows, { path: 'dangling/child', kind: 'directory' as const, mode: 0o755, bytes: 0 }],
      (rows: WorkspaceEntry[]) => rows.map(row => row.path === 'new.py' ? { ...row, bytes: EXECUTION_MAX_FILE + 1 } : row),
      (rows: WorkspaceEntry[]) => Array.from({ length: EXECUTION_MAX_ENTRIES + 1 }, (_, index) => ({ path: `link${index}`, kind: 'symlink' as const, mode: 0o777, bytes: 0, target: '/outside' })),
    ]) {
      const { baseline, projection, receipt } = fixture();
      receipt.entries = change(receipt.entries) as typeof receipt.entries;
      receipt.metadataDigest = hash(JSON.stringify(receipt.entries));
      expect(() => validateWorkspaceDelivery(receipt, baseline, projection, identity)).toThrow('execution_delivery_invalid');
    }
  });
  it('receives bounded pages and rejects missing, oversized, wrong-owner pages and cancellation', async () => {
    const { receipt } = fixture();
    const frames = () => [{ ...receipt, kind: 'deliveryBegin', entries: undefined, entryCount: receipt.entries.length, manifestBytes: Buffer.byteLength(JSON.stringify(receipt.entries)) },
      { ...identity, kind: 'deliveryPage', offset: 0, entries: receipt.entries }, { ...identity, kind: 'deliveryEnd' }];
    const channel = (rows: Record<string, unknown>[]) => ({ async next() { if (!rows.length) throw new Error('eof'); return rows.shift()!; } });
    expect(await receiveWorkspaceDelivery(channel(frames()), identity, new AbortController().signal)).toEqual(receipt);
    for (const corrupt of [
      (rows: Record<string, unknown>[]) => { rows.splice(1, 1); },
      (rows: Record<string, unknown>[]) => { rows[1]!.generation = 'other'; },
      (rows: Record<string, unknown>[]) => { rows[1]!.offset = 1; },
      (rows: Record<string, unknown>[]) => { rows[1]!.entries = Array(257).fill(receipt.entries[0]); },
    ]) {
      const rows = frames(); corrupt(rows);
      await expect(receiveWorkspaceDelivery(channel(rows), identity, new AbortController().signal)).rejects.toThrow('execution_delivery_invalid');
    }
    const cancelled = new AbortController(); cancelled.abort(new Error('cancelled'));
    await expect(receiveWorkspaceDelivery(channel(frames()), identity, cancelled.signal)).rejects.toThrow('cancelled');
  });
});
