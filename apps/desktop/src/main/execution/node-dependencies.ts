import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { downloadDependency, readDependencyCache, writeDependencyCache, pruneDependencyCache } from './dependency-cache.js';
const MAX_PACKAGE = 4 * 1024 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024;
const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const sri = (data: Uint8Array) => `sha512-${createHash('sha512').update(data).digest('base64')}`;
const packageName = /^(?:@[a-z0-9][a-z0-9._-]{0,99}\/)?[a-z0-9][a-z0-9._-]{0,99}$/u;
const version = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/u;
const lifecycle = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'];
interface LockedPackage { path: string; name: string; version: string; resolved: string; integrity: string }
export interface NodeDependencies {
  version: 1; preparationId: string; sourceSha256: string; packageSha256: string; lockSha256: string;
  packageJson: string; packageLock: string;
  packages: (LockedPackage & { contentBase64: string })[];
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('node_dependencies_lock_unsupported');
  return value as Record<string, unknown>;
}
function parse(text: string) {
  if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('node_dependencies_manifest_limit');
  try { return object(JSON.parse(text)); } catch { throw new Error('node_dependencies_lock_unsupported'); }
}
function dependencies(value: unknown) {
  if (value === undefined) return {};
  const result = object(value);
  if (Object.keys(result).length > 32 || Object.entries(result).some(([name, spec]) => !packageName.test(name) || typeof spec !== 'string' || spec.length > 100 || !/^[~^<>=v0-9*][~^<>=| .0-9a-zA-Z*+-]*$/u.test(spec))) throw new Error('node_dependencies_spec_unsupported');
  return result;
}
function packagePath(path: string) {
  if (typeof path !== 'string' || path.length > 1024) throw new Error('node_dependencies_lock_unsupported');
  const parts = path.split('/'); let name = ''; let count = 0;
  for (let index = 0; index < parts.length;) {
    if (++count > 16 || parts[index++] !== 'node_modules') throw new Error('node_dependencies_lock_unsupported');
    name = parts[index++] ?? '';
    if (name.startsWith('@')) name += `/${parts[index++] ?? ''}`;
    if (!packageName.test(name)) throw new Error('node_dependencies_lock_unsupported');
  }
  return name;
}
function integrity(value: unknown): string {
  if (typeof value !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(value)) throw new Error('node_dependencies_integrity_unsupported');
  const bytes = Buffer.from(value.slice(7), 'base64');
  if (bytes.length !== 64 || `sha512-${bytes.toString('base64')}` !== value) throw new Error('node_dependencies_integrity_unsupported');
  return value;
}
function resolved(value: unknown, name: string, selectedVersion: string): string {
  if (typeof value !== 'string') throw new Error('node_dependencies_url');
  let url: URL; try { url = new URL(value); } catch { throw new Error('node_dependencies_url'); }
  if (url.protocol !== 'https:' || url.hostname !== 'registry.npmjs.org' || url.port || url.username || url.password || url.search || url.hash ||
    url.pathname !== `/${name}/-/${name.split('/').at(-1)}-${selectedVersion}.tgz`) throw new Error('node_dependencies_url');
  return url.href;
}
function unsupported(row: Record<string, unknown>) {
  if (row.workspaces || row.link || row.inBundle || row.hasShrinkwrap || row.optional || row.devOptional || row.optionalDependencies || row.bundledDependencies || row.bundleDependencies || Object.values(object(row.peerDependenciesMeta ?? {})).some(value => object(value).optional)) throw new Error('node_dependencies_lock_unsupported');
  if (row.hasInstallScript || row.gypfile || row.os || row.cpu || row.libc || lifecycle.some(name => object(row.scripts ?? {})[name] !== undefined)) throw new Error('node_dependencies_native_unsupported');
}
/** npm ci owns semver/closure resolution; this admission only permits a fixed,
 * bounded official tree and rejects unsupported execution mechanisms. */
