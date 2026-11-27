import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { WorkspaceContentStore } from './workspace-content-store.js';
import { workspaceDigest, type WorkspaceEntry } from './workspace-checkpoint.js';
import { WORKSPACE_MANIFEST_BYTES } from './workspace-transfer.js';
import { loadCodingCandidates, saveCodingCandidate } from '../coding/candidate-store.js';

// Real portable paths, counts and modes; only the wrapper pushes the persisted
// reference above the independently bounded 16MiB canonical entries array.
function boundaryEntries(): WorkspaceEntry[] {
  const parent = 'p'.repeat(255);
  const root: WorkspaceEntry = { path: parent, kind: 'directory', mode: 0o700, bytes: 0 };
  const leaf = (index: number): WorkspaceEntry => ({ path: `${parent}/${String(index).padStart(6, '0')}-${'a'.repeat(248)}`, kind: 'directory', mode: 0o700, bytes: 0 });
  const target = WORKSPACE_MANIFEST_BYTES - 8;
  const count = Math.ceil((target - 2 - Buffer.byteLength(JSON.stringify(root))) / (Buffer.byteLength(JSON.stringify(leaf(0))) + 1));
  const entries = [root, ...Array.from({ length: count }, (_, index) => leaf(index))];
  let excess = Buffer.byteLength(JSON.stringify(entries)) - target;
  for (let index = entries.length - 1; excess > 0; index--) {
    const trim = Math.min(248, excess); entries[index]!.path = entries[index]!.path.slice(0, -trim); excess -= trim;
  }
  expect(entries.length).toBeLessThanOrEqual(30_000);
  expect(Buffer.byteLength(JSON.stringify(entries))).toBe(target);
  return entries;
}

test('near-limit legal entries survive persisted references, collection and owner release', async () => {
  const group = await mkdtemp(join(tmpdir(), 'workspace-reference-limit-'));
  try {
    const entries = boundaryEntries(), tree = { revision: 0, digest: workspaceDigest(entries), entries };
    const store = new WorkspaceContentStore(group); await store.initialize();
    const owner = { kind: 'candidate' as const, id: 'review', generation: 'one' };
    const reference = await store.pin(tree, owner);
    expect((await stat(join(group, 'workspace-content/references', reference.id + '.json'))).size).toBeGreaterThan(WORKSPACE_MANIFEST_BYTES);
    const recovered = new WorkspaceContentStore(group); await recovered.initialize();
    expect((await recovered.load(reference)).digest).toBe(tree.digest);
    await recovered.collect();
    await recovered.releaseOwner(owner, true);
    const execution = await recovered.pin(tree, { kind: 'checkpoint', id: 'stopped', generation: 'two' });
    await recovered.releaseStoppedGenerations(new Set(['two']));
    await expect(recovered.load(execution)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(join(group, 'workspace-content/references'))).toEqual([]);
  } finally { await rm(group, { recursive: true, force: true }); }
}, 30_000);

test('candidate recovery accepts legal large snapshot and review wrappers', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'workspace-owner-limit-'));
  try {
    const entries = boundaryEntries(), id = randomUUID(), storagePath = join(storage, id); await mkdir(storagePath);
    const directories = entries.map(row => row.path), createdAt = new Date().toISOString();
    const candidate = { version: 1 as const, conversationId: 'conversation', requestId: 'request', createdAt,
      snapshot: { version: 1 as const, id, sourcePath: '/source', sourceIdentity: { device: 1, inode: 1 }, storagePath,
        copyPath: join(storagePath, 'work'), createdAt, files: [], directories, directoryModes: Object.fromEntries(entries.map(row => [row.path, row.mode])), omitted: [] },
      changeSet: { taskId: 'task', generation: 'one', revision: 'a'.repeat(64), changes: [], excluded: [] } };
    await saveCodingCandidate(candidate);
    expect((await stat(join(storagePath, 'candidate-owner.json'))).size).toBeGreaterThan(WORKSPACE_MANIFEST_BYTES);
    const recovered = await loadCodingCandidates(storage, id => id === 'conversation');
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.snapshot.directories).toEqual(directories);
  } finally { await rm(storage, { recursive: true, force: true }); }
}, 30_000);
