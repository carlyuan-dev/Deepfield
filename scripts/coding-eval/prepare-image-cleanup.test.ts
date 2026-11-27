import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test, vi } from 'vitest';
import * as filesystem from 'node:fs/promises';
import { boundedCommand } from './bounded-command.js';
import { openDockerChannel } from './docker-channel.js';
import { prepareCodingImage } from './prepare-image.js';
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, chmod: vi.fn(actual.chmod) };
});
vi.mock('./bounded-command.js', () => ({ boundedCommand: vi.fn() }));
vi.mock('./docker-channel.js', () => ({ openDockerChannel: vi.fn() }));

test.each(['build', 'toolchain', 'permissions'])('preparation preserves its %s failure and cleans owned directories without following links', async stage => {
  const root = await mkdtemp(join(tmpdir(), 'prepare-cleanup-'));
  const storage = join(root, 'storage'), outside = join(root, 'outside');
  await mkdir(storage); await mkdir(outside); await writeFile(join(outside, 'keep'), 'original'); await chmod(outside, 0o555);
  const failure = new Error(`original_${stage}_failure`);
  const { chmod: actualChmod } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(filesystem.chmod).mockImplementation(async (path, mode) => {
    if (stage === 'permissions' && String(path).endsWith('/readonly') && mode === 0o555) throw failure;
    await actualChmod(path, mode);
  });
  const content = Buffer.from('source\n');
  const files = [{ path: 'readonly/nested/file.txt', bytes: content.length, sha256: createHash('sha256').update(content).digest('hex'), mode: 0o100644 }];
  const directories = [{ path: 'readonly', mode: 0o555 }, { path: 'readonly/nested', mode: 0o555 }];
  const frames = [
    { kind: 'prepareBegin', version: 2, count: 1, directoryCount: 2, totalBytes: content.length, manifestBytes: Buffer.byteLength(JSON.stringify({ files, directories })) },
    { kind: 'prepareManifest', offset: 0, files }, { kind: 'prepareDirectories', offset: 0, directories }, { kind: 'prepareManifestEnd' },
    { kind: 'prepareData', index: 0, offset: 0, data: content.toString('base64') }, { kind: 'prepareFileEnd', index: 0, bytes: content.length }, { kind: 'prepareEnd' },
  ][Symbol.iterator]();
  vi.mocked(openDockerChannel).mockReturnValue({ channel: { async send() {}, async next() { return frames.next().value!; } }, async complete() {}, destroy() {} });
  vi.mocked(boundedCommand).mockImplementation(async (command, args) => {
    // Asset extraction is independent of the cleanup behavior under test.
    if (command === 'python3' && args.includes('context')) await mkdir(args[args.indexOf('--output') + 1]!);
    if (args[0] === 'image' && args[1] === 'inspect') return Buffer.from(JSON.stringify([{ Id: 'sha256:' + 'a'.repeat(64), Os: 'linux', Architecture: 'amd64', Config: {} }]));
    if (stage === 'toolchain' && args[0] === 'run') throw failure;
    if (args[0] === 'build') {
      const [name] = await readdir(storage);
      await symlink(outside, join(storage, name!, 'outside-link'));
      if (stage === 'build') throw failure;
    }
    return Buffer.alloc(0);
  });
  try {
    await expect(prepareCodingImage({ officialImage: 'fixture', baseCommit: 'b'.repeat(40), storage, dockerHost: 'fixture' })).rejects.toBe(failure);
    expect(await readdir(storage)).toEqual([]);
    expect((await lstat(outside)).mode & 0o777).toBe(0o555);
    expect(await readdir(outside)).toEqual(['keep']);
  } finally {
    vi.mocked(filesystem.chmod).mockImplementation(actualChmod);
    vi.clearAllMocks();
    // Also allows the regression's red run to clean its fixture reliably.
    async function unlock(path: string) { const info = await lstat(path); if (!info.isDirectory()) return; await chmod(path, 0o700); for (const name of await readdir(path)) await unlock(join(path, name)); }
    await unlock(root); await rm(root, { recursive: true, force: true });
  }
});
