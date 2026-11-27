import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { prepareWorkspaceSnapshot } from './workspace-snapshot.js';
import { dependencyFiles, snapshotWorkspaceSource } from './workspace-source.js';

test('production source snapshot preserves private directory modes and verifies bytes while streaming', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-source-'));
  try {
    const source = join(root, 'source'), storage = join(root, 'storage');
    await mkdir(source); await mkdir(storage); await mkdir(join(source, 'private'), { mode: 0o700 });
    await writeFile(join(source, 'private/run.sh'), '#!/bin/sh\necho ok\n'); await chmod(join(source, 'private/run.sh'), 0o750);
    const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    const input = snapshotWorkspaceSource(snapshot, new AbortController().signal);
    expect(input.manifest.entries.find(row => row.path === 'private')?.mode).toBe(0o700);
    expect(input.manifest.entries.find(row => row.path === 'private/run.sh')?.mode).toBe(0o750);
    expect((await dependencyFiles(input)).files).toEqual([]);
    await writeFile(join(snapshot.copyPath, 'private/run.sh'), '#!/bin/sh\necho NO\n');
    await expect((async () => { for await (const _ of input.read(input.manifest.entries.findIndex(row => row.path === 'private/run.sh'))) { /* Consume the verified stream. */ } })()).rejects.toThrow('workspace_snapshot_changed');
  } finally { await rm(root, { recursive: true, force: true }); }
});
