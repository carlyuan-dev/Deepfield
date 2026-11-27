import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, chmod, writeFile, rename, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import * as filesystem from 'node:fs/promises';
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, lstat: vi.fn(actual.lstat), rename: vi.fn(actual.rename), open: vi.fn(actual.open) };
});
import { WorkspaceContentStore, createWorkspaceBudget } from './workspace-content-store.js';
import { readWorkspaceEntry, validateWorkspaceCheckpoint, workspaceDigest, workspaceReference, type WorkspaceEntry } from './workspace-checkpoint.js';
const directories: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const root of directories.splice(0)) await rm(root, { recursive: true, force: true }); });
const bytes = Buffer.from([0, 255, 1, 128, 2]);
const row: WorkspaceEntry = { path: 'data.bin', kind: 'file', mode: 0o600, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
const owner = { kind: 'checkpoint' as const, id: 'root', generation: 'one' };
const stream = async function* (value = bytes) { yield value; };
async function setup() { const group = await mkdtemp(join(tmpdir(), 'workspace-content-')); directories.push(group); const store = new WorkspaceContentStore(group); await store.initialize(); return { store, group }; }

test('deduplicated content survives restart and reference ownership is required', async () => {
  const { store, group } = await setup();
  await store.put(row, stream());
  const tree = { revision: 0, digest: workspaceDigest([row]), entries: [row] };
  const root = await store.pin(tree, owner);
  const child = await store.grant(root, { kind: 'session', id: 'child', generation: 'two' });
  expect((await readdir(join(group, 'workspace-content/objects'))).length).toBe(1);
  const restarted = new WorkspaceContentStore(group); await restarted.initialize();
  await expect(restarted.load({ ...root, owner: child.owner })).rejects.toThrow('workspace_owner_mismatch');
  const checkpoint = validateWorkspaceCheckpoint(await restarted.load(child));
  expect(JSON.stringify(checkpoint)).not.toContain('contentBase64');
  const received: Buffer[] = []; for await (const part of readWorkspaceEntry(checkpoint.entries[0]!)) received.push(Buffer.from(part));
  expect(Buffer.concat(received)).toEqual(bytes);
  await expect(restarted.release(root, false)).rejects.toThrow('workspace_owner_unresolved');
  await restarted.release(root, true); await restarted.collect();
  expect(await readFile(join(group, 'workspace-content/objects', row.sha256!))).toEqual(bytes);
  await restarted.release(child, true); await restarted.collect();
  expect(await readdir(join(group, 'workspace-content/objects'))).toEqual([]);
});

test('corrupt incoming or persisted bytes never become readable references', async () => {
  const { store, group } = await setup();
  await expect(store.put(row, stream(Buffer.from('wrong')))).rejects.toThrow('workspace_object_content');
  expect(await readdir(join(group, 'workspace-content/objects'))).toEqual([]);
  await store.put(row, stream());
  const reference = await store.pin({ revision: 0, digest: workspaceDigest([row]), entries: [row] }, owner);
  const path = join(group, 'workspace-content/objects', row.sha256!);
  await chmod(path, 0o600); await writeFile(path, Buffer.alloc(bytes.length)); await chmod(path, 0o400);
  await expect(async () => { for await (const _ of store.read(reference, row.path)) { /* must reject before yielding */ } }).rejects.toThrow('workspace_object_changed');
});

test('atomic write reservations account for concurrent writers and existing group files', async () => {
  const { group } = await setup();
  await writeFile(join(group, 'snapshot.bin'), Buffer.alloc(6));
  const one = createWorkspaceBudget(group, 10), two = createWorkspaceBudget(group, 10);
  const pending = await Promise.allSettled([one.reserve(4), two.reserve(4)]);
  expect(pending.filter(value => value.status === 'fulfilled')).toHaveLength(1);
  expect(pending.filter(value => value.status === 'rejected')).toHaveLength(1);
  for (const value of pending) if (value.status === 'fulfilled') value.value();
  const release = await two.reserve(4); release();
});

test('in-progress durable references retain received objects across collection and restart', async () => {
  const { store, group } = await setup();
  const tree = { revision: 0, digest: workspaceDigest([row]), entries: [row] };
  const hold = await store.hold(tree, { kind: 'transfer', id: 'pending', generation: 'one' });
  await store.put(row, stream());
  const recovered = new WorkspaceContentStore(group); await recovered.initialize(); await recovered.collect();
  expect(await recovered.has(row.sha256!, row.bytes)).toBe(true);
  await expect(recovered.load(hold)).rejects.toThrow('workspace_reference_pending');
  await recovered.release(hold, true); await recovered.collect();
  expect(await recovered.has(row.sha256!, row.bytes)).toBe(false);
});

test('cancellation interrupts a stalled source without publishing an object', async () => {
  const { store, group } = await setup(); const controller = new AbortController();
  let entered!: () => void, finish!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { finish = resolve; });
  const pending = store.put(row, (async function* () { entered(); await gate; yield bytes; })(), controller.signal);
  await reading; controller.abort(new Error('test_cancelled'));
  try { await expect(pending).rejects.toThrow('test_cancelled'); expect(await readdir(join(group, 'workspace-content/objects'))).toEqual([]); }
  finally { finish(); }
});


