import { mkdtemp, mkdir, readFile, readlink, lstat, writeFile, symlink, link, stat, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { rootCertificates } from 'node:tls';
import { createHash } from 'node:crypto';
import { prepareWorkspaceSnapshot } from './workspace-snapshot.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'coding-copy-'));
  roots.push(root);
  const source = join(root, 'project');
  const storage = join(root, 'private');
  await mkdir(source); await mkdir(storage);
  return { root, source, storage };
}

test('copies current unsaved-to-git source independently and records baseline for later conflicts', async () => {
  const { source, storage } = await fixture();
  await mkdir(join(source, 'src'));
  await mkdir(join(source, 'empty-assets'));
  await writeFile(join(source, 'src/main.ts'), 'export const value = 2;\n');
  const snapshot = await prepareWorkspaceSnapshot({ forbiddenRoots: [], source, storage });
  expect(await readdir(join(snapshot.copyPath, 'empty-assets'))).toEqual([]);
  const copied = join(snapshot.copyPath, 'src/main.ts');
  expect(await readFile(copied, 'utf8')).toBe('export const value = 2;\n');
  expect((await stat(copied)).ino).not.toBe((await stat(join(source, 'src/main.ts'))).ino);
  await writeFile(copied, 'changed');
  expect(await readFile(join(source, 'src/main.ts'), 'utf8')).toBe('export const value = 2;\n');
  expect(snapshot.files[0]).toMatchObject({ path: 'src/main.ts', bytes: 24 });
  expect(snapshot.files[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.parse(await readFile(join(snapshot.storagePath, 'manifest.json'), 'utf8'))).toEqual(snapshot);
});

test('omits credentials, git, source links and special dependency layouts with explicit reasons', async () => {
  const { root, source, storage } = await fixture();
  await writeFile(join(root, 'secret'), 'do not import');
  await writeFile(join(source, 'main.py'), 'print(1)');
  await writeFile(join(source, '.env.local'), 'KEY=secret');
  await writeFile(join(source, '.npmrc'), 'token=secret');
  await mkdir(join(source, '.git')); await mkdir(join(source, '.venv'));
  await symlink(join(root, 'secret'), join(source, 'outside'));
  const snapshot = await prepareWorkspaceSnapshot({ forbiddenRoots: [], source, storage });
  expect(await readdir(snapshot.copyPath)).toEqual(['main.py']);
  expect(snapshot.omitted).toEqual(expect.arrayContaining([
    { path: '.env.local', reason: 'protected' }, { path: '.git', reason: 'protected' },
    { path: '.npmrc', reason: 'protected' }, { path: '.venv', reason: 'dependency_environment' },
    { path: 'outside', reason: 'symbolic_link' },
  ]));
});

test('never imports hard linked files that can alias content outside the workspace', async () => {
  const { root, source, storage } = await fixture();
  await writeFile(join(root, 'secret'), 'secret');
  await link(join(root, 'secret'), join(source, 'aliased.txt'));
  const snapshot = await prepareWorkspaceSnapshot({ forbiddenRoots: [], source, storage });
  expect(snapshot.files).toEqual([]);
  expect(snapshot.omitted).toContainEqual({ path: 'aliased.txt', reason: 'hard_link' });
});

test('fails before publishing an incomplete workspace when capacity or cancellation is reached', async () => {
  const { source, storage } = await fixture();
  await writeFile(join(source, 'a.txt'), '123456');
  await expect(prepareWorkspaceSnapshot({ forbiddenRoots: [], source, storage, limits: { files: 10, bytes: 5 } })).rejects.toThrow('capacity');
  expect(await readdir(storage)).toEqual([]);
  await expect(prepareWorkspaceSnapshot({ forbiddenRoots: [], source, storage, signal: AbortSignal.abort() })).rejects.toThrow();
  expect(await readdir(storage)).toEqual([]);
});

test('rejects storage nested in the source and symlink directory selections', async () => {
  const { root, source, storage } = await fixture();
  await mkdir(join(source, 'copies'));
  await expect(prepareWorkspaceSnapshot({ forbiddenRoots: [], source, storage: join(source, 'copies') })).rejects.toThrow('overlap');
  await symlink(source, join(root, 'alias'));
  await expect(prepareWorkspaceSnapshot({ forbiddenRoots: [], source: join(root, 'alias'), storage })).rejects.toThrow('symbolic');
});

test('copies large and empty files without corrupting chunk boundaries', async () => {
  const { source, storage } = await fixture();
  const content = Buffer.alloc(192 * 1024 + 7);
  for (let index = 0; index < content.length; index++) content[index] = index % 251;
  await writeFile(join(source, 'large.dat'), content);
  await writeFile(join(source, 'empty.txt'), '');
  const snapshot = await prepareWorkspaceSnapshot({ forbiddenRoots: [], source, storage });
  expect(await readFile(join(snapshot.copyPath, 'large.dat'))).toEqual(content);
  expect(await readFile(join(snapshot.copyPath, 'empty.txt'), 'utf8')).toBe('');
});

test('file count and directory entries are separate and rejected imports never change the original', async () => {
  const { source, storage } = await fixture();
  await mkdir(join(source, 'first'));
  await mkdir(join(source, 'second'));
  await writeFile(join(source, 'first/a'), 'a');
  await writeFile(join(source, 'second/b'), 'b');
  await expect(prepareWorkspaceSnapshot({ forbiddenRoots: [], source, storage, limits: { files: 1, bytes: 100 } })).rejects.toThrow('capacity');
  expect(await readdir(source)).toEqual(['first', 'second']);
  expect(await readdir(storage)).toEqual([]);
});


test('host-protected data roots are excluded regardless of file names, including when selected directly', async () => {
  const { source, storage } = await fixture();
  const userData = join(source, 'application-data');
  await mkdir(userData);
  await writeFile(join(userData, 'ordinary-name.txt'), 'private conversation');
  await writeFile(join(source, 'main.ts'), 'export {}');
  const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [userData] });
  expect(await readdir(snapshot.copyPath)).toEqual(['main.ts']);
  expect(snapshot.omitted).toContainEqual({ path: 'application-data', reason: 'protected' });
  await expect(prepareWorkspaceSnapshot({ source: userData, storage, forbiddenRoots: [userData] })).rejects.toThrow('protected_source');
});

