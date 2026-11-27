import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { mergeWorkspaceCheckpoints, validateWorkspaceCheckpoint, validateWorkspaceMetadata, workspaceDigest, type WorkspaceCheckpoint, type WorkspaceEntry } from './workspace-checkpoint.js';
const file = (path: string, text: string): WorkspaceEntry => ({ path, kind: 'file', mode: 0o644, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex'), contentBase64: Buffer.from(text).toString('base64') });
const tree = (entries: WorkspaceEntry[], revision = 0): WorkspaceCheckpoint => ({ revision, entries, digest: workspaceDigest(entries) });

test('admits complete workspace capacity boundaries and refuses the entire over-limit manifest', () => {
  const files: WorkspaceEntry[] = Array.from({ length: 20_000 }, (_, i) => ({ path: `f${i}`, kind: 'file', mode: 0o644, bytes: 0, sha256: createHash('sha256').digest('hex') }));
  const directories: WorkspaceEntry[] = Array.from({ length: 10_000 }, (_, i) => ({ path: `d${i}`, kind: 'directory', mode: 0o755, bytes: 0 }));
  expect(validateWorkspaceMetadata(tree([...files, ...directories])).entries).toHaveLength(30_000);
  expect(() => validateWorkspaceMetadata(tree([...files, { ...files[0]!, path: 'extra' }]))).toThrow('execution_checkpoint_invalid');
  expect(() => validateWorkspaceMetadata(tree([...files, ...directories, { ...directories[0]!, path: 'extra' }]))).toThrow('execution_checkpoint_invalid');
  const large = files.slice(0, 4).map(row => ({ ...row, bytes: 64 * 1024 * 1024 }));
  expect(validateWorkspaceMetadata(tree(large)).entries).toHaveLength(4);
  expect(() => validateWorkspaceMetadata(tree([{ ...large[0]!, bytes: 64 * 1024 * 1024 + 1 }]))).toThrow('execution_checkpoint_invalid');
  expect(() => validateWorkspaceMetadata(tree([...large, { ...files[4]!, bytes: 1 }]))).toThrow('execution_checkpoint_invalid');
});

test('merge preserves independent parent edits and includes child additions and deletions', () => {
  const base = tree([file('a', 'old'), file('b', 'old'), file('deleted', 'old')]);
  const child = tree([file('a', 'child'), file('b', 'old'), file('new', 'child')], 2);
  const parent = tree([file('a', 'old'), file('b', 'parent'), file('deleted', 'old')], 3);
  const result = mergeWorkspaceCheckpoints(base, child, parent);
  expect(result.entries).toEqual([file('a', 'child'), file('b', 'parent'), file('new', 'child')]);
  expect(result.revision).toBe(3);
  expect(base.entries[0]).toEqual(file('a', 'old'));
});

test('same file edit conflicts and leaves all parent content unchanged', () => {
  const base = tree([file('a', 'old'), file('b', 'old')]);
  const child = tree([file('a', 'child'), file('b', 'child')]);
  const parent = tree([file('a', 'parent'), file('b', 'old')]);
  expect(() => mergeWorkspaceCheckpoints(base, child, parent)).toThrow('execution_version_conflict');
  expect(parent.entries).toEqual([file('a', 'parent'), file('b', 'old')]);
});

test('deleting a directory cannot erase a concurrently added parent file', () => {
  const base = tree([{ path: 'dir', kind: 'directory', mode: 0o755, bytes: 0 }]);
  const parent = tree([...base.entries, file('dir/new', 'parent')]);
  expect(() => mergeWorkspaceCheckpoints(base, tree([]), parent)).toThrow();
  expect(parent.entries[1]).toEqual(file('dir/new', 'parent'));
});

test.each([
  [file('../escape', 'x')], [file('A', 'x'), file('a', 'y')],
  [file('dir/x', 'missing parent')], [{ ...file('x', 'x'), mode: 0o4755 }],
  [{ ...file('x', 'x'), contentBase64: 'eQ==' }],
  [{ path: 'empty', kind: 'directory', mode: 0o755, bytes: 1 }],
].map(entries => ({ entries })))('rejects unsafe or corrupt complete trees %#', ({ entries }) => {
  expect(() => validateWorkspaceCheckpoint(tree(entries as WorkspaceEntry[]))).toThrow('execution_checkpoint_invalid');
});

test('independent files can share an identically created directory without overwriting each other', () => {
  const directory: WorkspaceEntry = { path: 'new', kind: 'directory', mode: 0o755, bytes: 0 };
  const result = mergeWorkspaceCheckpoints(tree([]), tree([directory, file('new/child', 'child')]), tree([directory, file('new/parent', 'parent')]));
  expect(result.entries.map(row => row.path).sort()).toEqual(['new', 'new/child', 'new/parent']);
  expect(() => mergeWorkspaceCheckpoints(tree([]), tree([directory, file('new/parent', 'child')]), tree([directory, file('new/parent', 'parent')]))).toThrow('execution_version_conflict');
});

test('baseline links survive target edits and merge; links cannot be introduced, removed or redirected', () => {
  const alias: WorkspaceEntry = { path: 'alias', kind: 'symlink', target: 'a', mode: 0o777, bytes: 0 };
  const base = tree([file('a', 'old'), file('b', 'old'), alias]);
  const child = tree([file('a', 'changed'), file('b', 'old'), alias]);
  expect(mergeWorkspaceCheckpoints(base, child, base).entries).toEqual(child.entries);
  for (const entries of [child.entries.slice(0, 2), [...child.entries.slice(0, 2), { ...alias, target: 'b' }], [...child.entries, { ...alias, path: 'other' }]]) {
    expect(() => mergeWorkspaceCheckpoints(base, tree(entries), base)).toThrow('workspace_links_changed');
  }
  expect(() => validateWorkspaceCheckpoint(tree([alias]))).toThrow('execution_checkpoint_invalid');
});

test.each(['/outside', '../outside', 'missing/../a', 'a/../a', '.env/../a', 'alias', 'dir/back/../../a'])('rejects unsafe link target %s even when lexical normalization would stay inside', target => {
  const entries: WorkspaceEntry[] = [file('a', 'x'), file('.env', 'secret'), { path: 'dir', kind: 'directory', bytes: 0, mode: 0o755 },
    { path: 'alias', kind: 'symlink', mode: 0o777, bytes: 0, target }];
  expect(() => validateWorkspaceCheckpoint(tree(entries))).toThrow('execution_checkpoint_invalid');
});


test('rejects recursive directory aliases while accepting acyclic cross-directory aliases', () => {
  const dirs: WorkspaceEntry[] = ['a', 'b'].map(path => ({ path, kind: 'directory', mode: 0o755, bytes: 0 }));
  const link = (path: string, target: string): WorkspaceEntry => ({ path, target, kind: 'symlink', mode: 0o777, bytes: 0 });
  expect(() => validateWorkspaceCheckpoint(tree([...dirs, link('a/back', '.')]))).toThrow();
  expect(() => validateWorkspaceCheckpoint(tree([...dirs, link('a/to-b', '../b'), link('b/to-a', '../a')]))).toThrow();
  expect(validateWorkspaceCheckpoint(tree([...dirs, link('a/to-b', '../b')])).entries).toHaveLength(3);
});
