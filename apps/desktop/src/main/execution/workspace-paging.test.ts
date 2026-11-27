import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { readTextPage, searchTextPage, listTextPage, type PageSource } from './workspace-paging.js';
const source = (data: Buffer, path = 'large'): PageSource => ({ path, bytes: data.length, async *read() { for (let i = 0; i < data.length; i += 65536) yield data.subarray(i, i + 65536); } });

test('long Unicode lines continue on UTF-8 byte boundaries with a complete file version', async () => {
  const data = Buffer.from('€'.repeat(700000) + '\nlast line'), file = source(data);
  const pieces: string[] = []; let cursor: string | undefined;
  do {
    const result = await readTextPage(file, cursor ? { cursor } : {});
    expect(result.kind).toBe('text'); if (result.kind !== 'text') throw new Error('text expected');
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(51200); expect(result.text).not.toContain('\ufffd');
    expect(result.version).toBe(createHash('sha256').update(data).digest('hex'));
    expect(result.startByte).toBe(Buffer.byteLength(pieces.join(''))); pieces.push(result.text); cursor = result.nextCursor;
  } while (cursor);
  expect(Buffer.from(pieces.join(''))).toEqual(data);
});

test('line pages reject changed versions and classify binary content beyond the displayed window', async () => {
  const data = Buffer.from('x\n'.repeat(2500));
  const first = await readTextPage(source(data));
  expect(first.kind === 'text' && first.endLine).toBe(2000);
  if (first.kind !== 'text') throw new Error('text expected');
  await expect(readTextPage(source(Buffer.concat([data.subarray(0, -1), Buffer.from('z')])), { cursor: first.nextCursor! })).rejects.toThrow('version_conflict');
  const binary = await readTextPage(source(Buffer.concat([Buffer.alloc(100000, 97), Buffer.of(0)])));
  expect(binary.kind).toBe('binary'); expect(binary).not.toHaveProperty('text');
});

test('search resumes in a file after the byte budget and then after individual matches', async () => {
  const data = Buffer.concat([Buffer.alloc(4 * 1024 * 1024 - 2, 120), Buffer.from('needle\nneedle\nneedle\n')]);
  const files = [source(data)], first = await searchTextPage('large', 'needle', files, 'scope', { limit: 1 });
  expect(first.matches).toEqual([]); expect(first.complete).toBe(false); expect(first.hashedBytes).toBe(data.length);
  expect(first.scannedBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
  const offsets: number[] = []; let cursor = first.nextCursor;
  while (cursor) { const next = await searchTextPage('large', 'needle', files, 'scope', { cursor, limit: 1 }); offsets.push(...next.matches.map(row => row.byteOffset!)); cursor = next.nextCursor; }
  expect(offsets).toEqual([data.length - 21, data.length - 14, data.length - 7]);
});

test('list cursors bind the directory contents instead of silently skipping changed rows', () => {
  const rows = Array.from({ length: 205 }, (_, i) => ({ path: String(i).padStart(3, '0'), kind: 'file' as const, bytes: 0 }));
  const first = listTextPage('', rows); expect(first.entries).toHaveLength(200);
  expect(listTextPage('', rows, { cursor: first.nextCursor! }).entries).toHaveLength(5);
  expect(() => listTextPage('', rows.slice(1), { cursor: first.nextCursor! })).toThrow('version_conflict');
});

test('UTF-8 overlap preserves split matches without returning completed matches twice', async () => {
  for (const remaining of [97, 100]) {
    const files = [0, 1, 2, 3].map(index => source(Buffer.alloc(1024 * 1024 - (index === 3 ? remaining : 0), 97), String(index)));
    files.push(source(Buffer.from('a'.repeat(96) + '😀' + 'z'.repeat(100)), 'z'));
    const first = await searchTextPage('', '😀', files, 'scope');
    expect(first.complete).toBe(false);
    expect(first.matches.map(row => row.byteOffset)).toEqual(remaining === 100 ? [96] : []);
    const second = await searchTextPage('', '😀', files, 'scope', { cursor: first.nextCursor! });
    expect(second.complete).toBe(true);
    expect([...first.matches, ...second.matches].map(row => [row.path, row.byteOffset])).toEqual([['z', 96]]);
  }
});
