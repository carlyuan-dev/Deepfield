import { createHash } from 'node:crypto';
import { ExecutionRejectedError, type ExecutionFile, type ExecutionReadPage, type ExecutionReadPageOptions, type ExecutionListPage, type ExecutionListPageOptions, type ExecutionSearchPage, type ExecutionSearchPageOptions } from '@deepfield/base/execution';

export const PAGE_BYTES = 50 * 1024;
export const PAGE_LINES = 2000;
export const PAGE_FILE_BYTES = 64 * 1024 * 1024;
export const SEARCH_BYTES = 4 * 1024 * 1024;
export type PageSource = { path: string; bytes: number; version?: string; read(): AsyncIterable<Uint8Array> };
const fail = (code: string): never => { throw new ExecutionRejectedError(`execution_${code}`); };
export const pagingHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const pageCursor = (value: unknown[]) => Buffer.from(JSON.stringify(value)).toString('base64url');
export function parsePageCursor(value: string | undefined, prefix: unknown[]): unknown[] | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value || value.length > 32768) return fail('invalid_cursor');
  let row: unknown;
  try { const data = Buffer.from(value, 'base64url'); if (data.toString('base64url') !== value) return fail('invalid_cursor'); row = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)); }
  catch { return fail('invalid_cursor'); }
  if (!Array.isArray(row) || prefix.some((entry, index) => row[index] !== entry)) return fail('invalid_cursor');
  return row;
}
export function pageOptions(options: ExecutionReadPageOptions = {}, maximum = PAGE_LINES, lineOffset = true) {
  const offset = options.offset ?? (lineOffset ? 1 : 0), limit = options.limit ?? maximum;
  if (!Number.isSafeInteger(offset) || offset < (lineOffset ? 1 : 0) || offset > (lineOffset ? PAGE_FILE_BYTES + 1 : 50000) ||
    !Number.isSafeInteger(limit) || limit < 1 || limit > maximum || (options.cursor !== undefined && options.offset !== undefined)) fail('invalid_cursor');
  return { offset, limit };
}
function lineCount(value: Uint8Array) { let count = 0; for (const byte of value) if (byte === 10) count++; return count; }
function boundary(value: Buffer, index: number) { while (index > 0 && index < value.length && (value[index]! & 0xc0) === 0x80) index--; return index; }

/** One complete hash/UTF-8 pass retains only a bounded window. The caller owns
 * descriptor identity and before/after stat checks around this iterator. */
