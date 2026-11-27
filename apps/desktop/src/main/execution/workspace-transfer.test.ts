import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { createWorkspaceManifest, sendWorkspace, type WorkspaceSource } from './workspace-transfer.js';

const sha = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const identity = { runId: 'root', generation: 'one' };

function receiver() {
  const replies: Record<string, unknown>[] = [];
  const chunks: Buffer[] = [];
  let transferId: unknown;
  let accepted = false;
  return {
    chunks, get accepted() { return accepted; },
    async send(frame: Record<string, unknown>) {
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(1024 * 1024);
      transferId = frame.transferId;
      const ack = (step: string, offset: number, index?: unknown) => replies.push({ ...identity, kind: 'workspaceAck', transferId, step, offset, ...(index !== undefined ? { index } : {}) });
      if (frame.kind === 'workspaceBegin') ack('begin', 0);
      if (frame.kind === 'workspaceManifest') ack('manifest', (frame.offset as number) + (frame.entries as unknown[]).length);
      if (frame.kind === 'workspaceManifestEnd') replies.push({ ...identity, kind: 'workspaceNeed', transferId, index: 1 });
      if (frame.kind === 'workspaceChunk') {
        const value = Buffer.from(frame.data as string, 'base64');
        expect(value.length).toBeLessThanOrEqual(256 * 1024);
        expect(frame.offset).toBe(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
        chunks.push(value); ack('chunk', (frame.offset as number) + value.length, frame.index);
      }
      if (frame.kind === 'workspaceFileEnd') { ack('file', chunks.reduce((sum, chunk) => sum + chunk.length, 0), frame.index); replies.push({ ...identity, kind: 'workspaceNeed', transferId, done: true }); }
      if (frame.kind === 'workspaceEnd') { accepted = true; replies.push({ ...identity, kind: 'workspaceAccepted', transferId, digest: frame.digest }); }
    },
    async next() { const value = replies.shift(); if (!value) throw new Error('missing reply'); return value; },
  };
}

function source(data: Buffer): WorkspaceSource {
  return { manifest: createWorkspaceManifest([
    { path: 'assets', kind: 'directory', bytes: 0, mode: 0o750 },
    { path: 'assets/fixture.bin', kind: 'file', mode: 0o644, bytes: data.length, sha256: sha(data) },
  ]), async *read() { yield data; } };
}

test('streamed import preserves binary content and never sends a whole-file frame', async () => {
  const data = Buffer.alloc(1024 * 1024, 0x80); data[47] = 0;
  const target = receiver();
  await sendWorkspace(source(data), target, identity, new AbortController().signal);
  expect(Buffer.concat(target.chunks)).toEqual(data);
  expect(target.accepted).toBe(true);
});

test('changed source bytes fail before the receiver can publish the workspace', async () => {
  const input = source(Buffer.from('original'));
  input.read = async function* () { yield Buffer.from('modified'); };
  const target = receiver();
  await expect(sendWorkspace(input, target, identity, new AbortController().signal)).rejects.toThrow('workspace_source_changed');
  expect(target.accepted).toBe(false);
});

test('manifest rejects path aliases, missing parents and inline file bodies', () => {
  const row = source(Buffer.from('a')).manifest.entries[1]!;
  expect(() => createWorkspaceManifest([row])).toThrow();
  expect(() => createWorkspaceManifest([{ path: 'assets', kind: 'directory', bytes: 0, mode: 0o755 }, row, { ...row, path: 'assets/FIXTURE.bin' }])).toThrow();
  expect(() => createWorkspaceManifest([{ ...row, path: 'inline', contentBase64: 'YQ==' } as typeof row])).toThrow();
});

test('cancelled transfer and mismatched acknowledgements never reach publication', async () => {
  const target = receiver(), controller = new AbortController(); controller.abort();
  await expect(sendWorkspace(source(Buffer.from('a')), target, identity, controller.signal)).rejects.toThrow();
  const wrong = receiver();
  await expect(sendWorkspace(source(Buffer.from('a')), { send: wrong.send, next: async () => ({ ...identity, generation: 'other', kind: 'workspaceAck' }) }, identity, new AbortController().signal)).rejects.toThrow('workspace_transfer_reply');
  expect(target.accepted || wrong.accepted).toBe(false);
});

test('cancellation interrupts an in-flight source read without waiting for more bytes', async () => {
  const controller = new AbortController(), target = receiver();
  let entered!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const input = source(Buffer.from('a'));
  input.read = async function* () { entered(); await gate; yield Buffer.from('a'); };
  const pending = sendWorkspace(input, target, identity, controller.signal);
  try {
    await reading; controller.abort(new Error('cancel-mid-read'));
    await expect(Promise.race([pending, new Promise((_, reject) => setTimeout(() => reject(new Error('cancellation-did-not-settle')), 100))])).rejects.toThrow('cancel-mid-read');
    expect(target.accepted).toBe(false);
  } finally { release(); await pending.catch(() => {}); }
});

test('checkpoint reception requests no bytes for content in its authorized session baseline', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { WorkspaceContentStore } = await import('./workspace-content-store.js');
  const { receiveWorkspace } = await import('./workspace-transfer.js');
  const { workspaceDigest } = await import('./workspace-checkpoint.js');
  const root = await mkdtemp(join(tmpdir(), 'workspace-reuse-'));
  try {
    const store = new WorkspaceContentStore(root); await store.initialize();
    const data = Buffer.from('shared exact bytes');
    const entry = { path: 'one', kind: 'file' as const, mode: 0o644, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
    await store.put(entry, (async function* () { yield data; })());
    const manifest = createWorkspaceManifest([entry, { ...entry, path: 'two' }]);
    const identity = { runId: 'run', generation: 'generation', operationId: 'checkpoint', transferId: 'transfer' };
    const pending = [
      { ...identity, kind: 'workspaceBegin', revision: 0, digest: manifest.digest, entryCount: 2, totalBytes: 2 * data.length, manifestBytes: Buffer.byteLength(JSON.stringify(manifest.entries)) },
      { ...identity, kind: 'workspaceManifest', offset: 0, entries: manifest.entries },
      { ...identity, kind: 'workspaceManifestEnd' }, { ...identity, kind: 'workspaceEnd', digest: manifest.digest },
    ];
    const requests: Record<string, unknown>[] = [];
    const authorization = store.createAuthorization(identity, { revision: 0, entries: [entry], digest: workspaceDigest([entry]) });
    const checkpoint = await receiveWorkspace({ send: async frame => { requests.push(frame); }, next: async () => pending.shift()! }, identity,
      new AbortController().signal, store, { kind: 'checkpoint', id: 'checkpoint', generation: 'generation' }, 'checkpoint', authorization);
    expect(checkpoint.digest).toBe(workspaceDigest(manifest.entries));
    expect(requests.filter(frame => frame.kind === 'workspaceNeed')).toEqual([{ version: 2, ...identity, kind: 'workspaceNeed', done: true }]);
    expect(JSON.stringify(checkpoint)).not.toContain('contentBase64');
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('a sibling cannot obtain another sibling private content by declaring its hash without sending bytes', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { WorkspaceContentStore } = await import('./workspace-content-store.js');
  const { receiveWorkspace } = await import('./workspace-transfer.js'); const { workspaceDigest } = await import('./workspace-checkpoint.js');
  const root = await mkdtemp(join(tmpdir(), 'workspace-sibling-scope-'));
  try {
    const store = new WorkspaceContentStore(root); await store.initialize();
    const secret = Buffer.from('sibling A private content'), entry = { path: 'secret.txt', kind: 'file' as const, mode: 0o600, bytes: secret.length, sha256: sha(secret) };
    await store.put(entry, (async function* () { yield secret; })());
    await store.pin({ revision: 1, digest: workspaceDigest([entry]), entries: [entry] }, { kind: 'checkpoint', id: 'sibling-A', generation: 'A' });
    const manifest = createWorkspaceManifest([entry], 1), identity = { runId: 'sibling-B', generation: 'B', operationId: 'checkpoint-B', transferId: 'transfer-B' };
    const frames: Record<string, unknown>[] = [
      { ...identity, kind: 'workspaceBegin', revision: 1, digest: manifest.digest, entryCount: 1, totalBytes: secret.length, manifestBytes: Buffer.byteLength(JSON.stringify(manifest.entries)) },
      { ...identity, kind: 'workspaceManifest', offset: 0, entries: manifest.entries }, { ...identity, kind: 'workspaceManifestEnd' },
      { ...identity, kind: 'workspaceEnd', digest: manifest.digest },
    ];
    const sent: Record<string, unknown>[] = [];
    await expect(receiveWorkspace({ send: async frame => { sent.push(frame); }, next: async () => frames.shift()! }, identity,
      new AbortController().signal, store, { kind: 'checkpoint', id: 'checkpoint-B', generation: 'B' }, 'checkpoint-B')).rejects.toThrow();
    expect(sent).toContainEqual(expect.objectContaining({ kind: 'workspaceNeed', index: 0 }));
    expect(sent.some(frame => frame.kind === 'workspaceAccepted')).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('new content requires byte proof before repeated checkpoints can reuse it, and explicit host baselines can grant it', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { WorkspaceContentStore } = await import('./workspace-content-store.js');
  const { receiveWorkspace } = await import('./workspace-transfer.js'); const { workspaceDigest } = await import('./workspace-checkpoint.js');
  const root = await mkdtemp(join(tmpdir(), 'workspace-content-proof-'));
  try {
    const store = new WorkspaceContentStore(root); await store.initialize();
    const data = Buffer.from('verified new bytes'), entry = { path: 'result', kind: 'file' as const, mode: 0o600, bytes: data.length, sha256: sha(data) };
    await store.put(entry, (async function* () { yield data; })()); // unrelated group content grants no receiver rights
    const manifest = createWorkspaceManifest([entry], 1), identity = { runId: 'receiver', generation: 'generation' };
    const authorization = store.createAuthorization(identity);
    async function receive(operationId: string, scope = authorization) {
      const envelope = { ...identity, operationId, transferId: operationId };
      const frames: Record<string, unknown>[] = [
        { ...envelope, kind: 'workspaceBegin', revision: 1, digest: manifest.digest, entryCount: 1, totalBytes: data.length, manifestBytes: Buffer.byteLength(JSON.stringify(manifest.entries)) },
        { ...envelope, kind: 'workspaceManifest', offset: 0, entries: manifest.entries }, { ...envelope, kind: 'workspaceManifestEnd' },
      ];
      let transferred = 0;
      const checkpoint = await receiveWorkspace({ next: async () => { const value = frames.shift(); if (!value) throw new Error('missing_frame'); return value; },
        send: async frame => {
          if (frame.kind !== 'workspaceNeed') return;
          if (frame.done) frames.push({ ...envelope, kind: 'workspaceEnd', digest: manifest.digest });
          else {
            transferred += data.length;
            frames.push({ ...envelope, kind: 'workspaceChunk', index: frame.index, offset: 0, data: data.toString('base64') }, { ...envelope, kind: 'workspaceFileEnd', index: frame.index });
          }
        } }, identity, new AbortController().signal, store, { kind: 'checkpoint', id: operationId, generation: identity.generation }, operationId, scope);
      return { transferred, checkpoint };
    }
    const first = await receive('first'); expect(first.transferred).toBe(data.length);
    expect((await receive('repeat')).transferred).toBe(0);
    const baseline = { revision: 1, entries: [entry], digest: workspaceDigest([entry]) };
    const granted = store.createAuthorization(identity); store.grantBaseline(granted, baseline);
    expect((await receive('host-merged-baseline', granted)).transferred).toBe(0);
    const other = store.createAuthorization({ ...identity, generation: 'other' }, baseline);
    await expect(receive('wrong-generation', other)).rejects.toThrow('workspace_content_unauthorized');
  } finally { await rm(root, { recursive: true, force: true }); }
});
