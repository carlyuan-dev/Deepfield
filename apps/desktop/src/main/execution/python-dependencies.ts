import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { downloadDependency, readDependencyCache as readCache, writeDependencyCache as saveCache, pruneDependencyCache } from './dependency-cache.js';
import { join } from 'node:path';

const MAX_PACKAGES = 32;
const MAX_WHEEL = 4 * 1024 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024;
const MAX_METADATA = 2 * 1024 * 1024;
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const normalize = (name: string) => name.toLowerCase().replace(/[-_.]+/gu, '-');
interface Pin { name: string; version: string }
interface Descriptor extends Pin { filename: string; sha256: string; bytes: number; url: string }
export interface PythonDependencies {
  version: 1; preparationId: string; requirementsSha256: string; sourceSha256: string;
  requirements: string;
  wheels: { filename: string; sha256: string; contentBase64: string }[];
}

function pins(text: string): Pin[] {
  if (Buffer.byteLength(text) > 16 * 1024) throw new Error('python_dependencies_requirements_limit');
  const result: Pin[] = []; const names = new Set<string>();
  for (const line of text.split(/\r?\n/u)) {
    const value = line.trim(); if (!value || value.startsWith('#')) continue;
    const match = /^([a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,98}[a-zA-Z0-9])?)==([0-9]+(?:\.[0-9]+)*(?:(?:a|b|rc)[0-9]+)?(?:\.post[0-9]+)?(?:\.dev[0-9]+)?)$/u.exec(value);
    if (!match || match[2]!.length > 100) throw new Error('python_dependencies_requirements_unsupported: use a complete name==version list');
    const name = normalize(match[1]!); const version = match[2]!;
    if (names.has(name) || result.length >= MAX_PACKAGES) throw new Error('python_dependencies_requirements_limit');
    names.add(name); result.push({ name, version });
  }
  return result.sort((left, right) => left.name.localeCompare(right.name));
}

function allowedURL(value: string, source: 'metadata' | 'wheel') {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('python_dependencies_url'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash ||
    (source === 'metadata' ? url.hostname !== 'pypi.org' || !/^\/pypi\/[a-z0-9-]+\/[0-9.a-z]+\/json$/u.test(url.pathname) :
      url.hostname !== 'files.pythonhosted.org' || !/^\/packages\/[a-zA-Z0-9/_.-]+\.whl$/u.test(url.pathname))) throw new Error('python_dependencies_url');
  return url.href;
}

async function boundedFetch(url: string, max: number, signal: AbortSignal, source: 'metadata' | 'wheel') {
  return downloadDependency(allowedURL(url, source), max, signal, 'python_dependencies', source === 'metadata' ? 'application/json' : 'application/octet-stream');
}
export const prunePythonDependencyCache = pruneDependencyCache;

export function explainPythonDependencyError(error: unknown, cancelled: boolean) {
  const cause = error instanceof Error ? error : new Error('python_dependencies_preparation_failed');
  const code = cancelled ? 'python_dependencies_cancelled' : /^python_dependencies_[a-z_]+/u.exec(cause.message)?.[0] ?? 'python_dependencies_preparation_failed';
  let detail = cancelled ? 'Python 依赖准备已取消。' : code.includes('requirements') ? 'Python 依赖准备失败：requirements.txt 仅支持完整固定的 name==version 清单，包含所有传递依赖。' :
    code.includes('wheel_unsupported') ? 'Python 依赖准备失败：首版仅支持 py3-none-any 的纯 Python wheel。' :
    code.includes('install') ? 'Python 依赖离线安装失败，请检查固定版本、Python 版本兼容性及传递依赖是否完整。' :
    code.includes('limit') ? 'Python 依赖准备超过数量、大小或缓存额度。' :
    code.includes('digest') ? 'Python 依赖下载内容与官方元数据摘要不符，请重试。' : 'Python 依赖准备失败，无法取得可校验的官方包，请检查网络或依赖版本。';
  const missing = typeof (cause as { diagnostic?: unknown }).diagnostic === 'string' ? /No matching distribution found for ([^\r\n]{1,200})/u.exec((cause as Error & { diagnostic: string }).diagnostic)?.[1] : undefined;
  if (!cancelled && missing) detail = `Python 依赖离线安装失败：缺少或不兼容的依赖 ${missing}。请在 requirements.txt 中补全固定版本清单。`;
  const explained = new Error(`${detail} [${code}]`, { cause });
  return Object.assign(explained, { code, dependencyPreparation: true as const,
    ...('receipt' in cause ? { receipt: cause.receipt } : {}),
    ...('diagnostic' in cause ? { diagnostic: cause.diagnostic } : {}),
  });
}

