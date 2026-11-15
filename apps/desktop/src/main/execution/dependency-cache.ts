import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function downloadDependency(url: string, max: number, signal: AbortSignal, codePrefix: string, accept = 'application/octet-stream') {
  let response: Response;
  try {
    response = await fetch(url, {
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      headers: { accept },
    });
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(`${codePrefix}_download_failed`, { cause: error });
  }
  try {
    if (response.status !== 200 || response.redirected) throw new Error(`${codePrefix}_http`);
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/u.test(length) || Number(length) > max)) throw new Error(`${codePrefix}_download_limit`);
    if (!response.body) throw new Error(`${codePrefix}_empty_response`);
    const chunks: Uint8Array[] = []; let bytes = 0;
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      if ((bytes += chunk.byteLength) > max) throw new Error(`${codePrefix}_download_limit`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, bytes);
  } finally { await response.body?.cancel().catch(() => {}); }
}

export async function readDependencyCache(path: string, max: number): Promise<Buffer | undefined> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) return undefined;
    const data = Buffer.alloc(stat.size + 1); let count = 0;
    while (count < data.length) { const { bytesRead } = await file.read(data, count, data.length - count, null); if (!bytesRead) break; count += bytesRead; }
    return count === stat.size ? data.subarray(0, count) : undefined;
  } catch (error) {
    if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  } finally { await file?.close(); }
}
export async function writeDependencyCache(path: string, data: string | Uint8Array, signal: AbortSignal) {
  signal.throwIfAborted();
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
    signal.throwIfAborted(); await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

/** Download cache only; active tasks already own their in-memory payload. */
export async function pruneDependencyCache(cache: string, maxBytes = 128 * 1024 * 1024, maxEntries = 512, subdirectories = ['wheels', 'manifests'], codePrefix = 'python_dependencies') {
  const entries: { path: string; bytes: number; modified: number; activeTemporary: boolean }[] = [];
  let visited = 0;
  for (const name of subdirectories) {
    let directory;
    try { directory = await opendir(join(cache, name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    for await (const entry of directory) {
      if (++visited > 4096) throw new Error(`${codePrefix}_cache_limit`);
      if (!/^[a-f0-9]{64}(?:\.[a-f0-9-]{36}\.tmp)?$/u.test(entry.name)) continue;
      const path = join(cache, name, entry.name);
      try {
        const info = await lstat(path);
        if (info.isFile() || info.isSymbolicLink()) entries.push({ path, bytes: info.size, modified: info.mtimeMs,
          activeTemporary: entry.name.endsWith('.tmp') && Date.now() - info.mtimeMs < 5 * 60_000 });
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
  let bytes = entries.reduce((total, entry) => total + entry.bytes, 0); let count = entries.length;
  for (const entry of entries.sort((left, right) => left.modified - right.modified)) {
    if (bytes <= maxBytes && count <= maxEntries) break;
    if (entry.activeTemporary) continue;
    await rm(entry.path, { force: true }); bytes -= entry.bytes; count--;
  }
  if (bytes > maxBytes || count > maxEntries) throw new Error(`${codePrefix}_cache_limit`);
}
