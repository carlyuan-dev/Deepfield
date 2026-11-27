import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';

export const TEXT_PAGE_BYTES = 50 * 1024;
export const APPLY_FILE_BYTES = 64 * 1024 * 1024;
export interface ContentIdentity { bytes: number; sha256: string; immutable?: boolean }

/** Read bodies in bounded chunks and check the complete file, even for a page. */
export async function* fileContent(path: string, expected: ContentIdentity) {
  if (!Number.isSafeInteger(expected.bytes) || expected.bytes < 0 || expected.bytes > APPLY_FILE_BYTES ||
      !/^[a-f0-9]{64}$/.test(expected.sha256)) throw new Error('candidate_changed');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size !== expected.bytes || (expected.immutable && (before.mode & 0o222))) throw new Error('candidate_changed');
    const hash = createHash('sha256'), buffer = Buffer.alloc(65536); let count = 0;
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      count += bytesRead;
      if (count > expected.bytes) throw new Error('candidate_changed');
      hash.update(buffer.subarray(0, bytesRead));
      yield buffer.subarray(0, bytesRead);
    }
    const after = await file.stat();
    if (count !== expected.bytes || hash.digest('hex') !== expected.sha256 || before.dev !== after.dev || before.ino !== after.ino ||
        before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs || after.nlink !== 1) throw new Error('candidate_changed');
  } finally { await file.close(); }
}

export async function contentPage(path: string, expected: ContentIdentity, offset = 0, limit = TEXT_PAGE_BYTES) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > expected.bytes || !Number.isSafeInteger(limit) || limit < 1 || limit > TEXT_PAGE_BYTES) throw new Error('candidate_page_invalid');
  const parts: Buffer[] = []; let kept = 0, position = 0, binary = false;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const chunk of fileContent(path, expected)) {
    if (!binary) {
      try { if (chunk.includes(0)) binary = true; else decoder.decode(chunk, { stream: true }); }
      catch { binary = true; }
    }
    if (position + chunk.length > offset && kept < limit) {
      const start = Math.max(0, offset - position);
      const part = chunk.subarray(start, start + limit - kept);
      parts.push(Buffer.from(part)); kept += part.length;
    }
    position += chunk.length;
  }
  try { if (!binary) decoder.decode(); } catch { binary = true; }
  if (binary) return { text: '', binary: true, bytes: expected.bytes, version: expected.sha256, offset, end: offset };
  const bytes = Buffer.concat(parts); let end = bytes.length;
  // At most three trailing bytes belong to a split UTF-8 code point.
  while (end > 0) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end));
      return { text, binary: false, bytes: expected.bytes, version: expected.sha256, offset, end: offset + end,
        ...(offset + end < expected.bytes ? { nextOffset: offset + end } : {}) };
    } catch { if (bytes.length - end >= 3) throw new Error('candidate_page_invalid'); end--; }
  }
  if (kept) throw new Error('candidate_page_invalid');
  return { text: '', binary: false, bytes: expected.bytes, version: expected.sha256, offset, end: offset };
}