test('imports pure public certificates and only host-reviewed exact public env bytes', async () => {
  const { source, storage } = await fixture();
  await mkdir(join(source, 'fixtures'));
  const env = 'PUBLIC_TEST_VALUE=fixture\n', pem = rootCertificates[0]!;
  await writeFile(join(source, 'fixtures/.env'), env);
  await writeFile(join(source, 'cacert.pem'), pem);
  const grant = { kind: 'reviewed-public-source' as const, path: 'fixtures/.env', sha256: createHash('sha256').update(env).digest('hex'), source: { url: 'https://example.org/project/blob/' + '1'.repeat(40) + '/fixtures/.env', revision: '1'.repeat(40) } };
  const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [], publicResourceGrants: [grant] });
  expect(snapshot.files.map(file => file.path)).toEqual(['cacert.pem', 'fixtures/.env']);
  expect(await readFile(join(snapshot.copyPath, 'cacert.pem'), 'utf8')).toBe(pem);
  expect(await readFile(join(snapshot.copyPath, 'fixtures/.env'), 'utf8')).toBe(env);
  await writeFile(join(source, 'fixtures/.env'), env + 'TOKEN=secret\n');
  const changed = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [], publicResourceGrants: [grant] });
  expect(changed.omitted).toContainEqual({ path: 'fixtures/.env', reason: 'protected' });
  const ordinary = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
  expect(ordinary.omitted).toContainEqual({ path: 'fixtures/.env', reason: 'protected' });
});

