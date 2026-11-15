import { randomUUID, createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { boundedCommand } from './bounded-command.js';
import { checkSourceCapacity } from './source-capacity.js';
import { receiveArtifact } from '../../apps/desktop/src/main/execution/receive-artifact.js';
import { snapshotOmission } from '../../apps/desktop/src/main/coding/workspace-snapshot.js';
import { isPublicSourceResource, publicResourcePath, validatePublicResourceGrants, type PublicResourceGrant } from '../../apps/desktop/src/main/coding/public-source-resource.js';
import { EXECUTION_MAX_BYTES, EXECUTION_MAX_ENTRIES, EXECUTION_MAX_FILE, EXECUTION_MAX_FILES } from '../../apps/desktop/src/main/execution/limits.js';

export interface PreparedSourceFile { path: string; bytes: number; sha256: string; mode: number }
export interface PreparedCodingImage {
  version: 1; originalImageId: string; agentImageId: string; agentImageTag: string;
  platform: string;
  baseCommit: string; sourceDirectory: string; storagePath: string;
  files: PreparedSourceFile[]; directories: string[]; sourceDigest: string;
  publicResourceGrants?: PublicResourceGrant[];
}
export const sourceDigest = (files: PreparedSourceFile[]) => createHash('sha256').update(JSON.stringify(files)).digest('hex');

/** Also used by patch extraction, before any repository-relative materialization. */
export async function checkPreparedPaths(files: PreparedSourceFile[], directories: string[], resources?: { grants?: readonly PublicResourceGrant[]; read(file: PreparedSourceFile): Promise<Uint8Array> }) {
  const grants = validatePublicResourceGrants(resources?.grants);
  if (files.length > EXECUTION_MAX_FILES || files.length + directories.length > EXECUTION_MAX_ENTRIES) throw new Error('coding_eval_source_capacity');
  const entries = [...directories.map(path => ({ path, directory: true })), ...files.map(file => ({ path: file.path, directory: false }))];
  const seen = new Map<string, { path: string; directory: boolean }>();
  for (const item of entries) {
    const path = item.path;
    if (typeof path !== 'string' || !path || path.length > 4096 || /[\\\x00-\x1f\x7f:]/u.test(path) || path.split('/').length > 128 ||
      path.split('/').some(part => !part || part === '.' || part === '..' || Buffer.byteLength(part) > 255 || part.endsWith('.') || part.endsWith(' '))) throw new Error('coding_eval_source_path');
    if (path.split('/').some(part => snapshotOmission(part))) {
      if (item.directory || !resources || !publicResourcePath(path)) throw new Error('coding_eval_source_path');
      const file = files.find(file => file.path === path)!;
      const content = await resources.read(file);
      if (content.byteLength !== file.bytes || createHash('sha256').update(content).digest('hex') !== file.sha256 || !isPublicSourceResource(path, content, grants)) throw new Error('coding_eval_source_protected');
    }
    const key = path.normalize('NFC').toLowerCase();
    if (seen.has(key)) throw new Error('coding_eval_source_path');
    seen.set(key, item);
  }
  for (const { path } of entries) {
    const parts = path.split('/');
    for (let index = 1; index < parts.length; index++) {
      const parent = parts.slice(0, index).join('/'), entry = seen.get(parent.normalize('NFC').toLowerCase());
      if (!entry?.directory || entry.path !== parent) throw new Error('coding_eval_source_path');
    }
  }
  const capacity = checkSourceCapacity({ truncated: false, tree: [
    ...directories.map(path => ({ path, type: 'tree', mode: '040000' })),
    ...files.map(file => ({ path: file.path, type: 'blob', mode: file.mode.toString(8), size: file.bytes })),
  ] });
  if (!capacity.eligibleForImagePreflight) throw new Error(`coding_eval_source_capacity:${capacity.reasons.join(',')}`);
}

/** Caller supplies an image built from the official task Dockerfile alone;
 * gold/test patches and scoring assets must remain exclusively with the scorer. */
export async function prepareCodingImage(input: { officialImage: string; baseCommit: string; storage: string; dockerHost: string; publicResourceGrants?: readonly PublicResourceGrant[] }): Promise<PreparedCodingImage> {
  if (!/^[a-f0-9]{40}$/.test(input.baseCommit)) throw new Error('coding_eval_base_commit_invalid');
  const publicResourceGrants = validatePublicResourceGrants(input.publicResourceGrants);
  await mkdir(input.storage, { recursive: true, mode: 0o700 });
  const storagePath = await mkdtemp(join(input.storage, 'prepared-'));
  const tag = `deepfield-coding-agent:${randomUUID()}`, parentTag = `deepfield-coding-source:${randomUUID()}`, name = `deepfield-prepare-${randomUUID()}`;
  const docker = (args: string[], value?: string) => boundedCommand('docker', args, { env: { DOCKER_HOST: input.dockerHost }, ...(value ? { input: value } : {}), timeoutMs: 120000 });
  let createdImage = false, taggedParent = false;
  try {
    const [image] = JSON.parse((await docker(['image', 'inspect', input.officialImage])).toString()) as Array<{ Id: string; Os: string; Architecture: string; Config: { Volumes?: object; OnBuild?: string[] } }>;
    if (!image || !/^sha256:[a-f0-9]{64}$/.test(image.Id) || image.Os !== 'linux' || !['amd64', 'arm64'].includes(image.Architecture) || Object.keys(image.Config.Volumes ?? {}).length || image.Config.OnBuild?.length) throw new Error('coding_eval_image_configuration');
    const platform = `linux/${image.Architecture}`;
    const code = await readFile(new URL('./prepare-image.py', import.meta.url), 'utf8');
    const request = { baseCommit: input.baseCommit, maxFiles: EXECUTION_MAX_FILES, maxBytes: EXECUTION_MAX_BYTES, maxFileBytes: EXECUTION_MAX_FILE, maxEntries: EXECUTION_MAX_ENTRIES };
    let exported: { files: Array<PreparedSourceFile & { contentBase64: string }>; directories: string[] };
    try {
      exported = JSON.parse((await docker(['run', '--rm', '--init', '--platform', platform, '--pull', 'never', '--name', name, '--network', 'none', '--read-only', '--no-healthcheck', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '96', '--memory', '256m', '--cpus', '2', '--user', '0:0', '--entrypoint', '/usr/bin/python3', image.Id, '-I', '-S', '-c', code, JSON.stringify({ ...request, action: 'export' })])).toString());
    } catch (error) {
      try { await docker(['rm', '-f', name]); } catch { /* --rm already removes completed/failed containers. */ }
      throw error;
    }
    if (!Array.isArray(exported.files) || !Array.isArray(exported.directories)) throw new Error('coding_eval_source_manifest');
    const files = exported.files.map(({ path, bytes, sha256, mode }) => ({ path, bytes, sha256, mode }));
    await checkPreparedPaths(files, exported.directories, { grants: publicResourceGrants, read: async file => {
      const encoded = exported.files.find(item => item.path === file.path)!.contentBase64;
      if (typeof encoded !== 'string' || encoded.length > 4 * Math.ceil(EXECUTION_MAX_FILE / 3)) throw new Error('coding_eval_source_content');
      const content = Buffer.from(encoded, 'base64');
      if (content.toString('base64') !== encoded) throw new Error('coding_eval_source_content');
      return content;
    } });
    const received = await receiveArtifact({ storage: storagePath,
      manifest: files.map(file => ({ ...file, type: 'file' })),
      limits: { files: EXECUTION_MAX_FILES, bytes: EXECUTION_MAX_BYTES, entries: EXECUTION_MAX_ENTRIES, fileBytes: EXECUTION_MAX_FILE },
      read: async function* (index) {
        const encoded = exported.files[index]!.contentBase64;
        if (typeof encoded !== 'string' || encoded.length > 4 * Math.ceil(EXECUTION_MAX_FILE / 3)) throw new Error('coding_eval_source_content');
        const bytes = Buffer.from(encoded, 'base64');
        if (bytes.toString('base64') !== encoded) throw new Error('coding_eval_source_content');
        yield bytes;
      },
    });
    const sourceDirectory = join(storagePath, 'source'); await mkdir(sourceDirectory, { mode: 0o700 });
    for (const directory of exported.directories) await mkdir(join(sourceDirectory, directory), { recursive: true, mode: 0o700 });
    for (const [index, file] of files.entries()) {
      const path = join(sourceDirectory, file.path);
      await writeFile(path, await readFile(join(received.storagePath, String(index))), { flag: 'wx', mode: 0o600 });
      await chmod(path, file.mode === 0o100755 ? 0o755 : 0o644);
    }
    await rm(received.storagePath, { recursive: true, force: true });
    const instruction = ['/usr/bin/python3', '-I', '-S', '-c', code, JSON.stringify({ ...request, action: 'sanitize' })];
    // BuildKit treats FROM sha256:<local-id> as a registry name. A private UUID
    // alias pins the inspected local ID without consulting a mutable input tag.
    await docker(['image', 'tag', image.Id, parentTag]); taggedParent = true;
    const dockerfile = `FROM ${parentTag}\nUSER 0:0\nHEALTHCHECK NONE\nRUN ${JSON.stringify(instruction)}\nWORKDIR /testbed\n`;
    await docker(['build', '--platform', platform, '--network=none', '--pull=false', '-t', tag, '-'], dockerfile); createdImage = true;
    const [agent] = JSON.parse((await docker(['image', 'inspect', tag])).toString()) as Array<{ Id: string }>;
    if (!agent || !/^sha256:[a-f0-9]{64}$/.test(agent.Id)) throw new Error('coding_eval_prepared_image_missing');
    const prepared: PreparedCodingImage = { version: 1, originalImageId: image.Id, agentImageId: agent.Id, agentImageTag: tag, platform, baseCommit: input.baseCommit,
      storagePath, sourceDirectory, files, directories: exported.directories, sourceDigest: sourceDigest(files), ...(publicResourceGrants.length ? { publicResourceGrants } : {}) };
    await writeFile(join(storagePath, 'prepared.json'), JSON.stringify(prepared, null, 2), { mode: 0o600 });
    return prepared;
  } catch (error) {
    if (createdImage) { try { await docker(['image', 'rm', tag]); } catch { /* Only this invocation's generated tag. */ } }
    await rm(storagePath, { recursive: true, force: true }); throw error;
  } finally { if (taggedParent) await docker(['image', 'rm', parentTag]); }
}
