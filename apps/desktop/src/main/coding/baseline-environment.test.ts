import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { baselineEnvironment, nativeBaselineEnvironment } from './baseline-environment.js';

it('binds actual component bytes independently of their paths and detects changed or linked components', async () => {
  const root = await mkdtemp(join(tmpdir(), 'baseline-environment-'));
  try {
    const one = join(root, 'one'), two = join(root, 'two'); await writeFile(one, 'fixed bytes'); await writeFile(two, 'fixed bytes');
    const runtime = (file: string) => ({ executable: file, kernel: file, supervisor: file });
    const first = await nativeBaselineEnvironment(runtime(one));
    expect(await nativeBaselineEnvironment(runtime(two))).toBe(first);
    await writeFile(two, 'changed bytes'); expect(await nativeBaselineEnvironment(runtime(two))).not.toBe(first);
    const link = join(root, 'link'); await symlink(one, link);
    await expect(nativeBaselineEnvironment(runtime(link))).rejects.toThrow();
    expect(baselineEnvironment(first, { files: [] })).not.toBe(baselineEnvironment('f'.repeat(64), { files: [] }));
    expect(() => baselineEnvironment('/runtime/path', { files: [] })).toThrow('execution_environment_unavailable');
  } finally { await rm(root, { recursive: true, force: true }); }
});
