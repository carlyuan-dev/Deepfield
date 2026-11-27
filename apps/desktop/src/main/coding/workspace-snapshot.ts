import { resolveWorkspaceLink, validateWorkspaceLinks, type LinkTreeEntry } from '../execution/workspace-links.js';
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readlink, symlink, realpath, rm, statfs, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { EXECUTION_MAX_FILES, EXECUTION_MAX_BYTES, EXECUTION_MAX_FILE, EXECUTION_MAX_ENTRIES, WORKSPACE_SCAN_MAX_ENTRIES } from '../execution/limits.js';
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isPublicSourceResource, publicResourcePath, snapshotOmission, validatePublicResourceGrants, type PublicResourceGrant } from './public-source-resource.js';
export { snapshotOmission } from './public-source-resource.js';

export interface SnapshotFile {
  path: string;
  bytes: number;
  sha256: string;
  mode: number;
}
export type OmissionReason = "protected" | "dependency_environment" | "symbolic_link" | "hard_link" | "special_file" | "mount";
export interface WorkspaceSnapshot {
  version: 1;
  id: string;
  sourcePath: string;
  sourceIdentity: { device: number; inode: number };
  storagePath: string;
  copyPath: string;
  createdAt: string;
  files: SnapshotFile[];
  directories: string[];
  links?: { path: string; target: string }[];
  /** Older snapshots did not persist directory permissions. */
  directoryModes?: Record<string, number>;
  omitted: { path: string; reason: OmissionReason }[];
  publicResourceGrants?: PublicResourceGrant[];
}
interface PrepareOptions {
  source: string;
  /** Trusted private storage, outside the selected source. Not supplied by a model. */
  storage: string;
  /** Host-owned application data and workspace roots. Never model-supplied. */
  forbiddenRoots: readonly string[];
  limits?: { files: number; bytes: number };
  signal?: AbortSignal;
  /** Trusted host review only; never sourced from model/renderer input. */
  publicResourceGrants?: readonly PublicResourceGrant[];
}
function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}
async function selectedDirectory(path: string): Promise<string> {
  const absolute = resolve(path);
  const info = await lstat(absolute);
  if (info.isSymbolicLink()) throw new Error("workspace_symbolic_directory");
  if (!info.isDirectory()) throw new Error("workspace_not_directory");
  return realpath(absolute);
}

/**
 * Trusted import only. This is NOT an ExecutionEnv or a file-tool sandbox.
 * Dependencies are reported separately; an imported snapshot alone does not
 * establish an executable environment. No tool receives access here.
 */