async function scan(source: PageSource, selection: { byte?: number; line?: number; bytes: number; lines?: number }) {
  if (!Number.isSafeInteger(source.bytes) || source.bytes < 0 || source.bytes > PAGE_FILE_BYTES) fail('file_limit');
  const hash = createHash('sha256'), decoder = new TextDecoder('utf-8', { fatal: true });
  const pieces: Buffer[] = []; let selected = 0, total = 0, line = 1, previous = -1, binary = false;
  let start = -1, startLine = selection.line ?? 1, endLine = startLine, fragmentStart = false, finished = false;
  for await (const raw of source.read()) {
    if (!(raw instanceof Uint8Array) || raw.length > 256 * 1024 || raw.length > source.bytes - total) fail('file_changed');
    const chunk = Buffer.from(raw); hash.update(chunk);
    if (chunk.includes(0)) binary = true;
    if (!binary) { try { decoder.decode(chunk, { stream: true }); } catch { binary = true; } }
    let segmentStart = -1, segmentEnd = 0;
    for (let index = 0; index < chunk.length; index++) {
      const byte = chunk[index]!, position = total + index;
      if (start < 0 && (selection.byte !== undefined ? position === selection.byte : line >= (selection.line ?? 1))) {
        if ((byte & 0xc0) === 0x80 && !binary) fail('invalid_cursor');
        start = position; startLine = line; fragmentStart = position > 0 && previous !== 10;
      }
      if (start >= 0 && !finished) {
        const width = byte < 0x80 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
        if ((byte & 0xc0) !== 0x80 && selected + width > selection.bytes) finished = true;
        if (!finished) {
          if (segmentStart < 0) segmentStart = index;
          segmentEnd = index + 1; selected++; endLine = line;
          if (byte === 10 && selection.lines !== undefined && line - startLine + 1 >= selection.lines) finished = true;
        }
      }
      if (byte === 10) line++;
      previous = byte;
    }
    if (segmentStart >= 0) pieces.push(chunk.subarray(segmentStart, segmentEnd));
    total += chunk.length;
  }
  if (!binary) { try { decoder.decode(); } catch { binary = true; } }
  const version = hash.digest('hex');
  if (total !== source.bytes || (source.version && source.version !== version)) fail('file_changed');
  if (selection.byte !== undefined && (selection.byte < 0 || selection.byte > total || (start < 0 && selection.byte !== total))) fail('invalid_cursor');
  if (start < 0) { start = total; startLine = selection.byte !== undefined ? line : selection.line ?? 1; endLine = startLine; }
  const bytes = Buffer.concat(pieces, selected);
  return { version, binary, bytes, start, startLine, endLine, fragmentStart, end: start + selected, nextLine: startLine + lineCount(bytes), total };
}
export async function readTextPage(source: PageSource, options: ExecutionReadPageOptions = {}): Promise<ExecutionReadPage> {
  const { offset, limit } = pageOptions(options);
  const cursor = parsePageCursor(options.cursor, ['read-v1', source.path]);
  if (cursor && (cursor.length !== 4 || typeof cursor[2] !== 'string' || !Number.isSafeInteger(cursor[3]) || (cursor[3] as number) < 0)) fail('invalid_cursor');
  const value = await scan(source, { ...(cursor ? { byte: cursor[3] as number } : { line: offset }), bytes: PAGE_BYTES, lines: limit });
  if (cursor && cursor[2] !== value.version) fail('version_conflict');
  if (value.binary) return { kind: 'binary', path: source.path, version: value.version, bytes: value.total };
  const eof = value.end === value.total;
  if (!eof && !value.bytes.length) fail('invalid_cursor');
  return { kind: 'text', path: source.path, version: value.version, bytes: value.total, text: value.bytes.toString('utf8'),
    startByte: value.start, endByte: value.end, startLine: value.startLine, endLine: value.endLine,
    fragment: value.fragmentStart || (!eof && value.bytes.at(-1) !== 10), eof,
    ...(!eof ? { nextCursor: pageCursor(['read-v1', source.path, value.version, value.end]) } : {}) };
}
export function listTextPage(path: string, entries: ExecutionFile[], options: ExecutionListPageOptions = {}): ExecutionListPage {
  const { offset, limit } = pageOptions(options, 200, false), version = pagingHash(entries);
  const cursor = parsePageCursor(options.cursor, ['list-v1', path]);
  if (cursor && (cursor.length !== 4 || cursor[2] !== version || !Number.isSafeInteger(cursor[3]))) fail('version_conflict');
  const start = cursor ? cursor[3] as number : offset;
  if (start < 0 || start > entries.length) fail('invalid_cursor');
  const page: ExecutionFile[] = []; let size = 2;
  for (const row of entries.slice(start, start + limit)) { const extra = Buffer.byteLength(JSON.stringify(row)) + (page.length ? 1 : 0); if (size + extra > PAGE_BYTES) break; page.push(row); size += extra; }
  const next = start + page.length;
  return { entries: page, version, complete: next === entries.length, ...(next < entries.length ? { nextCursor: pageCursor(['list-v1', path, version, next]) } : {}) };
}
export async function searchTextPage(path: string, query: string, sources: PageSource[], scope: string, options: ExecutionSearchPageOptions = {}): Promise<ExecutionSearchPage> {
  const { offset, limit } = pageOptions(options, 200, false);
  if (typeof query !== 'string' || !query || [...query].length > 200) fail('invalid_search');
  const cursor = parsePageCursor(options.cursor, ['search-v1', path, query]);
  if (cursor && (cursor.length !== 7 || cursor[3] !== scope || !Number.isSafeInteger(cursor[4]) || !Number.isSafeInteger(cursor[5]) || typeof cursor[6] !== 'string')) fail('version_conflict');
  let index = cursor ? cursor[4] as number : offset, position = cursor ? cursor[5] as number : 0;
  if (index < 0 || index > sources.length || position < 0 || position > PAGE_FILE_BYTES || (index === sources.length && position !== 0)) fail('invalid_cursor');
  const matches: ExecutionSearchPage['matches'] = [], uncovered: ExecutionSearchPage['uncovered'] = [];
  let scannedBytes = 0, hashedBytes = 0, scannedFiles = 0, outputBytes = 0, nextCursor: string | undefined;
  const needle = Buffer.from(query);
  const record = (file: string, reason: ExecutionSearchPage['uncovered'][number]['reason']) => {
    const known = uncovered.find(row => row.reason === reason);
    if (known) { known.count = (known.count ?? 1) + 1; if (known.path !== file) known.path = path; }
    else uncovered.push({ path: file, reason, count: 1 });
  };
  while (index < sources.length && scannedFiles < 200 && scannedBytes < SEARCH_BYTES) {
    const source = sources[index]!;
    if (source.bytes > PAGE_FILE_BYTES) { record(source.path, 'size'); index++; position = 0; scannedFiles++; continue; }
    const value = await scan(source, { byte: position, bytes: SEARCH_BYTES - scannedBytes });
    if (cursor && index === cursor[4] && cursor[6] !== '' && cursor[6] !== value.version) fail('version_conflict');
    hashedBytes += value.total; scannedBytes += value.bytes.length; scannedFiles++;
    if (value.binary) { record(source.path, 'binary'); index++; position = 0; continue; }
    let from = 0, line = value.startLine, counted = 0, stop: number | undefined;
    for (;;) {
      const hit = value.bytes.indexOf(needle, from); if (hit < 0) break;
      line += lineCount(value.bytes.subarray(counted, hit)); counted = hit;
      const lineStart = hit === 0 ? 0 : value.bytes.lastIndexOf(10, hit - 1) + 1, lineEnd = value.bytes.indexOf(10, hit + needle.length);
      const left = boundary(value.bytes, Math.max(lineStart, hit - 256)), right = boundary(value.bytes, Math.min(lineEnd < 0 ? value.bytes.length : lineEnd, hit + needle.length + 4000));
      const text = [...value.bytes.subarray(left, right).toString('utf8')].slice(0, 1000).join('');
      const row = { path: source.path, line, text, byteOffset: value.start + hit, version: value.version, readCursor: pageCursor(['read-v1', source.path, value.version, value.start + left]) }, bytes = Buffer.byteLength(JSON.stringify(row));
      if (matches.length >= limit || outputBytes + bytes > PAGE_BYTES) { stop = hit; break; }
      matches.push(row); outputBytes += bytes;
      if (left > lineStart || right < (lineEnd < 0 ? value.bytes.length : lineEnd) || [...value.bytes.subarray(left, right).toString('utf8')].length > 1000) {
        record(source.path, 'match_excerpt');
      }
      from = hit + needle.length;
    }
    if (stop !== undefined) { nextCursor = pageCursor(['search-v1', path, query, scope, index, value.start + stop, value.version]); break; }
    if (value.end < source.bytes) {
      // Only starts in the final needle.length - 1 bytes can cross this window.
      // Round forward so UTF-8 alignment cannot reintroduce a completed match.
      let next = Math.max(0, value.bytes.length - Math.max(0, needle.length - 1));
      while (next < value.bytes.length && (value.bytes[next]! & 0xc0) === 0x80) next++;
      nextCursor = pageCursor(['search-v1', path, query, scope, index, value.start + next, value.version]); break;
    }
    index++; position = 0;
  }
  if (!nextCursor && index < sources.length) nextCursor = pageCursor(['search-v1', path, query, scope, index, 0, sources[index]!.version ?? '']);
  if (nextCursor) uncovered.push({ path, reason: 'budget' });
  return { matches, scannedBytes, hashedBytes, scannedFiles, complete: !nextCursor && !uncovered.some(row => row.reason !== 'match_excerpt'), uncovered,
    ...(nextCursor ? { nextCursor } : {}) };
}