export function validateNodeDependencyLock(packageJson: string, packageLock: string): LockedPackage[] {
  const manifest = parse(packageJson), lock = parse(packageLock);
  unsupported(manifest);
  if (lock.lockfileVersion !== 3) throw new Error('node_dependencies_lock_unsupported');
  const tree = object(lock.packages), root = object(tree['']); unsupported(root);
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const fromManifest = dependencies(manifest[field]), fromLock = dependencies(root[field]);
    if (JSON.stringify(Object.entries(fromManifest).sort()) !== JSON.stringify(Object.entries(fromLock).sort())) throw new Error('node_dependencies_manifest_mismatch');
  }
  if (Object.keys(tree).length > 33) throw new Error('node_dependencies_package_limit');
  const output: LockedPackage[] = [];
  for (const [path, value] of Object.entries(tree).sort()) {
    if (!path) continue;
    const name = packagePath(path); const row = object(value); unsupported(row);
    if (typeof row.version !== 'string' || row.version.length > 100 || !version.test(row.version) || row.name !== undefined && row.name !== name) throw new Error('node_dependencies_lock_unsupported');
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) dependencies(row[field]);
    output.push({ path, name, version: row.version, resolved: resolved(row.resolved, name, row.version), integrity: integrity(row.integrity) });
  }
  if (!output.length && ['dependencies', 'devDependencies', 'peerDependencies'].some(field => Object.keys(dependencies(manifest[field])).length)) throw new Error('node_dependencies_lock_incomplete');
  return output;
}

export async function prepareNodeDependencies(options: { files: { path: string; contentBase64: string }[]; sourceSha256?: string; cache: string; signal: AbortSignal; remainingBytes?: number; remainingPackages?: number }): Promise<NodeDependencies | undefined> {
  options.signal.throwIfAborted();
  const manifest = options.files.find(file => file.path === 'package.json');
  const lock = options.files.find(file => file.path === 'package-lock.json');
  if (!manifest && !lock) return undefined;
  if (!manifest) throw new Error('node_dependencies_manifest_missing');
  let packageJson: string, packageLock: string;
  try { packageJson = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(manifest.contentBase64, 'base64')); packageLock = lock ? new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(lock.contentBase64, 'base64')) : ''; }
  catch { throw new Error('node_dependencies_lock_unsupported'); }
  if (!lock) {
    const root = parse(packageJson); unsupported(root);
    if (['dependencies', 'devDependencies', 'peerDependencies'].some(field => Object.keys(dependencies(root[field])).length)) throw new Error('node_dependencies_lock_required');
    return undefined;
  }
  const packages = validateNodeDependencyLock(packageJson, packageLock);
  if (!packages.length) return undefined;
  if (packages.length > Math.min(32, options.remainingPackages ?? 32)) throw new Error('node_dependencies_package_limit');
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(120_000)]);
  const directory = join(options.cache, 'packages'); await mkdir(directory, { recursive: true, mode: 0o700 });
  await pruneDependencyCache(options.cache, undefined, undefined, ['packages'], 'node_dependencies');
  const downloaded: NodeDependencies['packages'] = []; let total = 0;
  for (const item of packages) {
    signal.throwIfAborted();
    const key = hash(item.integrity), path = join(directory, key);
    let data = await readDependencyCache(path, MAX_PACKAGE);
    if (!data || sri(data) !== item.integrity) {
      const remaining = Math.min(MAX_TOTAL, options.remainingBytes ?? MAX_TOTAL) - total;
      if (remaining < 1) throw new Error('node_dependencies_total_limit');
      data = await downloadDependency(item.resolved, Math.min(MAX_PACKAGE, remaining), signal, 'node_dependencies');
      if (sri(data) !== item.integrity) throw new Error(`node_dependencies_digest_mismatch: ${item.name}`);
      await writeDependencyCache(path, data, signal);
    }
    if ((total += data.length) > Math.min(MAX_TOTAL, options.remainingBytes ?? MAX_TOTAL)) throw new Error('node_dependencies_total_limit');
    downloaded.push({ ...item, contentBase64: data.toString('base64') });
  }
  signal.throwIfAborted(); await pruneDependencyCache(options.cache, undefined, undefined, ['packages'], 'node_dependencies');
  const sourceSha256 = options.sourceSha256 ?? hash(JSON.stringify(options.files.map(file => [file.path, hash(Buffer.from(file.contentBase64, 'base64'))]).sort()));
  if (!/^[a-f0-9]{64}$/u.test(sourceSha256)) throw new Error('execution_source_identity');
  const packageSha256 = hash(packageJson), lockSha256 = hash(packageLock);
  return { version: 1, preparationId: hash(JSON.stringify({ sourceSha256, packageSha256, lockSha256, packages })), sourceSha256, packageSha256, lockSha256, packageJson, packageLock, packages: downloaded };
}

