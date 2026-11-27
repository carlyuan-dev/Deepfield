import { evaluationRuntimeEnvironment } from './runtime-environment.js';
import { randomUUID, createHash } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boundedCommand } from './bounded-command.js';
import { checkSourceCapacity } from './source-capacity.js';
import { receivePreparedSource } from './prepare-image-stream.js';
import { openDockerChannel } from './docker-channel.js';
import { dockerToolchainProbe } from './docker-controller-source.js';
import { WorkspaceFrameBudget } from '../../apps/desktop/src/main/execution/workspace-frame-budget.js';
import { WORKSPACE_MANIFEST_BYTES } from '../../apps/desktop/src/main/execution/workspace-transfer.js';
import { snapshotOmission } from '../../apps/desktop/src/main/coding/workspace-snapshot.js';
import { isPublicSourceResource, publicResourcePath, validatePublicResourceGrants, type PublicResourceGrant } from '../../apps/desktop/src/main/coding/public-source-resource.js';
import { EXECUTION_MAX_BYTES, EXECUTION_MAX_ENTRIES, EXECUTION_MAX_FILE, EXECUTION_MAX_FILES } from '../../apps/desktop/src/main/execution/limits.js';
import { validateWorkspaceLinks } from '../../apps/desktop/src/main/execution/workspace-links.js';

export interface PreparedSourceFile { path: string; bytes: number; sha256: string; mode: number }
export interface PreparedSourceLink { path: string; target: string }
export interface PreparedCodingImage {
  version: 1; originalImageId: string; agentImageId: string; agentImageTag: string;
  platform: string;
  baseCommit: string; sourceDirectory: string; storagePath: string;
  files: PreparedSourceFile[]; directories: string[]; sourceDigest: string;
  links?: PreparedSourceLink[];
  publicResourceGrants?: PublicResourceGrant[];
  directoryModes?: Record<string, number>;
  runtimeEnvironment?: Readonly<Record<string, string>>;
  codingToolchain?: { version: 1; ripgrep: string; lockSha256: string };
}
export const sourceDigest = (files: PreparedSourceFile[], links: readonly PreparedSourceLink[] = []) => createHash('sha256').update(JSON.stringify(links.length ? { files, links } : files)).digest('hex');

export async function verifyPreparedSourceLinks(root: string, links: readonly PreparedSourceLink[] = []) {
  const canonical = await realpath(root);
  for (const link of links) {
    const path = join(canonical, link.path), before = await lstat(path);
    if (await realpath(dirname(path)) !== dirname(path) || !before.isSymbolicLink() || await readlink(path) !== link.target) throw new Error('coding_eval_source_link_changed');
    const after = await lstat(path);
    if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('coding_eval_source_link_changed');
  }
}