test('rejects certificate disguise, private key mixtures, protected parents and untrusted grant shapes', async () => {
  const { source, storage } = await fixture();
  const pem = rootCertificates[0]!;
  for (const [name, bytes] of Object.entries({ 'key.pem': '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----', 'mixed.pem': pem + '\n-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----', 'comment.pem': '# TOKEN=secret\n' + pem, 'invalid.pem': '-----BEGIN CERTIFICATE-----\naGVsbG8=\n-----END CERTIFICATE-----' })) await writeFile(join(source, name), bytes);
  await mkdir(join(source, '.env'));
  await writeFile(join(source, '.env/cert.pem'), pem);
  const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
  expect(snapshot.files).toEqual([]);
  for (const grant of [
    { kind: 'model-approved', path: '.env', sha256: '0'.repeat(64), source: { url: 'https://example.org/public', revision: '1'.repeat(40) } },
    { kind: 'reviewed-public-source', path: '../.env', sha256: '0'.repeat(64), source: { url: 'https://example.org/public', revision: '1'.repeat(40) } },
    { kind: 'reviewed-public-source', path: '.env', sha256: '0'.repeat(64), source: { url: 'file:///private/secret', revision: 'main' } },
  ]) await expect(prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [], publicResourceGrants: [grant as never] })).rejects.toThrow('public_resource_grant_invalid');
});

test('rejects extra DER bytes hidden inside a certificate PEM envelope', async () => {
  const { source, storage } = await fixture();
  const der = Buffer.from(rootCertificates[0]!.replace(/-----[^\n]+-----|\s/gu, ''), 'base64');
  const smuggled = Buffer.concat([der, Buffer.from('SECRET=hidden')]).toString('base64');
  await writeFile(join(source, 'cacert.pem'), `-----BEGIN CERTIFICATE-----\n${smuggled}\n-----END CERTIFICATE-----\n`);
  const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
  expect(snapshot.files).toEqual([]);
  expect(snapshot.omitted).toEqual([{ path: 'cacert.pem', reason: 'protected' }]);
});

test('imports reviewed certificate bundles with comments but never source aliases or altered approved bytes', async () => {
  const { root, source, storage } = await fixture();
  const content = '# Public fixture certificate bundle\n' + rootCertificates[0]!;
  const grant = { kind: 'reviewed-public-source' as const, path: 'bundle.pem', sha256: createHash('sha256').update(content).digest('hex'), source: { url: 'https://example.org/bundle', revision: '1'.repeat(40) } };
  await writeFile(join(source, grant.path), content);
  await symlink(join(source, grant.path), join(source, 'alias.pem'));
  await writeFile(join(root, 'outside.pem'), rootCertificates[0]!);
  await link(join(root, 'outside.pem'), join(source, 'hard.pem'));
  const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [], publicResourceGrants: [grant] });
  expect(snapshot.files.map(file => file.path)).toEqual(['bundle.pem']);
  expect(await readFile(join(snapshot.copyPath, 'bundle.pem'), 'utf8')).toBe(content);
  expect(snapshot.omitted).toEqual([{ path: 'alias.pem', reason: 'symbolic_link' }, { path: 'hard.pem', reason: 'hard_link' }]);
  await writeFile(join(source, grant.path), content + '# TOKEN=secret\n');
  const changed = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [], publicResourceGrants: [grant] });
  expect(changed.files).toEqual([]);
  expect(changed.omitted).toContainEqual({ path: grant.path, reason: 'protected' });
});


test('preserves internal file and directory links without duplicating targets or following excluded paths', async () => {
  const { source, storage } = await fixture();
  await mkdir(join(source, 'real')); await mkdir(join(source, 'docs'));
  await writeFile(join(source, 'real/file'), 'baseline');
  await writeFile(join(source, '.env'), 'secret');
  await symlink('../real/file', join(source, 'docs/alias'));
  await symlink('real', join(source, 'dir-alias'));
  await symlink('dir-alias/file', join(source, 'chain'));
  await symlink('.env', join(source, 'secret-alias'));
  await symlink('missing/../real/file', join(source, 'missing-hop'));
  await symlink('loop', join(source, 'loop'));
  const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
  expect(snapshot.files.map(row => row.path)).toEqual(['real/file']);
  for (const [path, target] of [['docs/alias', '../real/file'], ['dir-alias', 'real'], ['chain', 'dir-alias/file']]) {
    expect((await lstat(join(snapshot.copyPath, path!))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(snapshot.copyPath, path!))).toBe(target);
  }
  expect(await readFile(join(snapshot.copyPath, 'chain'), 'utf8')).toBe('baseline');
  for (const path of ['secret-alias', 'missing-hop', 'loop']) expect(snapshot.omitted).toContainEqual({ path, reason: 'symbolic_link' });
});
