import { expect, it } from 'vitest';
import type { ExecutionSearchPage } from '@deepfield/base/execution';
import { SearchProjectionStore } from './coding-search-projection.js';
const page = (cursor = 'c'.repeat(180), path = 'src/file.txt'): ExecutionSearchPage => ({
  matches: [{ path, version: 'a'.repeat(64), line: 9, text: '完整内容🙂', byteOffset: 24, readCursor: cursor }],
  complete: false, scannedBytes: 100, hashedBytes: 200, scannedFiles: 1,
  uncovered: [{ path, reason: 'match_excerpt' }], nextCursor: 'next-search-page',
});
const reference = (store: SearchProjectionStore, receipt: ExecutionSearchPage, id: string) => JSON.parse(store.format(receipt, id)).files[0].hits[0][2];

it('expires evicted references without alias reuse and keeps original cursor reads compatible', () => {
  const store = new SearchProjectionStore({ maxEntries: 1 }), a = page(), b = page('b'.repeat(180));
  store.remember('a', a); const old = reference(store, a, 'a');
  expect(store.resolve('src/file.txt', old)).toBe(a.matches[0]!.readCursor);
  expect(store.resolve('src/file.txt', 'raw-cursor')).toBe('raw-cursor');
  store.remember('b', b);
  expect(() => store.resolve('src/file.txt', old)).toThrow(expect.objectContaining({ code: 'content_unavailable' }));
  expect(store.format(a, 'a')).toBe(JSON.stringify(a));
  store.remember('a2', a); const fresh = reference(store, a, 'a2');
  expect(fresh).not.toBe(old);
  expect(() => store.resolve('src/file.txt', old)).toThrow(expect.objectContaining({ code: 'content_unavailable' }));
});

it('capacity and closed state fall back to original display without creating usable references', () => {
  const a = page(), small = new SearchProjectionStore({ maxBytes: 10 }); small.remember('a', a);
  expect(small.format(a, 'a')).toBe(JSON.stringify(a));
  const store = new SearchProjectionStore(); store.remember('a', a); const old = reference(store, a, 'a'); store.close();
  store.remember('new', a);
  expect(store.format(a, 'a')).toBe(JSON.stringify(a));
  expect(store.format(a, 'new')).toBe(JSON.stringify(a));
  expect(() => store.resolve('src/file.txt', old)).toThrow(expect.objectContaining({ code: 'content_unavailable' }));
});

it('formatting requires the exact execution owner and never registers a missing reference', () => {
  const store = new SearchProjectionStore(), a = page(); store.remember('new-execution', a);
  expect(store.format(a, 'old-execution')).toBe(JSON.stringify(a));
  const missing = page('other'.repeat(60));
  expect(store.format(missing, 'new-execution')).toBe(JSON.stringify(missing));
  expect(store.format(a, 'new-execution')).not.toBe(JSON.stringify(a));
});

it('groups identical path/version only, preserving order and legacy missing optional fields', () => {
  const store = new SearchProjectionStore(), a = page();
  a.matches.push({ ...a.matches[0]!, line: 10, text: 'second' }, { ...a.matches[0]!, version: 'b'.repeat(64), line: 11 }, { path: 'legacy', text: 'old', line: 1 });
  store.remember('a', a); const display = JSON.parse(store.format(a, 'a'));
  expect(display.files.map((file: any) => file.path)).toEqual(['src/file.txt', 'src/file.txt', 'legacy']);
  expect(display.columns).toEqual(['line', 'byteOffset', 'readCursor', 'text']);
  expect(JSON.stringify(display)).not.toContain('version');
  const { files, columns: _columns, ...metadata } = display;
  const restored = files.flatMap(({ path, hits }: any) => hits.map(([line, byteOffset, readCursor, text]: any) => ({ path, line, text,
    ...(byteOffset === null ? {} : { byteOffset }), ...(readCursor === null ? {} : { readCursor: store.resolve(path, readCursor) }) })));
  expect(restored).toEqual(a.matches.map(({ version: _version, ...match }) => match));
  expect(metadata).toEqual((( { matches: _matches, ...coverage }) => coverage)(a));
});

it('retains repeated same-line hit positions and distinct excerpts in original order without modifying raw receipts', () => {
  const store = new SearchProjectionStore(), value = page();
  value.matches = [
    { ...value.matches[0]!, line: 5, byteOffset: 10, text: 'first needle fragment' },
    { ...value.matches[0]!, line: 5, byteOffset: 30, text: 'second needle fragment' },
    { ...value.matches[0]!, path: 'other.txt', line: 2, byteOffset: 4, text: 'other needle' },
    { ...value.matches[0]!, line: 5, byteOffset: 50, text: 'last needle fragment' },
  ];
  const original = structuredClone(value);
  store.remember('ordered', value);
  const display = JSON.parse(store.format(value, 'ordered'));
  expect(display.files.map((file: any) => file.path)).toEqual(['src/file.txt', 'other.txt', 'src/file.txt']);
  expect(display.files.flatMap((file: any) => file.hits.map((hit: any) => [hit[0], hit[1], hit[3]]))).toEqual([
    [5, 10, 'first needle fragment'], [5, 30, 'second needle fragment'], [2, 4, 'other needle'], [5, 50, 'last needle fragment'],
  ]);
  expect(value).toEqual(original);
  (value.matches[0] as any).futurePosition = 10;
  expect(store.format(value, 'ordered')).toBe(JSON.stringify(value));
});

it('bounds prepared observations, checks owner and continuation liveness, and clears them on close', () => {
  const store = new SearchProjectionStore({ maxEntries: 1 });
  const read = { kind: 'text' as const, path: 'a.txt', version: 'a'.repeat(64), text: 'a', bytes: 2, startByte: 0, endByte: 1, startLine: 1, endLine: 1, fragment: true, eof: false, nextCursor: 'cursor-a' };
  store.rememberRead('read', read);
  const display = store.display('read')!;
  const cursor = JSON.parse(display.split('\n')[0]!).nextCursor;
  expect(store.resolve('a.txt', cursor)).toBe('cursor-a');
  expect(store.display('other')).toBeUndefined();
  store.remember('search', page('cursor-b', 'b.txt'));
  expect(store.display('read')).toBeUndefined();
  expect(() => store.resolve('a.txt', cursor)).toThrow(expect.objectContaining({ code: 'content_unavailable' }));
  const small = new SearchProjectionStore({ maxBytes: 10 });
  small.rememberRead('large', read); expect(small.display('large')).toBeUndefined();
  store.rememberRead('again', read); store.close();
  expect(store.display('again')).toBeUndefined();
  expect(() => store.resolve('a.txt', cursor)).toThrow(expect.objectContaining({ code: 'content_unavailable' }));
});
