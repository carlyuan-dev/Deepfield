import type { ExecutionReadPageOptions, ExecutionListPageOptions, ExecutionSearchPageOptions } from '@deepfield/base/execution';
import { readTextPage, listTextPage, searchTextPage, pagingHash, type PageSource } from '../execution/workspace-paging.js';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { WorkspaceSnapshot } from './workspace-snapshot.js';

export interface SnapshotEntry { path: string; kind: 'file' | 'directory' | 'symlink'; bytes: number; target?: string }
export interface SnapshotText { text: string; version: string }
const MAX_FILE_BYTES = 1024 * 1024;

function pathKey(path: string, directory = false): string {
  if (directory && (path === '' || path === '.')) return '';
  if (typeof path !== 'string' || path.length > 4096 || /[\\\x00-\x1f\x7f:]/.test(path)
    || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('workspace_invalid_path');
  }
  return path;
}

/** Host-owned, read-only snapshot capability. Never opens a model-supplied host path.
 * Revocation also suppresses results from reads already in flight. The copy remains
 * private to the host; VM writes must use a separate execution backend.
 */
export function createSnapshotReader(snapshot: WorkspaceSnapshot) {
  // Copy the catalog: a caller mutating its original manifest cannot grant access.
  const files = new Map(snapshot.files.map(file => [pathKey(file.path), { ...file }]));
  const directories = new Set(['', ...snapshot.directories.map(path => pathKey(path))]);
  const links = (snapshot.links ?? []).map(row => ({ ...row }));
  const root = snapshot.copyPath;
  let active = true;
  function check(signal?: AbortSignal) {
    if (!active) throw new Error('workspace_scope_revoked');
    signal?.throwIfAborted();
  }
  async function read(path: string, signal?: AbortSignal): Promise<SnapshotText> {
    check(signal);
    const key = pathKey(path);
    const expected = files.get(key);
    if (!expected) throw new Error('workspace_file_not_found');
    if (expected.bytes > MAX_FILE_BYTES) throw new Error('workspace_read_limit');
    const absolute = join(root, key);
    // Ancestor links are rejected too; copy storage is never writable by guest code.
    if (await realpath(absolute) !== absolute) throw new Error('workspace_snapshot_changed');
    check(signal);
    const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let output: SnapshotText;
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size !== expected.bytes) throw new Error('workspace_snapshot_changed');
      const bytes = Buffer.alloc(expected.bytes);
      let offset = 0;
      while (offset < bytes.length) {
        check(signal);
        const result = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!result.bytesRead) throw new Error('workspace_snapshot_changed');
        offset += result.bytesRead;
      }
      const after = await handle.stat();
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
        || createHash('sha256').update(bytes).digest('hex') !== expected.sha256) throw new Error('workspace_snapshot_changed');
      check(signal);
      if (bytes.includes(0)) throw new Error('workspace_binary_file');
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { throw new Error('workspace_binary_file'); }
      output = { text, version: expected.sha256 };
    } finally { await handle.close(); }
    check(signal);
    return output;
  }
  function list(path = '', signal?: AbortSignal): SnapshotEntry[] {
    check(signal);
    const key = pathKey(path, true);
    if (!directories.has(key)) throw new Error('workspace_directory_not_found');
    const prefix = key ? `${key}/` : '';
    const direct = (value: string) => value.startsWith(prefix) && value !== key && !value.slice(prefix.length).includes('/');
    return [
      ...[...directories].filter(direct).map(path => ({ path, kind: 'directory' as const, bytes: 0 })),
      ...links.filter(row => direct(row.path)).map(row => ({ ...row, kind: 'symlink' as const, bytes: 0 })),
      ...[...files.values()].filter(file => direct(file.path)).map(file => ({ path: file.path, kind: 'file' as const, bytes: file.bytes })),
    ].sort((a, b) => a.path.localeCompare(b.path));
  }
  async function search(path: string, query: string, offset = 0, limit = 100, signal?: AbortSignal) {
    check(signal);
    const key = pathKey(path, true);
    if (!directories.has(key) && !files.has(key)) throw new Error('workspace_file_not_found');
    if (!query || query.length > 200 || !Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('workspace_invalid_search');
    const selected = [...files.values()].filter(file => !key || file.path === key || file.path.startsWith(`${key}/`));
    const matches: { path: string; line: number; text: string }[] = [];
    let index = offset, bytes = 0, scanned = 0, truncated = false;
    for (; index < selected.length && scanned < 200; index++, scanned++) {
      check(signal);
      const file = selected[index]!;
      if (file.bytes > MAX_FILE_BYTES) { truncated = true; continue; }
      if (bytes + file.bytes > 4 * MAX_FILE_BYTES) break;
      bytes += file.bytes;
      let text: string;
      try { text = (await read(file.path, signal)).text; }
      catch (error) {
        if (error instanceof Error && error.message === 'workspace_binary_file') { truncated = true; continue; }
        throw error;
      }
      const lines = text.split('\n');
      for (let line = 0; line < lines.length; line++) {
        if (!lines[line]!.includes(query)) continue;
        if (matches.length >= limit) { truncated = true; break; }
        if (lines[line]!.length > 1000) truncated = true;
        matches.push({ path: file.path, line: line + 1, text: lines[line]!.slice(0, 1000) });
      }
      if (matches.length >= limit) { index++; break; }
    }
    check(signal);
    return { matches, truncated, ...(index < selected.length ? { nextOffset: index } : {}) };
  }
  function pageSource(path: string, signal?: AbortSignal): PageSource {
    const key = pathKey(path), expected = files.get(key);
    if (!expected) throw new Error('workspace_file_not_found');
    return { path: key, bytes: expected.bytes, version: expected.sha256, async *read() {
      check(signal); const absolute = join(root, key);
      if (await realpath(absolute) !== absolute) throw new Error('workspace_snapshot_changed');
      const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = await handle.stat();
        if (!before.isFile() || before.nlink !== 1 || before.size !== expected.bytes) throw new Error('workspace_snapshot_changed');
        const buffer = Buffer.alloc(65536); let count = 0;
        for (;;) {
          check(signal); const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
          if (!bytesRead) break; count += bytesRead;
          if (count > expected.bytes) throw new Error('workspace_snapshot_changed');
          yield Buffer.from(buffer.subarray(0, bytesRead));
        }
        const after = await handle.stat(); check(signal);
        if (count !== expected.bytes || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || after.nlink !== 1) throw new Error('workspace_snapshot_changed');
      } finally { await handle.close(); }
    } };
  }
  async function readPage(path: string, options?: ExecutionReadPageOptions, signal?: AbortSignal) {
    check(signal); const result = await readTextPage(pageSource(path, signal), options); check(signal); return result;
  }
  async function listPage(path: string, options?: ExecutionListPageOptions, signal?: AbortSignal) {
    check(signal); const key = pathKey(path, true), rows = list(path, signal).sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    return listTextPage(key, rows, options);
  }
  async function searchPage(path: string, query: string, options?: ExecutionSearchPageOptions, signal?: AbortSignal) {
    check(signal); const key = pathKey(path, true);
    if (!directories.has(key) && !files.has(key)) throw new Error('workspace_file_not_found');
    const selected = [...files.values()].filter(file => !key || file.path === key || file.path.startsWith(key + '/'))
      .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    const result = await searchTextPage(key, query, selected.map(row => pageSource(row.path, signal)), pagingHash(selected.map(row => [row.path, row.bytes, row.sha256])), options);
    check(signal); return result;
  }
  return { read, list, search, readPage, listPage, searchPage, revoke() { active = false; } };
}