/** Also used by patch extraction, before any repository-relative materialization. */
export async function checkPreparedPaths(files: PreparedSourceFile[], directories: string[], resources?: { grants?: readonly PublicResourceGrant[]; read(file: PreparedSourceFile): Promise<Uint8Array> }, links: readonly PreparedSourceLink[] = []) {
  const grants = validatePublicResourceGrants(resources?.grants);
  if (files.some(file => ![0o100644,0o100755].includes(file.mode))) throw new Error('coding_eval_source_entry_unsupported');
  if (files.length > EXECUTION_MAX_FILES || files.length + directories.length + links.length > EXECUTION_MAX_ENTRIES) throw new Error('coding_eval_source_capacity');
  if (Buffer.byteLength(JSON.stringify({ files, directories, links })) > WORKSPACE_MANIFEST_BYTES) throw new Error('coding_eval_source_manifest_limit');
  const entries = [...directories.map(path => ({ path, directory: true })), ...files.map(file => ({ path: file.path, directory: false })), ...links.map(link => ({ path: link.path, directory: false, link: true }))];
  const seen = new Map<string, { path: string; directory: boolean }>();
  for (const item of entries) {
    const path = item.path;
    if (typeof path !== 'string' || !path || path.length > 4096 || /[\\\x00-\x1f\x7f:]/u.test(path) || path.split('/').length > 128 ||
      path.split('/').some(part => !part || part === '.' || part === '..' || Buffer.byteLength(part) > 255 || part.endsWith('.') || part.endsWith(' '))) throw new Error('coding_eval_source_path');
    if (path.split('/').some(part => snapshotOmission(part))) {
      if (item.directory || 'link' in item || !resources || !publicResourcePath(path)) throw new Error('coding_eval_source_path');
      const file = files.find(file => file.path === path)!;
      if (file.bytes > 1024 * 1024) throw new Error('coding_eval_source_protected');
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
  validateWorkspaceLinks([...directories.map(path => ({ path, kind: 'directory' as const })), ...files.map(file => ({ path: file.path, kind: 'file' as const })), ...links.map(link => ({ ...link, kind: 'symlink' as const }))]);
  const capacity = checkSourceCapacity({ truncated: false, tree: [
    ...directories.map(path => ({ path, type: 'tree', mode: '040000' })),
    ...files.map(file => ({ path: file.path, type: 'blob', mode: file.mode.toString(8), size: file.bytes })),
    ...links.map(link => ({ ...link, type: 'blob', mode: '120000', size: Buffer.byteLength(link.target) })),
  ] });
  if (!capacity.eligibleForImagePreflight) throw new Error(`coding_eval_source_capacity:${capacity.reasons.join(',')}`);
}

/** Only this invocation's private temporary tree may have permissions relaxed.
 * chmod operates on no-follow directory handles; links are only unlinked by rm. */
async function removePreparedStorage(path: string, identity: { dev: number; ino: number; uid: number }) {
  async function writable(directory: string, root = false) {
    const file = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isDirectory() || info.uid !== identity.uid || info.dev !== identity.dev ||
        (root && info.ino !== identity.ino)) throw new Error('coding_eval_prepare_cleanup_unsafe');
      await file.chmod((info.mode & 0o777) | 0o700);
      const current = await lstat(directory);
      if (!current.isDirectory() || current.dev !== info.dev || current.ino !== info.ino) throw new Error('coding_eval_prepare_cleanup_changed');
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) await writable(join(directory, entry.name));
      }
    } finally { await file.close(); }
  }
  await writable(path, true);
  await rm(path, { recursive: true, force: true });
}

/** Caller supplies an image built from the official task Dockerfile alone;
 * gold/test patches and scoring assets must remain exclusively with the scorer. */