const record = (value: unknown): Record<string, unknown> => { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('execution_page_result'); return value as Record<string, unknown>; };
const integer = (value: unknown, low: number, high: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= low && value <= high;
const version = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
export function validateReadPage(value: unknown, path: string, options: ExecutionReadPageOptions = {}): ExecutionReadPage {
  const row = record(value); const invalid = (): never => { throw new Error('execution_page_result'); };
  if (row.path !== path || !version(row.version) || !integer(row.bytes, 0, PAGE_FILE_BYTES)) return invalid();
  const incoming = parsePageCursor(options.cursor, ['read-v1', path]);
  if (incoming && incoming[2] !== row.version) return invalid();
  if (row.kind === 'binary') return { kind: 'binary', path, version: row.version, bytes: row.bytes };
  if ((incoming && incoming[3] !== row.startByte) || row.kind !== 'text' || typeof row.text !== 'string' || Buffer.byteLength(row.text) > PAGE_BYTES || row.text.includes('\0') || Buffer.from(row.text).toString('utf8') !== row.text ||
    !integer(row.startByte, 0, row.bytes) || !integer(row.endByte, row.startByte, row.bytes) || Buffer.byteLength(row.text) !== row.endByte - row.startByte ||
    !integer(row.startLine, 1, PAGE_FILE_BYTES + 1) || !integer(row.endLine, row.startLine, PAGE_FILE_BYTES + 1) || row.endLine - row.startLine + 1 > (options.limit ?? PAGE_LINES) ||
    row.endLine !== row.startLine + lineCount(Buffer.from(row.text)) - (row.text.endsWith('\n') ? 1 : 0) || typeof row.fragment !== 'boolean' || typeof row.eof !== 'boolean' || row.eof !== (row.endByte === row.bytes) || (!row.eof && row.startByte === row.endByte)) return invalid();
  if (row.eof) { if (row.nextCursor !== undefined) return invalid(); }
  else {
    const next = parsePageCursor(row.nextCursor as string, ['read-v1', path]);
    if (!next || next.length !== 4 || next[2] !== row.version || next[3] !== row.endByte) return invalid();
  }
  return { kind: 'text', path, version: row.version, bytes: row.bytes, text: row.text, startByte: row.startByte, endByte: row.endByte,
    startLine: row.startLine, endLine: row.endLine, fragment: row.fragment, eof: row.eof, ...(row.nextCursor ? { nextCursor: row.nextCursor as string } : {}) };
}
export function validateListPage(value: unknown, path: string, options: ExecutionListPageOptions = {}): ExecutionListPage {
  const row = record(value), key = path === '.' ? '' : path, invalid = (): never => { throw new Error('execution_page_result'); };
  if (!Array.isArray(row.entries) || row.entries.length > (options.limit ?? 200) || !version(row.version) || typeof row.complete !== 'boolean') return invalid();
  const entries = row.entries.map(item => {
    const entry = record(item); const prefix = key ? key + '/' : '';
    if (typeof entry.path !== 'string' || !entry.path.startsWith(prefix) || !entry.path.slice(prefix.length) || entry.path.slice(prefix.length).includes('/') ||
      !['file', 'directory', 'symlink'].includes(entry.kind as string) || !integer(entry.bytes, 0, Number.MAX_SAFE_INTEGER)) return invalid();
    if (entry.kind === 'symlink' && (entry.bytes !== 0 || typeof entry.target !== 'string' || !entry.target || Buffer.byteLength(entry.target) > 4096 || /[\\\x00-\x1f\x7f]/u.test(entry.target))) return invalid();
    return { path: entry.path, kind: entry.kind as 'file' | 'directory' | 'symlink', bytes: entry.bytes, ...(entry.kind === 'symlink' ? { target: entry.target as string } : {}) };
  });
  if (entries.some((entry, index) => index > 0 && Buffer.compare(Buffer.from(entries[index - 1]!.path), Buffer.from(entry.path)) >= 0)) return invalid();
  const incoming = parsePageCursor(options.cursor, ['list-v1', key]);
  if (incoming && incoming[2] !== row.version) return invalid();
  if (row.complete) { if (row.nextCursor !== undefined) return invalid(); }
  else {
    const next = parsePageCursor(row.nextCursor as string, ['list-v1', key]);
    if (!entries.length || !next || next[2] !== row.version || next[3] !== ((incoming?.[3] as number | undefined) ?? options.offset ?? 0) + entries.length) return invalid();
  }
  return { entries, version: row.version, complete: row.complete, ...(row.nextCursor ? { nextCursor: row.nextCursor as string } : {}) };
}
export function validateSearchPage(value: unknown, path: string, query: string, options: ExecutionSearchPageOptions = {}): ExecutionSearchPage {
  const row = record(value), key = path === '.' ? '' : path, invalid = (): never => { throw new Error('execution_page_result'); };
  if (!Array.isArray(row.matches) || row.matches.length > (options.limit ?? 200) || !integer(row.scannedBytes, 0, SEARCH_BYTES) || !integer(row.hashedBytes, 0, 200 * PAGE_FILE_BYTES) ||
    !integer(row.scannedFiles, 0, 200) || typeof row.complete !== 'boolean' || !Array.isArray(row.uncovered) || row.uncovered.length > 200 || (row.complete && row.nextCursor !== undefined)) return invalid();
  const matches = row.matches.map(item => {
    const match = record(item);
    if (typeof match.path !== 'string' || (key && match.path !== key && !match.path.startsWith(key + '/')) || !integer(match.line, 1, PAGE_FILE_BYTES + 1) ||
      !integer(match.byteOffset, 0, PAGE_FILE_BYTES) || !version(match.version) || typeof match.text !== 'string' || match.text.includes('\0') || !match.text.includes(query) ||
      Buffer.byteLength(match.text) > 4000 || [...match.text].length > 1000 || Buffer.from(match.text).toString('utf8') !== match.text) return invalid();
    const readCursor = parsePageCursor(match.readCursor as string, ['read-v1', match.path]);
    if (!readCursor || readCursor[2] !== match.version || !integer(readCursor[3], 0, match.byteOffset)) return invalid();
    return { path: match.path, line: match.line, text: match.text, byteOffset: match.byteOffset, version: match.version, readCursor: match.readCursor as string };
  });
  const uncovered = row.uncovered.map(item => {
    const entry = record(item);
    if (typeof entry.path !== 'string' || (key && entry.path !== key && !entry.path.startsWith(key + '/')) || !['binary', 'size', 'budget', 'match_excerpt', 'legacy_backend'].includes(entry.reason as string) ||
      (entry.count !== undefined && !integer(entry.count, 1, Number.MAX_SAFE_INTEGER))) return invalid();
    return { path: entry.path, reason: entry.reason as ExecutionSearchPage['uncovered'][number]['reason'], ...(entry.count ? { count: entry.count as number } : {}) };
  });
  if (row.complete && uncovered.some(entry => entry.reason !== 'match_excerpt')) return invalid();
  if (row.nextCursor !== undefined && !parsePageCursor(row.nextCursor as string, ['search-v1', key, query])) return invalid();
  return { matches, uncovered, scannedBytes: row.scannedBytes, hashedBytes: row.hashedBytes, scannedFiles: row.scannedFiles, complete: row.complete,
    ...(row.nextCursor ? { nextCursor: row.nextCursor as string } : {}) };
}

export async function legacyReadPage(session: { read(path: string): Promise<{ text: string; version: string }> }, path: string, options?: ExecutionReadPageOptions) {
  const value = await session.read(path), data = Buffer.from(value.text);
  if (data.length > 1024 * 1024) fail('file_limit');
  return readTextPage({ path, bytes: data.length, version: value.version, async *read() { for (let i = 0; i < data.length; i += 65536) yield data.subarray(i, i + 65536); } }, options);
}
export async function legacyListPage(session: { list(path: string): Promise<ExecutionFile[]> }, path: string, options?: ExecutionListPageOptions) {
  const rows = await session.list(path); return listTextPage(path === '.' ? '' : path, [...rows].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path))), options);
}
export async function legacySearchPage(session: { search(path: string, query: string, offset?: number, limit?: number): Promise<{ matches: ExecutionSearchPage['matches']; truncated: boolean; nextOffset?: number }> }, path: string, query: string, options: ExecutionSearchPageOptions = {}): Promise<ExecutionSearchPage> {
  pageOptions(options, 200, false); if (options.cursor) fail('invalid_cursor');
  const result = await session.search(path, query, options.offset, options.limit);
  return { matches: result.matches, scannedBytes: 0, hashedBytes: 0, scannedFiles: 0, complete: false, uncovered: [{ path, reason: 'legacy_backend' }], ...(result.nextOffset !== undefined ? { nextOffset: result.nextOffset } : {}) };
}
