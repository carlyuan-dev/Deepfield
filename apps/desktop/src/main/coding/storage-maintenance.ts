import { constants } from 'node:fs';
import { lstat, open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
async function metadata(path: string): Promise<Record<string, unknown>> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) throw new Error('coding_cleanup_metadata_invalid');
    const buffer = Buffer.alloc(info.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const read = await file.read(buffer, count, buffer.length - count, null);
      if (!read.bytesRead) break;
      count += read.bytesRead;
    }
    if (count !== info.size) throw new Error('coding_cleanup_metadata_changed');
    return JSON.parse(buffer.subarray(0,count).toString('utf8'));
  } finally { await file.close(); }
}
/** A durable content owner can outlive the root execution receipt (for
 * example an unknown child stop or unresolved Apply). Age cannot revoke it. */
async function hasContentOwners(group: string): Promise<boolean> {
  const path = join(group, 'workspace-content', 'references');
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('coding_cleanup_owners_invalid');
    return (await readdir(path)).length > 0;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
/** Only settled failures expire. Candidate ownership, successful exports and unknown
 * stops remain with their recovery owner; never infer safety from age alone. */
export async function pruneStoppedCodingScratch(storage: string, now = Date.now()) {
  for (const entry of await readdir(storage, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/.test(entry.name)) continue;
    const path = join(storage, entry.name);
    try {
      try { await lstat(join(path, 'candidate-owner.json')); continue; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (await hasContentOwners(path)) continue;
      const result = await metadata(join(path, 'execution-result.json'));
      if (result.stop !== 'stopped' || !['failed','cancelled'].includes(String(result.status))) continue;
      const manifest = await metadata(join(path, 'manifest.json'));
      const date = typeof manifest.createdAt === 'string' ? Date.parse(manifest.createdAt) : NaN;
      if (Number.isFinite(date) && now - date > 7 * 86400000) await rm(path, { recursive: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[coding] scratch_cleanup_failed', { snapshot: entry.name });
    }
  }
}

/** Execution transport receipts have a separate owner and never contain snapshots. */
export async function pruneStoppedExecutionScratch(storage: string, now = Date.now()) {
  let entries;
  try { entries = await readdir(storage, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^execution-[A-Za-z0-9_-]+$/.test(entry.name)) continue;
    const path = join(storage, entry.name);
    try {
      const receiptPath = join(path, 'receipt.json');
      const result = await metadata(receiptPath);
      if (result.stop !== 'stopped' || !['failed','cancelled'].includes(String(result.status)) || result.candidate) continue;
      const info = await lstat(receiptPath);
      if (info.isFile() && now - info.mtimeMs > 7 * 86400000) await rm(path, { recursive: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[coding] execution_cleanup_failed', { execution: entry.name });
    }
  }
}
