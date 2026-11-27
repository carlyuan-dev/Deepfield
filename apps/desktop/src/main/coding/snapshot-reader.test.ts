import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { prepareWorkspaceSnapshot } from './workspace-snapshot.js';
import { createSnapshotReader } from './snapshot-reader.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'snapshot-read-')); roots.push(root);
  const source = join(root, 'source'); const storage = join(root, 'storage');
  await mkdir(source); await mkdir(storage); await mkdir(join(source, 'src'));
  await writeFile(join(source, 'src/main.ts'), 'export const amount = 15;\n');
  await writeFile(join(source, '.env'), 'PRIVATE_KEY=not-for-tools');
  const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
  return { source, snapshot, reader: createSnapshotReader(snapshot) };
}
it('reads the imported source, excludes credentials, and never follows source changes', async () => {
  const { reader, source } = await fixture();
  await writeFile(join(source, 'src/main.ts'), 'new source content');
  expect(await reader.read('src/main.ts')).toMatchObject({ text: 'export const amount = 15;\n' });
  expect(reader.list()).toEqual([{ path: 'src', kind: 'directory', bytes: 0 }]);
  expect((await reader.readPage('src/main.ts')).kind).toBe('text');
  expect((await reader.listPage('.')).complete).toBe(true);
  expect((await reader.searchPage('.', 'amount')).matches[0]?.byteOffset).toBe(13);
  expect(reader.list('src')).toEqual([{ path: 'src/main.ts', kind: 'file', bytes: 26 }]);
  await expect(reader.read('.env')).rejects.toThrow('workspace_file_not_found');
  for (const path of ['/etc/passwd', '../source/.env', 'src/../../.env', 'src\\main.ts']) {
    await expect(reader.read(path)).rejects.toThrow('workspace_invalid_path');
  }
});
it('revokes reads and listings rather than retaining an old directory permission', async () => {
  const { reader } = await fixture();
  const pending = reader.read('src/main.ts');
  reader.revoke();
  await expect(pending).rejects.toThrow('workspace_scope_revoked');
  await expect(reader.read('src/main.ts')).rejects.toThrow('workspace_scope_revoked');
  await expect(reader.readPage('src/main.ts')).rejects.toThrow('workspace_scope_revoked');
  await expect(reader.listPage('.')).rejects.toThrow('workspace_scope_revoked');
  expect(() => reader.list()).toThrow('workspace_scope_revoked');
});
it('rejects tampered bytes and ancestor links before returning file content', async () => {
  const { snapshot, reader, source } = await fixture();
  await writeFile(join(snapshot.copyPath, 'src/main.ts'), 'export const amount = 99;\n');
  await expect(reader.read('src/main.ts')).rejects.toThrow('workspace_snapshot_changed');
  await expect(reader.readPage('src/main.ts')).rejects.toThrow();
  await rm(join(snapshot.copyPath, 'src'), { recursive: true });
  await symlink(join(source, 'src'), join(snapshot.copyPath, 'src'));
  await expect(reader.read('src/main.ts')).rejects.toThrow('workspace_snapshot_changed');
  await expect(reader.readPage('src/main.ts')).rejects.toThrow();
});
