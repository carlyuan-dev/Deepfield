import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { prepareNodeDependencies, validateNodeDependencyLock, validateNodeDependencies } from './node-dependencies.js';
const integrity = (data: Uint8Array | string) => `sha512-${createHash('sha512').update(data).digest('base64')}`;
const fixture = (data: string) => ({
  manifest: { name: 'fixture', version: '1.0.0', dependencies: { 'is-number': '^7.0.0' } },
  lock: { name: 'fixture', version: '1.0.0', lockfileVersion: 3, packages: {
    '': { name: 'fixture', version: '1.0.0', dependencies: { 'is-number': '^7.0.0' } },
    'node_modules/is-number': { version: '7.0.0', resolved: 'https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz', integrity: integrity(data) },
  } },
});
const files = (manifest: unknown, lock: unknown) => [
  { path: 'package.json', contentBase64: Buffer.from(JSON.stringify(manifest)).toString('base64') },
  { path: 'package-lock.json', contentBase64: Buffer.from(JSON.stringify(lock)).toString('base64') },
];
afterEach(() => vi.unstubAllGlobals());
it('admits the fixed official v3 tree and rejects unsupported install mechanisms before downloads', async () => {
  const { manifest, lock } = fixture('tar fixture');
  expect(validateNodeDependencyLock(JSON.stringify(manifest), JSON.stringify(lock))).toHaveLength(1);
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  const invalid = [
    { ...lock, lockfileVersion: 2 },
    { ...lock, packages: { ...lock.packages, 'node_modules/is-number': { ...lock.packages['node_modules/is-number'], resolved: 'https://evil.test/foo.tgz' } } },
    { ...lock, packages: { ...lock.packages, 'node_modules/is-number': { ...lock.packages['node_modules/is-number'], hasInstallScript: true } } },
    { ...lock, packages: { ...lock.packages, 'node_modules/is-number': { ...lock.packages['node_modules/is-number'], link: true } } },
    { ...lock, packages: { ...lock.packages, 'node_modules/is-number': { ...lock.packages['node_modules/is-number'], integrity: 'sha1-abc' } } },
    { ...lock, packages: { ...lock.packages, 'node_modules/is-number': { ...lock.packages['node_modules/is-number'], optional: true } } },
    { ...lock, packages: { ...lock.packages, 'node_modules/is-number': { ...lock.packages['node_modules/is-number'], cpu: ['arm64'] } } },
  ];
  for (const value of invalid) await expect(prepareNodeDependencies({ files: files(manifest, value), cache: '/unused', signal: new AbortController().signal })).rejects.toThrow('node_dependencies_');
  for (const delta of [{ scripts: { postinstall: 'echo unsafe' } }, { workspaces: ['packages/*'] }]) {
    expect(() => validateNodeDependencyLock(JSON.stringify({ ...manifest, ...delta }), JSON.stringify(lock))).toThrow('node_dependencies_');
  }
  expect(fetcher).not.toHaveBeenCalled();
});
it('verifies SRI on every cache read, repairs corruption and binds the preparation to both manifests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'node-dependencies-'));
  const data = 'verified tar fixture'; const { manifest, lock } = fixture(data);
  const fetcher = vi.fn(async () => new Response(data)); vi.stubGlobal('fetch', fetcher);
  try {
    const options = { files: files(manifest, lock), cache: root, signal: new AbortController().signal };
    const first = await prepareNodeDependencies(options);
    expect(first?.packages).toHaveLength(1); expect(validateNodeDependencies(first!)).toEqual(first);
    expect(await prepareNodeDependencies(options)).toEqual(first); expect(fetcher).toHaveBeenCalledTimes(1);
    const key = createHash('sha256').update(integrity(data)).digest('hex');
    await writeFile(join(root, 'packages', key), 'corrupt');
    expect(await prepareNodeDependencies(options)).toEqual(first); expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await readFile(join(root, 'packages', key), 'utf8')).toBe(data);
    const changed = await prepareNodeDependencies({ ...options, files: files({ ...manifest, description: 'new source' }, lock) });
    expect(changed?.preparationId).not.toBe(first?.preparationId);
    fetcher.mockImplementation(async () => new Response('bad hash'));
    await writeFile(join(root, 'packages', key), 'corrupt');
    await expect(prepareNodeDependencies(options)).rejects.toThrow('node_dependencies_digest_mismatch');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('rejects a combined Python and Node dependency payload above 8 MiB before any helper can launch', async () => {
  const { startInteractiveSession } = await import('./interactive-session.js');
  const root = await mkdtemp(join(tmpdir(), 'combined-dependencies-'));
  const { manifest, lock } = fixture('node package'); vi.stubGlobal('fetch', vi.fn(async () => new Response('node package')));
  try {
    const nodeDependencies = await prepareNodeDependencies({ files: files(manifest, lock), cache: root, signal: new AbortController().signal });
    const bytes = Buffer.alloc(4 * 1024 * 1024, 43), digest = createHash('sha256').update(bytes).digest('hex');
    const pythonDependencies = { version: 1 as const, preparationId: '1'.repeat(64), sourceSha256: '2'.repeat(64), requirementsSha256: '3'.repeat(64),
      requirements: `a==1.0 --hash=sha256:${digest}\nb==1.0 --hash=sha256:${digest}\n`,
      wheels: ['a', 'b'].map(name => ({ filename: `${name}-1.0-py3-none-any.whl`, sha256: digest, contentBase64: bytes.toString('base64') })),
    };
    await expect(startInteractiveSession({ executable: '/must-not-launch', kernel: '/unused', runtimeRoot: '/unused', supervisor: '/unused', storage: root,
      request: { files: [], pythonDependencies, nodeDependencies: nodeDependencies! },
    })).rejects.toMatchObject({ message: 'execution_dependency_limit', receipt: { stop: 'stopped', started: false } });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('rejects an empty lock tree when the project declares dependencies, while accepting a dependency-free project', async () => {
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const manifest = { name: 'fixture', version: '1.0.0', [field]: { 'is-number': '7.0.0' } };
    const lock = { lockfileVersion: 3, packages: { '': manifest } };
    await expect(prepareNodeDependencies({ files: files(manifest, lock), cache: '/unused', signal: new AbortController().signal })).rejects.toThrow('node_dependencies_lock_incomplete');
  }
  const manifest = { name: 'fixture', version: '1.0.0' };
  await expect(prepareNodeDependencies({ files: files(manifest, { lockfileVersion: 3, packages: { '': manifest } }), cache: '/unused', signal: new AbortController().signal })).resolves.toBeUndefined();
  expect(fetcher).not.toHaveBeenCalled();
});
