import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, test } from 'vitest';
import { createWorkspaceBudget } from './workspace-content-store.js';
import { receiveGuestExport, freezeGuestExport } from './guest-export.js';
const roots: string[] = [];
afterEach(async () => {
  for (const path of roots.splice(0)) {
    for (const child of await readdir(path)) await chmod(join(path, child), 0o700);
    await rm(path, { recursive: true, force: true });
  }
});
async function storage() { const path = await mkdtemp(join(tmpdir(), 'guest-export-')); roots.push(path); return path; }
const identity = { runId: 'host-run', generation: 'host-generation' };
function frames() {
  return ['ready', 'quiescent', 'manifest', 'data', 'fileEnd', 'exportEnd'].map(kind => ({
    ...identity, kind,
    ...(kind === 'manifest' ? { files: [{ path: 'result.txt', type: 'file', bytes: 2, sha256: createHash('sha256').update('OK').digest('hex') }] } : {}),
    ...(kind === 'data' ? { index: 0, data: 'T0s=' } : {}),
    ...(kind === 'fileEnd' ? { index: 0 } : {}),
  }));
}
async function* wire(values: unknown[]) { for (const value of values) yield Buffer.from(JSON.stringify(value) + '\n'); }

test('paged export validates the complete inventory before accepting content', async () => {
  const root = await storage();
  const files = Array.from({ length: 257 }, (_, index) => ({ path: `file-${index}`, type: 'file', bytes: 0, sha256: createHash('sha256').update('').digest('hex') }));
  const values: Record<string, unknown>[] = [
    { kind: 'ready' }, { kind: 'quiescent' },
    { kind: 'manifestBegin', protocol: 2, count: files.length, totalBytes: 0, manifestBytes: Buffer.byteLength(JSON.stringify(files)) },
    { kind: 'manifestPage', offset: 0, files: files.slice(0, 256) },
    { kind: 'manifestPage', offset: 256, files: files.slice(256) }, { kind: 'manifestEnd' },
    ...files.map((_, index) => ({ kind: 'fileEnd', index })), { kind: 'exportEnd' },
  ];
  const received = await receiveGuestExport({ ...identity, storage: root, stream: wire(values.map(row => ({ ...identity, ...row }))) });
  expect(received.files.map(row => row.path)).toEqual(files.map(row => row.path));
  expect(await readFile(join(received.storagePath, '256'))).toEqual(Buffer.alloc(0));
  for (const broken of [values.filter((_, index) => index !== 4), values.map(row => row.kind === 'manifestBegin' ? { ...row, totalBytes: 1 } : row)]) {
    await expect(receiveGuestExport({ ...identity, storage: root, stream: wire(broken.map(row => ({ ...identity, ...row }))) })).rejects.toThrow('guest_manifest');
  }
});

test('receives bytes but only publishes a read-only candidate after matching host stop evidence', async () => {
  const root = await storage();
  const budget = createWorkspaceBudget(root);
  const received = await receiveGuestExport({ ...identity, storage: root, stream: wire(frames()), budget });
  const result = await freezeGuestExport(received, async () => ({ ...identity, state: 'stopped' }), budget);
  expect(await readFile(join(result.storagePath, '0'), 'utf8')).toBe('OK');
  expect(JSON.parse(await readFile(join(result.storagePath, 'manifest.json'), 'utf8'))).toMatchObject({ ...identity, version: 1 });
  expect((await readdir(root)).every(name => name.startsWith('candidate-'))).toBe(true);
});

test('rejects missing quiescence, wrong generation, unordered data and incomplete exports', async () => {
  const root = await storage();
  const cases = [frames().filter(x => x.kind !== 'quiescent'), frames().map(x => ({ ...x, generation: 'other' })),
    frames().map(x => x.kind === 'data' ? { ...x, index: 1 } : x), frames().slice(0, -1), [...frames(), { ...identity, kind: 'data' }]];
  for (const values of cases) {
    await expect(receiveGuestExport({ ...identity, storage: root, stream: wire(values), budget: createWorkspaceBudget(root) })).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
  }
});

test('unknown or mismatched stop evidence never publishes a candidate', async () => {
  const root = await storage();
  const received = await receiveGuestExport({ ...identity, storage: root, stream: wire(frames()) });
  for (const receipt of [{ ...identity, state: 'unknown' as const }, { ...identity, generation: 'other', state: 'stopped' as const }]) {
    await expect(freezeGuestExport(received, async () => receipt)).rejects.toThrow('execution_stop_unconfirmed');
  }
  expect((await readdir(root)).every(name => name.startsWith('receiving-'))).toBe(true);
});

test('rehashes received files before freezing so changed bytes cannot become a candidate', async () => {
  const root = await storage();
  const received = await receiveGuestExport({ ...identity, storage: root, stream: wire(frames()) });
  await writeFile(join(received.storagePath, '0'), 'NO');
  await expect(freezeGuestExport(received, async () => ({ ...identity, state: 'stopped' }))).rejects.toThrow('artifact_changed');
  expect((await readdir(root)).every(name => name.startsWith('receiving-'))).toBe(true);
});

test('rejects oversized wire frames before JSON parsing', async () => {
  const root = await storage();
  async function* oversized() { yield Buffer.alloc(32 * 1024 * 1024 + 1, 32); }
  await expect(receiveGuestExport({ ...identity, storage: root, stream: oversized() })).rejects.toThrow('guest_frame_limit');
});

test('rejects excess project files, bytes, directory entries and individual files before receiving any objects', async () => {
  const root = await storage();
  const empty = (path: string, bytes = 0) => ({ path, type: 'file', bytes, sha256: createHash('sha256').update('').digest('hex') });
  for (const files of [
    Array.from({ length: 1001 }, (_, index) => empty(`f${index}`)),
    Array.from({ length: 9 }, (_, index) => empty(`f${index}`, 1024 * 1024)),
    [empty('large', 1024 * 1024 + 1)],
    Array.from({ length: 65 }, (_, index) => empty(`${Array.from({ length: 127 }, (_, depth) => `d${index}-${depth}`).join('/')}/file`)),
  ]) {
    await expect(receiveGuestExport({ ...identity, storage: root, stream: wire([
      { ...identity, kind: 'ready' }, { ...identity, kind: 'quiescent' }, { ...identity, kind: 'manifest', files },
    ]) })).rejects.toThrow('artifact_capacity');
    expect(await readdir(root)).toEqual([]);
  }
});


test('preserves bounded binary/control-character output and failed command results through JSON expansion', async () => {
  const root = await storage();
  const values = frames();
  values.splice(1, 0, { ...identity, kind: 'command', index: 0, exitCode: 1, timedOut: false, truncated: false, output: '\u0000'.repeat(65536) } as typeof values[number]);
  const received = await receiveGuestExport({ ...identity, storage: root, stream: wire(values) });
  expect(received.commands[0]).toMatchObject({ exitCode: 1, timedOut: false, output: '\u0000'.repeat(65536) });
});
