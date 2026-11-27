import { symlink } from 'node:fs/promises';
import { receiveWorkspaceDelivery, validateWorkspaceDelivery } from '../../apps/desktop/src/main/execution/workspace-delivery.js';
import { mkdtemp, mkdir, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { dockerController } from './docker-controller-source.js';
import { openDockerChannel } from './docker-channel.js';
import { createWorkspaceManifest, sendWorkspace, receiveWorkspace, checkpointWorkspaceSource } from '../../apps/desktop/src/main/execution/workspace-transfer.js';
import { WorkspaceContentStore } from '../../apps/desktop/src/main/execution/workspace-content-store.js';
import { workspaceDigest, workspaceReference, readWorkspaceEntry } from '../../apps/desktop/src/main/execution/workspace-checkpoint.js';
import { WORKSPACE_POLICY_VERSION } from '../../apps/desktop/src/main/execution/limits.js';

test('Docker controller streams exact content and reuses only session-authorized checkpoint objects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docker-stream-protocol-'));
  const volume = join(root, 'volume'), image = join(root, 'image'), git = join(root, 'git'), group = join(root, 'host');
  for (const path of [volume, image, git, group]) await mkdir(path, { mode: 0o700 });
  await mkdir(join(image, '.git')); await writeFile(join(image, 'file'), 'before'); await chmod(join(image, 'file'), 0o755);
  const data = Buffer.from('before'), sha256 = createHash('sha256').update(data).digest('hex');
  const manifest = createWorkspaceManifest([{ path: 'file', kind: 'file', mode: 0o755, bytes: data.length, sha256 }]);
  const identity = { runId: 'protocol-run', generation: 'protocol-generation' }, signal = new AbortController().signal;
  const store = new WorkspaceContentStore(group); await store.initialize();
  const authorization = store.createAuthorization(identity, { revision: 0, digest: workspaceDigest(manifest.entries), entries: manifest.entries });
  // Real production Python functions run on temporary directories. Only Docker
  // process discovery, root-only Git mount ownership and Linux tool admission
  // are adapted here. Tool admission has separate real VM/Docker smoke coverage.
  const code = (await dockerController()).replaceAll('/volume', volume).replaceAll('/testbed', image).replaceAll('/baseline-git', git)
    .replace(`os.chown('${git}', 1000, 1000)`, `os.chown('${git}', 1000, 1000) if os.getuid() == 0 else None`)
    .replace(/main_control\(\)\s*$/u, 'quiesce=lambda:None\nverify_coding_toolchain=lambda **_: {}\nmain_control()');
  const connect = () => openDockerChannel('python3', ['-I', '-S', '-c', code], '', signal);
  let requested = 0;
  try {
    for (const policy of [undefined, WORKSPACE_POLICY_VERSION + 1]) {
      const rejected = connect();
      try {
        await rejected.channel.send({ version: 2, ...identity, action: 'prepare', workspacePolicy: policy, mode: 'interactive', workspaceTransfer: true });
        await expect(rejected.channel.next()).rejects.toThrow('workspace_policy_version');
      } finally { rejected.destroy(); }
    }
    const preparing = connect();
    try {
      await preparing.channel.send({ version: 2, ...identity, action: 'prepare', workspacePolicy: WORKSPACE_POLICY_VERSION, mode: 'interactive', workspaceTransfer: true, verifyImageBaseline: true });
      expect(await preparing.channel.next()).toMatchObject({ kind: 'workspaceReady', protocol: 2 });
      await sendWorkspace({ manifest, async *read() { yield data; } }, preparing.channel, identity, signal);
      expect(await preparing.channel.next()).toMatchObject({ kind: 'prepared' }); await preparing.complete();
    } finally { preparing.destroy(); }
    for (let sequence = 1; sequence <= 2; sequence++) {
      const connection = connect(), operationId = `checkpoint-${sequence}`;
      try {
        await connection.channel.send({ version: 2, ...identity, action: 'checkpoint', sequence, operationId });
        const channel = { next: connection.channel.next, send: async (frame: Record<string, unknown>) => { if (frame.kind === 'workspaceNeed' && frame.index !== undefined) requested++; await connection.channel.send(frame); } };
        const tree = await receiveWorkspace(channel, identity, signal, store, { kind: 'checkpoint', id: operationId, generation: identity.generation }, operationId, authorization);
        const bytes: Buffer[] = []; for await (const chunk of readWorkspaceEntry(tree.entries[0]!)) bytes.push(Buffer.from(chunk));
        expect(Buffer.concat(bytes)).toEqual(data); expect(tree.entries[0]?.mode).toBe(0o755);
        const result = await connection.channel.next();
        expect(result).toMatchObject({ kind: 'operation', ok: true, result: { revision: 0, digest: tree.digest } });
        expect(Object.keys(result.result as object).sort()).toEqual(['digest', 'revision']);
        expect(tree[workspaceReference]).toBeDefined(); expect(checkpointWorkspaceSource(tree).manifest.entries).toEqual(manifest.entries);
        await connection.complete();
      } finally { connection.destroy(); }
    }
    expect(requested).toBe(1);
    // A real test-like workload may leave unsupported links. The checkpoint
    // remains strict; only the final export emits a safe, complete projection.
    await writeFile(join(volume, 'work/file'), 'after');
    await writeFile(join(volume, 'work/new.py'), 'new source');
    await mkdir(join(volume, 'work/.pytest_cache'));
    await writeFile(join(volume, 'work/.pytest_cache/state'), 'cache');
    await symlink('/private/secret-that-does-not-exist', join(volume, 'work/absolute'));
    await symlink('missing-target', join(volume, 'work/dangling'));
    for (let index = 0; index < 300; index++) await symlink('missing-target', join(volume, 'work', `side-${String(index).padStart(3, '0')}`));
    const checkpoint = connect();
    try {
      await checkpoint.channel.send({ version: 2, ...identity, action: 'checkpoint', sequence: 3, operationId: 'strict-checkpoint' });
      expect(await checkpoint.channel.next()).toMatchObject({ kind: 'operation', ok: false });
      await checkpoint.complete();
    } finally { checkpoint.destroy(); }
    const exporting = connect(), operationId = 'final-close';
    try {
      await exporting.channel.send({ version: 2, ...identity, action: 'export', sequence: 4, operationId });
      expect(await exporting.channel.next()).toMatchObject({ kind: 'quiescent' });
      const receipt = await receiveWorkspaceDelivery(exporting.channel, { ...identity, operationId }, signal);
      const tree = await receiveWorkspace(exporting.channel, identity, signal, store, { kind: 'transfer', id: operationId, generation: identity.generation }, operationId, authorization);
      const delivery = validateWorkspaceDelivery(receipt, { revision: 0, entries: manifest.entries, digest: workspaceDigest(manifest.entries) }, tree, { ...identity, operationId, revision: 0 });
      expect(delivery.entries.filter(row => row.kind === 'symlink')).toHaveLength(302);
      expect(delivery.entries.filter(row => row.path === 'absolute' || row.path === 'dangling').map(row => [row.path, row.target])).toEqual([
        ['absolute', '/private/secret-that-does-not-exist'], ['dangling', 'missing-target']]);
      expect(tree.entries.map(row => row.path)).toEqual(['.pytest_cache', '.pytest_cache/state', 'file', 'new.py']);
      const actual = new Map<string, string>();
      for (const row of tree.entries) {
        if (row.kind !== 'file') continue;
        const chunks: Buffer[] = []; for await (const chunk of readWorkspaceEntry(row)) chunks.push(Buffer.from(chunk));
        actual.set(row.path, Buffer.concat(chunks).toString());
      }
      expect(Object.fromEntries(actual)).toEqual({ '.pytest_cache/state': 'cache', file: 'after', 'new.py': 'new source' });
      expect(await exporting.channel.next()).toMatchObject({ kind: 'exportEnd' });
      await exporting.complete();
    } finally { exporting.destroy(); }

  } finally { await rm(root, { recursive: true, force: true }); }
}, 20_000);
