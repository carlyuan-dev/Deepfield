import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { WorkspaceSnapshot } from './workspace-snapshot.js';

export interface SnapshotEntry { path: string; kind: 'file' | 'directory'; bytes: number }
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
  return { read, list, search, revoke() { active = false; } };
}