export function validateNodeDependencies(value: NodeDependencies): NodeDependencies {
  if (value?.version !== 1 || ![value.preparationId, value.sourceSha256, value.packageSha256, value.lockSha256].every(item => typeof item === 'string' && /^[a-f0-9]{64}$/u.test(item)) ||
    typeof value.packageJson !== 'string' || typeof value.packageLock !== 'string' || hash(value.packageJson) !== value.packageSha256 || hash(value.packageLock) !== value.lockSha256 || !Array.isArray(value.packages)) throw new Error('node_dependencies_payload');
  const locked = validateNodeDependencyLock(value.packageJson, value.packageLock);
  if (locked.length !== value.packages.length || !locked.length) throw new Error('node_dependencies_payload');
  let total = 0;
  for (const [index, item] of value.packages.entries()) {
    const expected = locked[index]!;
    if (Object.entries(expected).some(([key, content]) => item[key as keyof LockedPackage] !== content) || typeof item.contentBase64 !== 'string' || item.contentBase64.length > Math.ceil(MAX_PACKAGE / 3) * 4) throw new Error('node_dependencies_payload');
    const data = Buffer.from(item.contentBase64, 'base64');
    if (data.toString('base64') !== item.contentBase64 || data.length > MAX_PACKAGE || (total += data.length) > MAX_TOTAL || sri(data) !== item.integrity) throw new Error('node_dependencies_payload');
  }
  return value;
}

export function explainNodeDependencyError(error: unknown, cancelled: boolean) {
  const cause = error instanceof Error ? error : new Error('node_dependencies_preparation_failed');
  const code = cancelled ? 'node_dependencies_cancelled' : /^node_dependencies_[a-z_]+/u.exec(cause.message)?.[0] ?? 'node_dependencies_preparation_failed';
  const detail = cancelled ? 'Node 依赖准备已取消。' : code.includes('native') ? 'Node 依赖准备失败：首版仅支持无需安装脚本或原生编译的纯 JavaScript 包。' :
    code.includes('lock') || code.includes('manifest') || code.includes('spec') ? 'Node 依赖准备失败：需要与 package.json 一致的完整 package-lock.json v3；当前不支持 workspace、link 或可选依赖。' :
    code.includes('install') ? 'Node 依赖离线安装失败，请检查锁文件中的完整依赖、版本与当前 Node 兼容性。' :
    code.includes('limit') ? 'Node 依赖准备超过数量、大小或缓存额度。' : code.includes('digest') ? 'Node 依赖包内容与锁文件完整性摘要不符，请检查锁文件后重试。' : 'Node 依赖准备失败，无法取得可校验的官方包，请检查网络与锁文件。';
  return Object.assign(new Error(`${detail} [${code}]`, { cause }), { code, dependencyPreparation: true as const,
    ...('receipt' in cause ? { receipt: cause.receipt } : {}), ...('diagnostic' in cause ? { diagnostic: cause.diagnostic } : {}) });
}
