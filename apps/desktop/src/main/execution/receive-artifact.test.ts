import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { createWorkspaceBudget } from './workspace-content-store.js';
import { receiveArtifact } from './receive-artifact.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function storage() { const root = await mkdtemp(join(tmpdir(), 'artifact-receive-')); roots.push(root); return root; }
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const entry = (path: string, text = 'hello') => ({ path, type: 'file', bytes: Buffer.byteLength(text), sha256: digest(text) });
async function* body(text: string) { yield Buffer.from(text); }

test('receives exact bytes into private objects, retaining logical paths without materializing guest paths', async () => {
  const root = await storage();
  const result = await receiveArtifact({ storage: root, manifest: [entry('src/main.ts')], budget: createWorkspaceBudget(root), read: () => body('hello') });
  expect(await readFile(join(result.storagePath, result.files[0]!.object), 'utf8')).toBe('hello');
  expect(result.files[0]).toMatchObject({ path: 'src/main.ts', bytes: 5, sha256: digest('hello') });
  expect(await readdir(result.storagePath)).toEqual(['0']);
});

test('rejects unsafe paths, links, case collisions and parent/file conflicts before reading content', async () => {
  const root = await storage();
  const manifests = [
    [entry('../escape')], [entry('/absolute')], [entry('a\\b')], [entry('a/./b')],
    [entry('a\u0000b')], [{ ...entry('link'), type: 'symlink' }],
    [entry('A'), entry('a')], [entry('a'), entry('a/b')],
    [entry('é'), entry('e\u0301')],
  ];
  for (const manifest of manifests) {
    await expect(receiveArtifact({ storage: root, manifest, read: () => { throw new Error('content should not be read'); } })).rejects.toThrow('artifact_manifest');
  }
  expect(await readdir(root)).toEqual([]);
});

test('rejects truncated, oversized and corrupted bodies without leaving a completed artifact', async () => {
  const root = await storage();
  for (const text of ['hell', 'hello!', 'HELLO']) {
    await expect(receiveArtifact({ storage: root, manifest: [entry('file')], budget: createWorkspaceBudget(root), read: () => body(text) })).rejects.toThrow('artifact_content');
    expect(await readdir(root)).toEqual([]);
  }
});

test('enforces file and total byte budgets before transfer and removes partial transfers on failure', async () => {
  const root = await storage();
  for (const limits of [{ files: 1, bytes: 9 }, { files: 1, bytes: 20 }]) {
    await expect(receiveArtifact({ storage: root, manifest: [entry('a'), entry('b')], limits, read: () => body('hello') })).rejects.toThrow('artifact_capacity');
  }
  await expect(receiveArtifact({ storage: root, manifest: [entry('a')], limits: { files: 2, bytes: 4 }, read: () => body('hello') })).rejects.toThrow('artifact_capacity');
  await expect(receiveArtifact({ storage: root, manifest: [entry('a/b/c')], limits: { files: 2, bytes: 20, entries: 2 }, read: () => body('hello') })).rejects.toThrow('artifact_capacity');
  await expect(receiveArtifact({ storage: root, manifest: [entry('a')], limits: { files: 2, bytes: 20, fileBytes: 4 }, read: () => body('hello') })).rejects.toThrow('artifact_capacity');
  async function* broken() { yield Buffer.from('he'); throw new Error('transport_lost'); }
  await expect(receiveArtifact({ storage: root, manifest: [entry('a')], read: broken })).rejects.toThrow('transport_lost');
  expect(await readdir(root)).toEqual([]);
});


test('rejects a linked storage root and cleans a transfer cancelled between frames', async () => {
  const root = await storage();
  const alias = join(root, 'alias');
  await symlink(root, alias);
  await expect(receiveArtifact({ storage: alias, manifest: [], read: () => body('') })).rejects.toThrow('artifact_storage');
  await rm(alias);
  const controller = new AbortController();
  async function* interrupted() { yield Buffer.from('he'); controller.abort(new Error('cancelled')); yield Buffer.from('llo'); }
  await expect(receiveArtifact({ storage: root, manifest: [entry('a')], read: interrupted, signal: controller.signal })).rejects.toThrow('cancelled');
  expect(await readdir(root)).toEqual([]);
});