function descriptor(value: unknown, pin: Pin): Descriptor {
  const row = value as Partial<Descriptor>;
  if (!row || row.name !== pin.name || row.version !== pin.version || typeof row.filename !== 'string' ||
    !/^[a-zA-Z0-9_.]+-[0-9][a-zA-Z0-9_.]*-py3-none-any\.whl$/u.test(row.filename) ||
    normalize(row.filename.split('-')[0]!) !== pin.name || row.filename.split('-')[1] !== pin.version ||
    typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(row.sha256) || !Number.isSafeInteger(row.bytes) || row.bytes! < 1 || row.bytes! > MAX_WHEEL ||
    typeof row.url !== 'string') throw new Error('python_dependencies_wheel_unsupported');
  allowedURL(row.url, 'wheel');
  if (new URL(row.url).pathname.split('/').at(-1) !== row.filename) throw new Error('python_dependencies_url');
  return row as Descriptor;
}

/** Host downloads only. Package code and pip run exclusively in the task VM. */
export async function preparePythonDependencies(options: {
  files: { path: string; contentBase64: string }[]; sourceSha256?: string; cache: string; signal: AbortSignal;
}): Promise<PythonDependencies | undefined> {
  options.signal.throwIfAborted();
  const manifest = options.files.find(file => file.path === 'requirements.txt');
  if (!manifest) return undefined;
  const raw = Buffer.from(manifest.contentBase64, 'base64');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(raw); }
  catch { throw new Error('python_dependencies_requirements_unsupported'); }
  const required = pins(text);
  if (!required.length) return undefined;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(120_000)]);
  const requirementsSha256 = hash(raw);
  const sourceSha256 = options.sourceSha256 ?? hash(JSON.stringify(options.files.map(file => [file.path, hash(Buffer.from(file.contentBase64, 'base64'))]).sort()));
  if (!/^[a-f0-9]{64}$/u.test(sourceSha256)) throw new Error('execution_source_identity');
  const manifestKey = hash(JSON.stringify(required));
  const manifests = join(options.cache, 'manifests'), wheelsPath = join(options.cache, 'wheels');
  await mkdir(manifests, { recursive: true, mode: 0o700 }); await mkdir(wheelsPath, { recursive: true, mode: 0o700 });
  await prunePythonDependencyCache(options.cache);
  const cached = await readCache(join(manifests, manifestKey), 64 * 1024);
  let descriptors: Descriptor[] | undefined;
  if (cached) {
    try { const parsed = JSON.parse(cached.toString('utf8')); if (Array.isArray(parsed) && parsed.length === required.length) descriptors = required.map((pin, index) => descriptor(parsed[index], pin)); }
    catch { /* Invalid cache metadata is replaced with a fresh bounded official response. */ }
  }
  if (!descriptors) {
    descriptors = [];
    for (const pin of required) {
      signal.throwIfAborted();
      const data = await boundedFetch(`https://pypi.org/pypi/${pin.name}/${pin.version}/json`, MAX_METADATA, signal, 'metadata');
      const metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)) as { urls?: unknown[] };
      if (!Array.isArray(metadata.urls) || metadata.urls.length > 1000) throw new Error('python_dependencies_metadata');
      const wheel = metadata.urls.find(value => {
        const row = value as Record<string, unknown>;
        return row?.packagetype === 'bdist_wheel' && row.yanked === false && typeof row.filename === 'string' && row.filename.endsWith('-py3-none-any.whl');
      }) as { filename: string; digests: { sha256: string }; size: number; url: string } | undefined;
      if (!wheel) throw new Error(`python_dependencies_wheel_unsupported: ${pin.name}==${pin.version}`);
      descriptors.push(descriptor({ ...pin, filename: wheel.filename, sha256: wheel.digests?.sha256, bytes: wheel.size, url: wheel.url }, pin));
    }
  }
  if (descriptors.reduce((total, value) => total + value.bytes, 0) > MAX_TOTAL) throw new Error('python_dependencies_total_limit');
  const wheels: PythonDependencies['wheels'] = [];
  for (const item of descriptors) {
    signal.throwIfAborted();
    const path = join(wheelsPath, item.sha256);
    let data = await readCache(path, MAX_WHEEL);
    if (!data || data.length !== item.bytes || hash(data) !== item.sha256) {
      data = await boundedFetch(item.url, item.bytes, signal, 'wheel');
      if (data.length !== item.bytes || hash(data) !== item.sha256) throw new Error(`python_dependencies_digest_mismatch: ${item.name}`);
      await saveCache(path, data, signal);
    }
    wheels.push({ filename: item.filename, sha256: item.sha256, contentBase64: data.toString('base64') });
  }
  signal.throwIfAborted();
  await saveCache(join(manifests, manifestKey), JSON.stringify(descriptors), signal);
  await prunePythonDependencyCache(options.cache);
  return { version: 1, preparationId: hash(JSON.stringify({ requirementsSha256, sourceSha256, descriptors })), requirementsSha256, sourceSha256,
    requirements: descriptors.map(item => `${item.name}==${item.version} --hash=sha256:${item.sha256}\n`).join(''), wheels };
}

