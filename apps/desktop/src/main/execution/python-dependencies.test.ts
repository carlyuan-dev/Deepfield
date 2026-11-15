import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { preparePythonDependencies } from './python-dependencies.js';
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const files = (text: string) => [{ path: 'requirements.txt', contentBase64: Buffer.from(text).toString('base64') }];
afterEach(() => vi.unstubAllGlobals());

it('accepts only a bounded complete fixed-version list and performs no download on rejection/cancellation', async () => {
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  for (const requirement of ['requests>=2', '-r other.txt', 'pkg @ https://example.com/pkg.whl', 'pkg[extra]==1.0', 'pkg==1.0; python_version>"3"', 'pkg==1.0\nPKG==2.0', 'pkg==1.*']) {
    await expect(preparePythonDependencies({ files: files(requirement), cache: '/unused', signal: new AbortController().signal })).rejects.toThrow('python_dependencies_requirements');
  }
  const controller = new AbortController(); controller.abort();
  await expect(preparePythonDependencies({ files: files('idna==3.10'), cache: '/unused', signal: controller.signal })).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
});

it('downloads verified wheels, reuses cache, repairs tampering, and binds readiness to the source and manifest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'python-dependencies-'));
  const content = Buffer.from('wheel transport fixture'); const digest = hash(content);
  const url = 'https://files.pythonhosted.org/packages/ab/idna-3.10-py3-none-any.whl';
  const metadata = { urls: [{ filename: 'idna-3.10-py3-none-any.whl', packagetype: 'bdist_wheel', yanked: false, size: content.length, digests: { sha256: digest }, url }] };
  const fetcher = vi.fn(async (input: string) => new Response(input.includes('pypi.org/') ? JSON.stringify(metadata) : content));
  vi.stubGlobal('fetch', fetcher);
  try {
    const options = { files: files('idna==3.10\n'), cache: root, signal: new AbortController().signal };
    const first = await preparePythonDependencies(options);
    expect(first?.wheels[0]).toMatchObject({ filename: 'idna-3.10-py3-none-any.whl', sha256: digest, contentBase64: content.toString('base64') });
    expect(first?.requirements).toBe(`idna==3.10 --hash=sha256:${digest}\n`);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await preparePythonDependencies(options)).toEqual(first);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await writeFile(join(root, 'wheels', digest), 'corrupted');
    expect(await preparePythonDependencies(options)).toEqual(first);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(await readFile(join(root, 'wheels', digest))).toEqual(content);
    const changed = await preparePythonDependencies({ ...options, files: [...options.files, { path: 'main.py', contentBase64: Buffer.from('print(1)').toString('base64') }] });
    expect(changed?.preparationId).not.toBe(first?.preparationId);
    expect((await preparePythonDependencies({ ...options, files: files('# comment\nidna==3.10\n') }))?.preparationId).not.toBe(first?.preparationId);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('rejects redirects, foreign endpoints, oversized packages and digest mismatches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'python-dependencies-reject-'));
  const options = { files: files('idna==3.10'), cache: root, signal: new AbortController().signal };
  try {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 302, headers: { location: 'https://evil.test/' } })));
    await expect(preparePythonDependencies(options)).rejects.toThrow('python_dependencies_http');
    for (const delta of [{ url: 'https://evil.test/idna.whl' }, { size: 5 * 1024 * 1024 }, { digests: { sha256: '0'.repeat(64) } }]) {
      vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(url.includes('pypi.org/') ? JSON.stringify({ urls: [{ filename: 'idna-3.10-py3-none-any.whl', packagetype: 'bdist_wheel', yanked: false, size: 3, digests: { sha256: hash('abc') }, url: 'https://files.pythonhosted.org/packages/ab/idna-3.10-py3-none-any.whl', ...delta }] }) : 'abc')));
      await expect(preparePythonDependencies(options)).rejects.toThrow('python_dependencies_');
      await rm(join(root, 'manifests'), { recursive: true, force: true });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('bounds accumulated content and manifest cache entries by removing oldest downloads only', async () => {
  const { mkdir, utimes } = await import('node:fs/promises');
  const { prunePythonDependencyCache } = await import('./python-dependencies.js');
  const root = await mkdtemp(join(tmpdir(), 'python-dependency-cache-'));
  try {
    await mkdir(join(root, 'wheels')); await mkdir(join(root, 'manifests'));
    const old = join(root, 'wheels', '1'.repeat(64)), recent = join(root, 'wheels', '2'.repeat(64));
    await writeFile(old, Buffer.alloc(20)); await writeFile(recent, Buffer.alloc(20));
    await utimes(old, 1, 1); await utimes(recent, 2, 2);
    await prunePythonDependencyCache(root, 25, 1);
    await expect(readFile(old)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(recent)).toHaveLength(20);
  } finally { await rm(root, { recursive: true, force: true }); }
});