test('known stop releases only execution generations and preserves durable candidate and Apply owners', async () => {
  const { store } = await setup(); await store.put(row, stream());
  const tree = { revision: 0, digest: workspaceDigest([row]), entries: [row] };
  const stopped = await store.pin(tree, { kind: 'checkpoint', id: 'settled', generation: 'stopped' });
  const unknown = await store.pin(tree, { kind: 'session', id: 'unknown-child', generation: 'unknown' });
  const candidate = await store.pin(tree, { kind: 'candidate', id: 'frozen', generation: 'stopped' });
  const apply = await store.pin(tree, { kind: 'apply', id: 'pending', generation: 'stopped' });
  await store.releaseStoppedGenerations(new Set(['stopped']));
  await expect(store.load(stopped)).rejects.toMatchObject({ code: 'ENOENT' });
  for (const reference of [unknown, candidate, apply]) expect((await store.load(reference)).digest).toBe(tree.digest);
});


test('object publication cannot move a temporary name during a budget sample', async () => {
  const { store, group } = await setup();
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const data = Buffer.alloc(65536, 0x5a), entry = { ...row, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  let bodyReady!: () => void, finishBody!: () => void, sampleEntered!: () => void, publicationAttempt!: () => void;
  const ready = new Promise<void>(resolve => { bodyReady = resolve; }), body = new Promise<void>(resolve => { finishBody = resolve; });
  const sampled = new Promise<void>(resolve => { sampleEntered = resolve; }), publication = new Promise<void>(resolve => { publicationAttempt = resolve; });
  const writing = store.put(entry, (async function* () { yield data; bodyReady(); await body; })());
  await ready;
  const budget = store.budget as typeof store.budget & { mutate?: <T>(work: () => Promise<T>) => Promise<T> };
  if (budget.mutate) {
    const mutate = budget.mutate.bind(budget);
    vi.spyOn(budget, 'mutate').mockImplementation(work => { publicationAttempt(); return mutate(work); });
  }
  vi.spyOn(filesystem, 'rename').mockImplementation(async (...args) => { await actual.rename(...args); publicationAttempt(); });
  vi.spyOn(filesystem, 'lstat').mockImplementation(async (...args) => {
    if (String(args[0]).includes('/objects/.receiving-')) { sampleEntered(); await publication; }
    return actual.lstat(...args);
  });
  const sampling = createWorkspaceBudget(group).reserve(0);
  await sampled; finishBody();
  const results = await Promise.allSettled([writing, sampling]);
  for (const result of results) if (result.status === 'fulfilled' && typeof result.value === 'function') result.value();
  expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
  expect(await readFile(join(group, 'workspace-content/objects', entry.sha256))).toEqual(data);
});


test('three concurrent writers publish 120 complete objects without invalidating budget samples', async () => {
  const { store, group } = await setup();
  await Promise.all(Array.from({ length: 3 }, async (_, writer) => {
    for (let index = 0; index < 40; index++) {
      const data = Buffer.alloc(65536, writer * 40 + index), entry = { ...row, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
      await store.put(entry, (async function* () { yield data; })());
    }
  }));
  expect(await readdir(join(group, 'workspace-content/objects'))).toHaveLength(120);
  await expect(createWorkspaceBudget(group, 120 * 65536).reserve(1)).rejects.toThrow('workspace_storage_limit');
});

test('a writer release cannot remove its charge from a sample that did not observe its new file', async () => {
  const { group } = await setup();
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const canonical = await actual.realpath(group), budget = createWorkspaceBudget(group, 10), release = await budget.reserve(6);
  let entered!: () => void, resume!: () => void;
  const listed = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { resume = resolve; });
  let waiting = true;
  vi.spyOn(filesystem, 'readdir').mockImplementation(async (...args) => {
    const names = await actual.readdir(...args);
    if (String(args[0]) === canonical && waiting) { waiting = false; entered(); await gate; }
    return names;
  });
  const sampling = budget.reserve(5); const rejected = expect(sampling).rejects.toThrow('workspace_storage_limit');
  await listed;
  await actual.writeFile(join(group, 'new-body.bin'), Buffer.alloc(6));
  release(); resume(); await rejected;
  const remaining = await budget.reserve(4); remaining();
});

test('a bounded batch preserves bytes without quadratic directory sampling', async () => {
  const { store, group } = await setup();
  const entries = Array.from({ length: 120 }, (_, index) => {
    const data = Buffer.from(`object-${index}`);
    return { data, entry: { ...row, path: `file-${index}`, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') } };
  });
  vi.mocked(filesystem.lstat).mockClear();
  await store.withWriteReservation(entries.reduce((sum, x) => sum + x.entry.bytes, 0), async put => {
    for (const { entry, data } of entries) await put(entry, stream(data));
  });
  // A complete receive should not repeatedly traverse all earlier objects.
  expect(vi.mocked(filesystem.lstat).mock.calls.length).toBeLessThan(entries.length * 4);
  for (const { entry, data } of entries) expect(await readFile(join(group, 'workspace-content/objects', entry.sha256))).toEqual(data);
});

test('batch reservation enforces its ceiling and closes its write capability', async () => {
  const { store, group } = await setup();
  let retained!: Parameters<Parameters<WorkspaceContentStore['withWriteReservation']>[1]>[0];
  await expect(store.withWriteReservation(bytes.length, async put => {
    retained = put;
    await put(row, stream());
    await expect(put(row, stream())).rejects.toThrow('workspace_storage_limit');
  })).rejects.toThrow('workspace_storage_limit');
  await expect(retained(row, stream())).rejects.toThrow('workspace_reservation_closed');
  expect(await readFile(join(group, 'workspace-content/objects', row.sha256!))).toEqual(bytes);
  await expect(store.withWriteReservation(bytes.length, async put => put(row, stream(Buffer.from('wrong'))))).rejects.toThrow('workspace_object_content');
  expect((await readdir(join(group, 'workspace-content/objects'))).filter(x => x.startsWith('.'))).toEqual([]);
});

test('batch charge lasts until an unawaited write settles and is released after cancellation', async () => {
  const { store, group } = await setup();
  let entered!: () => void, finish!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const controller = new AbortController();
  let writeResult!: Promise<void>;
  const batch = store.withWriteReservation(10, async put => {
    writeResult = put(row, (async function* () { entered(); await gate; yield bytes; })());
    await reading;
  }, controller.signal);
  const failedBatch = expect(batch).rejects.toThrow('batch-cancelled');
  await reading;
  // The batch callback has returned, but the live writer must still be charged.
  await expect(createWorkspaceBudget(group, 10).reserve(1)).rejects.toThrow('workspace_storage_limit');
  controller.abort(new Error('batch-cancelled'));
  await expect(writeResult).rejects.toThrow('batch-cancelled');
  await failedBatch;
  const release = await createWorkspaceBudget(group, 10).reserve(10); release();
  finish();
  expect(await readdir(join(group, 'workspace-content/objects'))).toEqual([]);
});

test('completed reference writes release their reservation after the reference is removed', async () => {
  const { store, group } = await setup();
  const tree = { revision: 0, digest: workspaceDigest([]), entries: [] };
  for (let i = 0; i < 3; i++) {
    const reference = await store.hold(tree, owner);
    await store.release(reference, true);
  }
  const release = await createWorkspaceBudget(group, 1).reserve(1); release();
});

async function collectEntry(entry: WorkspaceEntry) {
  const chunks: Buffer[] = [];
  for await (const part of readWorkspaceEntry(entry)) chunks.push(Buffer.from(part));
  return Buffer.concat(chunks);
}

test('one loaded manifest serves multiple verified file bodies without reparsing the manifest', async () => {
  const { store } = await setup(); await store.put(row, stream());
  const bodies = Array.from({ length: 4 }, (_,index) => Buffer.from(`file ${index}: ${"x".repeat(index + 1)}`));
  const entries = bodies.map((body,index) => ({ ...row, path: `file-${index}`, bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") }));
  for (const [index, entry] of entries.entries()) await store.put(entry, stream(bodies[index]!));
  const ref = await store.pin({ revision: 0, digest: workspaceDigest(entries), entries }, owner);
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let manifestReads = 0;
  vi.mocked(filesystem.open).mockImplementation(async (...args) => {
    const file = await actual.open(...args);
    if (String(args[0]).endsWith(ref.id + '.json')) {
      const read = file.readFile.bind(file);
      file.readFile = ((...options: Parameters<typeof file.readFile>) => { manifestReads++; return read(...options); }) as typeof file.readFile;
    }
    return file;
  });
  const tree = await store.load(ref);
  for (const [index, entry] of tree.entries.entries()) { expect(entry.path).toBe(entries[index]!.path); expect(await collectEntry(entry)).toEqual(bodies[index]); }
  expect(manifestReads).toBe(1);
});

test.each(['released', 'replaced', 'rewritten', 'permissions'] as const)('loaded readers reject a %s reference while its objects remain alive', async change => {
  const { store, group } = await setup(); await store.put(row, stream());
  const tree = { revision: 0, digest: workspaceDigest([row]), entries: [row] };
  const ref = await store.pin(tree, owner);
  const other = await store.grant(ref, { ...owner, id: 'other' });
  const path = join(group, 'workspace-content/references', ref.id + '.json');
  const fixedTime = 1_700_000_000;
  if (change === 'rewritten') await utimes(path, fixedTime, fixedTime);
  const loaded = await store.load(ref);
  if (change === 'released') await store.release(ref, true);
  else if (change === 'permissions') await chmod(path, 0o600);
  else if (change === 'replaced') {
    await writeFile(path + '.replacement', await readFile(path), { mode: 0o400 });
    await rename(path + '.replacement', path);
  } else {
    const info = await stat(path, { bigint: true }), text = await readFile(path, 'utf8');
    await chmod(path, 0o600);
    await writeFile(path, text.replace('"revision":0', '"revision":1'));
    await chmod(path, 0o400); await utimes(path, fixedTime, fixedTime);
    const after = await stat(path, { bigint: true });
    expect([after.size, after.mode, after.mtimeNs]).toEqual([info.size, info.mode, info.mtimeNs]);
    expect(after.ctimeNs).not.toBe(info.ctimeNs);
  }
  await expect(collectEntry(loaded.entries[0]!)).rejects.toThrow();
  expect(await collectEntry((await store.load(other)).entries[0]!)).toEqual(bytes);
});

test('mutating a public loaded entry cannot redirect its private content authorization', async () => {
  const { store } = await setup(); await store.put(row, stream());
  const secret = Buffer.from('other authorized object'), otherRow = { ...row, path: 'other', bytes: secret.length, sha256: createHash('sha256').update(secret).digest('hex') };
  await store.put(otherRow, stream(secret));
  const ref = await store.pin({ revision: 0, digest: workspaceDigest([row]), entries: [row] }, owner);
  const other = await store.pin({ revision: 0, digest: workspaceDigest([otherRow]), entries: [otherRow] }, { ...owner, id: 'other' });
  const loaded = await store.load(ref); Object.assign(loaded.entries[0]!, otherRow); loaded[workspaceReference] = other;
  expect(await collectEntry(loaded.entries[0]!)).toEqual(bytes);
});

test('a loaded reader still rejects corrupted objects before yielding any bytes', async () => {
  const { store, group } = await setup(); await store.put(row, stream());
  const ref = await store.pin({ revision: 0, digest: workspaceDigest([row]), entries: [row] }, owner);
  const loaded = await store.load(ref), path = join(group, 'workspace-content/objects', row.sha256!);
  await chmod(path, 0o600); await writeFile(path, Buffer.alloc(bytes.length)); await chmod(path, 0o400);
  const iterator = readWorkspaceEntry(loaded.entries[0]!);
  await expect(iterator.next()).rejects.toThrow('workspace_object_changed');
});

test('ending a loaded file iterator early allows normal release and collection', async () => {
  const { store, group } = await setup(); const data = Buffer.alloc(100_000, 37), entry = { ...row, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  await store.put(entry, stream(data)); const ref = await store.pin({ revision: 0, digest: workspaceDigest([entry]), entries: [entry] }, owner);
  const loaded = await store.load(ref); for await (const part of readWorkspaceEntry(loaded.entries[0]!)) { expect(part.byteLength).toBeGreaterThan(0); break; }
  await store.release(ref, true); await store.collect(); expect(await readdir(join(group, 'workspace-content/objects'))).toEqual([]);
});

test('a reference changed while its initial manifest is read is rejected', async () => {
  const { store, group } = await setup(); await store.put(row, stream());
  const ref = await store.pin({ revision: 0, digest: workspaceDigest([row]), entries: [row] }, owner);
  const path = join(group, 'workspace-content/references', ref.id + '.json');
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let changed = false;
  vi.mocked(filesystem.open).mockImplementation(async (...args) => {
    const file = await actual.open(...args);
    if (String(args[0]).endsWith(ref.id + '.json') && !changed) {
      const read = file.readFile.bind(file);
      file.readFile = (async (...options: Parameters<typeof file.readFile>) => {
        const text = await read(...options);
        changed = true; await actual.chmod(path, 0o600); await actual.writeFile(path, String(text).replace('"revision":0', '"revision":1')); await actual.chmod(path, 0o400);
        return text;
      }) as typeof file.readFile;
    }
    return file;
  });
  await expect(store.load(ref)).rejects.toThrow('workspace_reference_changed');
  expect(changed).toBe(true);
});