/** Validate transport independently of the downloader; never admit arbitrary paths. */
export function validatePythonDependencies(value: PythonDependencies): PythonDependencies {
  if (value?.version !== 1 || ![value.preparationId, value.requirementsSha256, value.sourceSha256].every(item => typeof item === 'string' && /^[a-f0-9]{64}$/u.test(item)) ||
    typeof value.requirements !== 'string' || Buffer.byteLength(value.requirements) > 16 * 1024 || !Array.isArray(value.wheels) || !value.wheels.length || value.wheels.length > MAX_PACKAGES) throw new Error('python_dependencies_payload');
  let total = 0; const names = new Set<string>();
  for (const wheel of value.wheels) {
    if (typeof wheel.filename !== 'string' || !/^[a-zA-Z0-9_.]+-[0-9][a-zA-Z0-9_.]*-py3-none-any\.whl$/u.test(wheel.filename) || names.has(wheel.filename) ||
      typeof wheel.contentBase64 !== 'string' || wheel.contentBase64.length > Math.ceil(MAX_WHEEL / 3) * 4 || typeof wheel.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(wheel.sha256)) throw new Error('python_dependencies_payload');
    const data = Buffer.from(wheel.contentBase64, 'base64');
    if (data.toString('base64') !== wheel.contentBase64 || data.length > MAX_WHEEL || (total += data.length) > MAX_TOTAL || hash(data) !== wheel.sha256) throw new Error('python_dependencies_payload');
    names.add(wheel.filename);
  }
  // Every line is generated by the host and names exactly one supplied wheel.
  const lines = value.requirements.split('\n').filter(Boolean);
  if (lines.length !== value.wheels.length || lines.some((line, index) => {
    const wheel = value.wheels[index]!; const [name, version] = wheel.filename.split('-');
    return line !== `${normalize(name!)}==${version} --hash=sha256:${wheel.sha256}`;
  })) throw new Error('python_dependencies_payload');
  return value;
}