export async function prepareCodingImage(input: { officialImage: string; baseCommit: string; storage: string; dockerHost: string; toolchainCache?: string; publicResourceGrants?: readonly PublicResourceGrant[]; runtimeEnvironment?: Readonly<Record<string, string>> }): Promise<PreparedCodingImage> {
  const runtimeEnvironment = evaluationRuntimeEnvironment(input.runtimeEnvironment);
  if (!/^[a-f0-9]{40}$/.test(input.baseCommit)) throw new Error('coding_eval_base_commit_invalid');
  const publicResourceGrants = validatePublicResourceGrants(input.publicResourceGrants);
  await mkdir(input.storage, { recursive: true, mode: 0o700 });
  const storagePath = await mkdtemp(join(input.storage, 'prepared-'));
  const storageIdentity = await lstat(storagePath);
  const tag = `deepfield-coding-agent:${randomUUID()}`, parentTag = `deepfield-coding-source:${randomUUID()}`, name = `deepfield-prepare-${randomUUID()}`;
  const docker = (args: string[], value?: string) => boundedCommand('docker', args, { env: { DOCKER_HOST: input.dockerHost }, ...(value ? { input: value } : {}), timeoutMs: 120000 });
  let createdImage = false, taggedParent = false;
  try {
    const [image] = JSON.parse((await docker(['image', 'inspect', input.officialImage])).toString()) as Array<{ Id: string; Os: string; Architecture: string; Config: { Volumes?: object; OnBuild?: string[] } }>;
    if (!image || !/^sha256:[a-f0-9]{64}$/.test(image.Id) || image.Os !== 'linux' || !['amd64', 'arm64'].includes(image.Architecture) || Object.keys(image.Config.Volumes ?? {}).length || image.Config.OnBuild?.length) throw new Error('coding_eval_image_configuration');
    const platform = `linux/${image.Architecture}`;
    const code = await readFile(new URL('./prepare-image.py', import.meta.url), 'utf8');
    const request = { baseCommit: input.baseCommit, maxFiles: EXECUTION_MAX_FILES, maxBytes: EXECUTION_MAX_BYTES, maxFileBytes: EXECUTION_MAX_FILE, maxEntries: EXECUTION_MAX_ENTRIES };
    const connection = openDockerChannel('docker', ['run', '--rm', '--init', '--platform', platform, '--pull', 'never', '--name', name, '--network', 'none', '--read-only', '--no-healthcheck', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '96', '--memory', '256m', '--memory-swap', '256m', '--cpus', '2', '--user', '0:0', '--entrypoint', '/usr/bin/python3', image.Id, '-I', '-S', '-c', code, JSON.stringify({ ...request, action: 'export' })],
      input.dockerHost, new AbortController().signal, 120000,
      new WorkspaceFrameBudget(Math.ceil(EXECUTION_MAX_BYTES / 3) * 4 + 2 * WORKSPACE_MANIFEST_BYTES + 8 * 1024 * 1024), 1024 * 1024);
    let exported: Awaited<ReturnType<typeof receivePreparedSource>>;
    try {
      exported = await receivePreparedSource(connection.channel, storagePath);
      await connection.complete();
    } catch (error) {
      try { await docker(['rm', '-f', name]); } catch { /* --rm already removes completed/failed containers. */ }
      throw error;
    } finally { connection.destroy(); }
    const { files, received } = exported;
    const objects = new Map(files.map((file, index) => [file.path, join(received.storagePath, String(index))]));
    await checkPreparedPaths(files, exported.directories, { grants: publicResourceGrants, read: async file => {
      // Only the existing public-resource inspection path may allocate a body,
      // and only after the independent 1MiB protection limit has been checked.
      if (file.bytes > 1024 * 1024) throw new Error('coding_eval_source_protected');
      const handle = await open(objects.get(file.path)!, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size !== file.bytes) throw new Error('coding_eval_source_content');
        return await handle.readFile();
      } finally { await handle.close(); }
    } }, exported.links);
    const sourceDirectory = join(storagePath, 'source'); await mkdir(sourceDirectory, { mode: 0o700 });
    for (const directory of [...exported.directories].sort((a, b) => a.split('/').length - b.split('/').length)) await mkdir(join(sourceDirectory, directory), { mode: 0o700 });
    for (const [index, file] of files.entries()) {
      const path = join(sourceDirectory, file.path);
      await copyFile(join(received.storagePath, String(index)), path, constants.COPYFILE_EXCL);
      await chmod(path, file.mode === 0o100755 ? 0o755 : 0o644);
    }
    for (const link of exported.links) await symlink(link.target, join(sourceDirectory, link.path));
    await rm(received.storagePath, { recursive: true, force: true });
    const instruction = ['/usr/bin/python3', '-I', '-S', '-c', code, JSON.stringify({ ...request, action: 'sanitize' })];
    // Both benchmark Agents receive this same prepared image. The context
    // builder verifies pinned offline assets; task code never installs tools.
    const toolchainContext = join(storagePath, 'toolchain');
    await boundedCommand('python3', ['-P', fileURLToPath(new URL('../execution/coding-toolchain.py', import.meta.url)), 'context',
      '--cache', input.toolchainCache ?? fileURLToPath(new URL('../../out/execution/toolchain-cache', import.meta.url)),
      '--arch', image.Architecture, '--output', toolchainContext]);
    const toolchainLock = await readFile(new URL('../execution/coding-toolchain.lock.json', import.meta.url));
    const codingToolchain = { version: 1 as const, ripgrep: (JSON.parse(toolchainLock.toString()) as { ripgrepVersion: string }).ripgrepVersion,
      lockSha256: createHash('sha256').update(toolchainLock).digest('hex') };
    // BuildKit treats FROM sha256:<local-id> as a registry name. A private UUID
    // alias pins the inspected local ID without consulting a mutable input tag.
    await docker(['image', 'tag', image.Id, parentTag]); taggedParent = true;
    const dockerfile = `FROM ${parentTag}\nUSER 0:0\nHEALTHCHECK NONE\nCOPY bin/ /usr/local/bin/\n${image.Architecture === 'arm64' ? 'COPY lib/ /usr/local/lib/\n' : ''}COPY licenses/ /usr/local/share/licenses/coding-toolchain/\nRUN ${JSON.stringify(instruction)}\nWORKDIR /testbed\n`;
    await writeFile(join(toolchainContext, 'Dockerfile'), dockerfile, { flag: 'wx' });
    await docker(['build', '--platform', platform, '--network=none', '--pull=false', '-t', tag, toolchainContext]); createdImage = true;
    const [agent] = JSON.parse((await docker(['image', 'inspect', tag])).toString()) as Array<{ Id: string }>;
    if (!agent || !/^sha256:[a-f0-9]{64}$/.test(agent.Id)) throw new Error('coding_eval_prepared_image_missing');
    try {
      await docker(['run', '--rm', '--init', '--platform', platform, '--pull', 'never', '--name', name,
        '--network', 'none', '--read-only', '--no-healthcheck', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '--pids-limit', '96', '--memory', '256m', '--memory-swap', '256m', '--cpus', '2', '--user', '1000:1000',
        '--entrypoint', '/usr/bin/python3', agent.Id, '-I', '-S', '-c', await dockerToolchainProbe()]);
    } catch (error) {
      // Also remove a container left behind if the bounded host command timed out.
      try { await docker(['rm', '-f', name]); } catch { /* --rm may already have removed it. */ }
      throw error;
    }
    const prepared: PreparedCodingImage = { version: 1, originalImageId: image.Id, agentImageId: agent.Id, agentImageTag: tag, platform, baseCommit: input.baseCommit,
      storagePath, sourceDirectory, files, codingToolchain, ...(exported.links.length ? { links: exported.links } : {}), ...(Object.keys(runtimeEnvironment).length ? { runtimeEnvironment } : {}), directories: exported.directories, directoryModes: exported.directoryModes, sourceDigest: sourceDigest(files, exported.links), ...(publicResourceGrants.length ? { publicResourceGrants } : {}) };
    await writeFile(join(storagePath, 'prepared.json'), JSON.stringify(prepared, null, 2), { mode: 0o600 });
    if (taggedParent) { await docker(['image', 'rm', parentTag]); taggedParent = false; }
    for (const directory of [...exported.directories].sort((a, b) => b.split('/').length - a.split('/').length)) await chmod(join(sourceDirectory, directory), exported.directoryModes[directory]!);
    return prepared;
  } catch (error) {
    const failures = [error];
    if (createdImage) { try { await docker(['image', 'rm', tag]); } catch (cleanup) { failures.push(cleanup); } }
    try { await removePreparedStorage(storagePath, storageIdentity); } catch (cleanup) { failures.push(cleanup); }
    if (taggedParent) { try { await docker(['image', 'rm', parentTag]); } catch (cleanup) { failures.push(cleanup); } }
    if (failures.length > 1) throw new AggregateError(failures, `coding_eval_prepare_cleanup_failed:${storagePath}`, { cause: error });
    throw error;
  }
}