export async function prepareWorkspaceSnapshot(options: PrepareOptions): Promise<WorkspaceSnapshot> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const publicResourceGrants = validatePublicResourceGrants(options.publicResourceGrants);
  const limits = options.limits ?? { files: EXECUTION_MAX_FILES, bytes: EXECUTION_MAX_BYTES };
  if (!Number.isSafeInteger(limits.files) || limits.files < 1 || !Number.isSafeInteger(limits.bytes) || limits.bytes < 1) throw new Error("workspace_invalid_limits");
  const source = await selectedDirectory(options.source);
  if (source.split(sep).some(part => snapshotOmission(part) === "protected")) throw new Error("workspace_protected_source");
  const storage = await selectedDirectory(options.storage);
  if (contains(source, storage) || contains(storage, source)) throw new Error("workspace_storage_overlap");
  const forbiddenRoots = await Promise.all(options.forbiddenRoots.map(selectedDirectory));
  if (forbiddenRoots.some(root => contains(root, source))) throw new Error("workspace_protected_source");
  const rootInfo = await lstat(source);
  const files: SnapshotFile[] = [];
  const directories: string[] = [];
  const directoryModes: Record<string, number> = Object.create(null);
  const directoryVersions: { path: string; device: number; inode: number; mtimeMs: number; ctimeMs: number }[] = [];
  const omitted: WorkspaceSnapshot["omitted"] = [];
  const planned: { path: string; device: number; inode: number; bytes: number; mtimeMs: number; ctimeMs: number; mode: number; publicHash?: string }[] = [];
  const links: { path: string; target: string }[] = [];
  const linkVersions: { path: string; target: string; device: number; inode: number; mtimeMs: number; ctimeMs: number }[] = [];
  let totalBytes = 0;
  let entries = 0;
  async function scan(directory: string, prefix: string): Promise<void> {
    signal?.throwIfAborted();
    const before = await lstat(directory);
    if (!before.isDirectory() || before.isSymbolicLink() || await realpath(directory) !== directory) throw new Error("workspace_source_changed");
    if (prefix) directoryModes[prefix] = before.mode & 0o777;
    directoryVersions.push({ path: directory, device: before.dev, inode: before.ino, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs });
    for (const name of (await readdir(directory)).sort()) {
      signal?.throwIfAborted();
      if (++entries > WORKSPACE_SCAN_MAX_ENTRIES) throw new Error("workspace_capacity_scan");
      const path = prefix ? `${prefix}/${name}` : name;
      const forbidden = forbiddenRoots.some(root => contains(root, join(directory, name)));
      const omission = forbidden ? "protected" : snapshotOmission(name);
      if (omission && (forbidden || !publicResourcePath(path))) { omitted.push({ path, reason: omission }); continue; }
      const absolute = join(directory, name);
      const info = await lstat(absolute);
      if (info.isSymbolicLink()) {
        if (omission || info.dev !== rootInfo.dev) { omitted.push({ path, reason: "symbolic_link" }); continue; }
        linkVersions.push({ path, target: await readlink(absolute), device: info.dev, inode: info.ino, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs });
        if (directories.length + planned.length + linkVersions.length > EXECUTION_MAX_ENTRIES) throw new Error('workspace_capacity_entries');
        continue;
      }
      if (info.dev !== rootInfo.dev) { omitted.push({ path, reason: "mount" }); continue; }
      if (info.isDirectory()) { if (omission) omitted.push({ path, reason: omission }); else {
        directories.push(path);
        if (directories.length + planned.length + linkVersions.length > EXECUTION_MAX_ENTRIES) throw new Error('workspace_capacity_entries');
        await scan(absolute, path);
      } continue; }
      if (!info.isFile()) { omitted.push({ path, reason: "special_file" }); continue; }
      if (info.nlink !== 1) { omitted.push({ path, reason: "hard_link" }); continue; }
      let publicHash: string | undefined;
      if (omission) {
        if (info.size > 1024 * 1024 || await realpath(absolute) !== absolute) { omitted.push({ path, reason: omission }); continue; }
        const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const before = await handle.stat();
          if (!before.isFile() || before.nlink !== 1 || before.dev !== info.dev || before.ino !== info.ino || before.size !== info.size || before.mtimeMs !== info.mtimeMs || before.ctimeMs !== info.ctimeMs) throw new Error('workspace_source_changed');
          const content = Buffer.alloc(info.size + 1); let offset = 0;
          while (offset < content.length) { const read = await handle.read(content, offset, content.length - offset, null); if (!read.bytesRead) break; offset += read.bytesRead; }
          const after = await handle.stat();
          if (offset !== info.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error('workspace_source_changed');
          if (!isPublicSourceResource(path, content.subarray(0, offset), publicResourceGrants)) { omitted.push({ path, reason: omission }); continue; }
          publicHash = createHash('sha256').update(content.subarray(0, offset)).digest('hex');
        } finally { await handle.close(); }
      }
      totalBytes += info.size;
      if (info.size > EXECUTION_MAX_FILE) throw new Error('workspace_capacity_file');
      if (totalBytes > limits.bytes) throw new Error("workspace_capacity_bytes");
      planned.push({ path, device: info.dev, inode: info.ino, bytes: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, mode: info.mode & 0o777, ...(publicHash ? { publicHash } : {}) });
      if (planned.length > limits.files) throw new Error('workspace_capacity_files');
      if (directories.length + planned.length + linkVersions.length > EXECUTION_MAX_ENTRIES) throw new Error('workspace_capacity_entries');
    }
    const after = await lstat(directory);
    if (before.ino !== after.ino || before.dev !== after.dev || before.mtimeMs !== after.mtimeMs) throw new Error("workspace_source_changed");
  }
  await scan(source, "");
  const inventory = new Map<string, LinkTreeEntry>([
    ...directories.map(path => [path, { path, kind: 'directory' }] as [string, LinkTreeEntry]),
    ...planned.map(row => [row.path, { path: row.path, kind: 'file' }] as [string, LinkTreeEntry]),
    ...linkVersions.map(row => [row.path, { path: row.path, kind: 'symlink', target: row.target }] as [string, LinkTreeEntry]),
  ]);
  for (const row of linkVersions) {
    try { resolveWorkspaceLink(inventory, row.path); links.push({ path: row.path, target: row.target }); }
    catch { omitted.push({ path: row.path, reason: 'symbolic_link' }); }
  }
  const admittedLinks = new Set(links.map(link => link.path));
  validateWorkspaceLinks([...inventory.values()].filter(row => row.kind !== 'symlink' || admittedLinks.has(row.path)));
  const free = await statfs(storage);
  if (free.bavail * free.bsize < totalBytes + 16 * 1024 ** 2) throw new Error("workspace_capacity_disk");
  signal?.throwIfAborted();
  const id = randomUUID();
  const storagePath = join(storage, id);
  const copyPath = join(storagePath, "work");
  await mkdir(storagePath, { mode: 0o700 });
  try {
    await mkdir(copyPath, { mode: 0o700 });
    for (const directory of directories) {
      signal?.throwIfAborted();
      await mkdir(join(copyPath, directory), { mode: 0o700 });
    }
    for (const item of planned) {
      signal?.throwIfAborted();
      const sourceFile = join(source, item.path);
      if (await realpath(sourceFile) !== sourceFile) throw new Error("workspace_source_changed");
      const handle = await open(sourceFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = await handle.stat();
        if (!before.isFile() || before.nlink !== 1 || before.dev !== item.device || before.ino !== item.inode || before.size !== item.bytes || before.mtimeMs !== item.mtimeMs || before.ctimeMs !== item.ctimeMs) throw new Error("workspace_source_changed");
        // Stream only the preflight size. Growing files cannot bypass capacity
        // limits, and a large source file does not require an equally large Buffer.
        const destination = join(copyPath, item.path);
        const target = await open(destination, "wx", 0o600);
        const digest = createHash("sha256");
        try {
          const buffer = Buffer.alloc(Math.min(64 * 1024, Math.max(1, item.bytes)));
          let offset = 0;
          while (offset < item.bytes) {
            signal?.throwIfAborted();
            const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, item.bytes - offset), offset);
            if (bytesRead === 0) throw new Error("workspace_source_changed");
            const chunk = buffer.subarray(0, bytesRead);
            digest.update(chunk);
            await target.writeFile(chunk);
            offset += bytesRead;
          }
          const after = await handle.stat();
          if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error("workspace_source_changed");
          const sha256 = digest.digest('hex');
          if (item.publicHash && item.publicHash !== sha256) throw new Error('workspace_source_changed');
          files.push({ path: item.path, bytes: item.bytes, sha256, mode: item.mode });
        } finally { await target.close(); }
      } finally { await handle.close(); }
    }
    for (const row of linkVersions) {
      const current = await lstat(join(source, row.path));
      if (!current.isSymbolicLink() || current.dev !== row.device || current.ino !== row.inode || current.mtimeMs !== row.mtimeMs || current.ctimeMs !== row.ctimeMs || await readlink(join(source, row.path)) !== row.target) throw new Error('workspace_source_changed');
    }
    for (const row of links) await symlink(row.target, join(copyPath, row.path));
    signal?.throwIfAborted();
    for (const directory of directoryVersions) {
      signal?.throwIfAborted();
      const current = await lstat(directory.path);
      if (!current.isDirectory() || current.dev !== directory.device || current.ino !== directory.inode || current.mtimeMs !== directory.mtimeMs || current.ctimeMs !== directory.ctimeMs) throw new Error("workspace_source_changed");
    }
    const finalRoot = await lstat(source);
    if (finalRoot.ino !== rootInfo.ino || finalRoot.dev !== rootInfo.dev || finalRoot.isSymbolicLink()) throw new Error("workspace_source_changed");
    const snapshot: WorkspaceSnapshot = {
      version: 1, id, sourcePath: source, sourceIdentity: { device: rootInfo.dev, inode: rootInfo.ino },
      storagePath, copyPath, createdAt: new Date().toISOString(), files, directories, directoryModes, links, omitted,
      ...(publicResourceGrants.length ? { publicResourceGrants } : {}),
    };
    await writeFile(join(storagePath, "manifest.json"), JSON.stringify(snapshot), { flag: "wx", mode: 0o600 });
    return snapshot;
  } catch (error) {
    await rm(storagePath, { recursive: true, force: true });
    throw error;
  }
}
