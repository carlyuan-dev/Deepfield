import { Buffer } from 'node:buffer';
import type { WorkspaceChannel } from '../../apps/desktop/src/main/execution/workspace-transfer.js';
import { WORKSPACE_MANIFEST_BYTES } from '../../apps/desktop/src/main/execution/workspace-transfer.js';
import { receiveArtifact } from '../../apps/desktop/src/main/execution/receive-artifact.js';
import { EXECUTION_MAX_FILES, EXECUTION_MAX_ENTRIES, EXECUTION_MAX_BYTES, EXECUTION_MAX_FILE } from '../../apps/desktop/src/main/execution/limits.js';
import type { PreparedSourceFile, PreparedSourceLink } from './prepare-image.js';
import { validateWorkspaceLinks } from '../../apps/desktop/src/main/execution/workspace-links.js';

/** Bounded metadata precedes 64KiB content frames. Publication remains with the
 * production receiver, after every byte and digest has been verified. */
export async function receivePreparedSource(channel: WorkspaceChannel, storage: string) {
  const fail = (): never => { throw new Error('coding_eval_source_protocol'); };
  const integer = (value: unknown, maximum: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
  let frames = 0, maximum = 1;
  const next = async () => { if (++frames > maximum) return fail(); return channel.next(); };
  const begin = await next();
  const linkCount = begin.linkCount === undefined ? 0 : begin.linkCount;
  if (begin.kind !== 'prepareBegin' || begin.version !== 2 || !integer(begin.count, EXECUTION_MAX_FILES) || !integer(begin.directoryCount, EXECUTION_MAX_ENTRIES) ||
    !integer(linkCount, EXECUTION_MAX_ENTRIES) || begin.count + begin.directoryCount + linkCount > EXECUTION_MAX_ENTRIES || !integer(begin.totalBytes, EXECUTION_MAX_BYTES) || !integer(begin.manifestBytes, WORKSPACE_MANIFEST_BYTES)) return fail();
  maximum = 4 * (begin.count + begin.directoryCount + linkCount) + Math.ceil(begin.totalBytes / 65536) + 64;
  const files: PreparedSourceFile[] = [], directories: { path: string; mode: number }[] = [];
  const links: PreparedSourceLink[] = [];
  let metadataBytes = 0, phase = 0;
  for (;;) {
    const frame = await next();
    if (frame.kind === 'prepareManifestEnd') break;
    const isDirectory = frame.kind === 'prepareDirectories';
    const isLink = frame.kind === 'prepareLinks', nextPhase = isLink ? 2 : isDirectory ? 1 : 0;
    if ((!isDirectory && !isLink && frame.kind !== 'prepareManifest') || nextPhase < phase) return fail();
    phase = nextPhase;
    const page = isLink ? frame.links : isDirectory ? frame.directories : frame.files, rows = isLink ? links : isDirectory ? directories : files;
    if (frame.offset !== rows.length || !Array.isArray(page) || !page.length || page.length > 256 || Buffer.byteLength(JSON.stringify(page)) > 512 * 1024 ||
      rows.length + page.length > (isLink ? linkCount : isDirectory ? begin.directoryCount : begin.count)) return fail();
    for (const item of page) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.path !== 'string' || item.path.length > 4096) return fail();
      const path = item.path as string;
      if (rows.length && Buffer.compare(Buffer.from(rows.at(-1)!.path), Buffer.from(path)) >= 0) return fail();
      if (isLink) {
        if (Object.keys(item).some(key => !['path', 'target'].includes(key)) || typeof item.target !== 'string' || !item.target || Buffer.byteLength(item.target) > 4096) return fail();
        links.push(item as PreparedSourceLink);
      } else if (isDirectory) {
        if (Object.keys(item).some(key => !['path', 'mode'].includes(key)) || !integer(item.mode, 0o777)) return fail();
        directories.push(item as { path: string; mode: number });
      } else {
        if (Object.keys(item).some(key => !['path', 'bytes', 'sha256', 'mode'].includes(key)) || !integer(item.bytes, EXECUTION_MAX_FILE) ||
          typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(item.sha256) || ![0o100644, 0o100755].includes(item.mode)) return fail();
        files.push(item as PreparedSourceFile);
      }
      metadataBytes += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (metadataBytes > WORKSPACE_MANIFEST_BYTES) return fail();
    }
  }
  if (files.length !== begin.count || directories.length !== begin.directoryCount || links.length !== linkCount || files.reduce((sum, file) => sum + file.bytes, 0) !== begin.totalBytes ||
    Buffer.byteLength(JSON.stringify({ files, directories, ...(begin.linkCount !== undefined ? { links } : {}) })) !== begin.manifestBytes) return fail();
  try { validateWorkspaceLinks([...files.map(row => ({ path: row.path, kind: 'file' as const })), ...directories.map(row => ({ path: row.path, kind: 'directory' as const })), ...links.map(row => ({ ...row, kind: 'symlink' as const }))]); }
  catch { return fail(); }
  const received = await receiveArtifact({ storage,
    manifest: files.map(file => ({ ...file, type: 'file' })),
    limits: { files: EXECUTION_MAX_FILES, entries: EXECUTION_MAX_ENTRIES, bytes: EXECUTION_MAX_BYTES, fileBytes: EXECUTION_MAX_FILE },
    read: async function* (index) {
      let offset = 0;
      for (;;) {
        const frame = await next();
        if (frame.index !== index) return fail();
        if (frame.kind === 'prepareFileEnd') { if (frame.bytes !== offset) return fail(); return; }
        if (frame.kind !== 'prepareData' || frame.offset !== offset || typeof frame.data !== 'string' || frame.data.length > 87384) return fail();
        const data = Buffer.from(frame.data, 'base64');
        if (!data.length || data.length > 65536 || data.toString('base64') !== frame.data || data.length > files[index]!.bytes - offset) return fail();
        offset += data.length; yield data;
      }
    },
  });
  if ((await next()).kind !== 'prepareEnd') return fail();
  return { files, links, directories: directories.map(row => row.path), directoryModes: Object.fromEntries(directories.map(row => [row.path, row.mode])), received };
}
