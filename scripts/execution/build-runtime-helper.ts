import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Developer build only. Release disables expensive dependency DEBUG path
 * invariants during image unpacking; ordinary users receive the signed binary. */
export async function buildExecutionRuntimeHelper(
  destination = resolve('out/execution/DeepfieldExecutionProbe'),
  scratchPath = join(tmpdir(), 'deepfield-execution-native-build'),
): Promise<string> {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('execution_build_platform');
  const source = fileURLToPath(new URL('../../apps/desktop/native/execution', import.meta.url));
  const entitlements = fileURLToPath(new URL('./virtualization.entitlements.plist', import.meta.url));
  const cache = process.env.CLANG_MODULE_CACHE_PATH ?? join(tmpdir(), 'deepfield-execution-module-cache');
  await mkdir(cache, { recursive: true, mode: 0o700 });
  await mkdir(dirname(destination), { recursive: true });
  const staged = join(dirname(destination), `.DeepfieldExecutionProbe-${randomUUID()}`);
  // Keep the developer's configured download route while excluding unrelated
  // runtime secrets and tool overrides from the native build environment.
  const proxy = Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : []));
  const env = { ...proxy, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: tmpdir(), CLANG_MODULE_CACHE_PATH: cache, SWIFTPM_MODULECACHE_OVERRIDE: cache };
  const args = ['swift', 'build', '--configuration', 'release', '--package-path', source, '--scratch-path', resolve(scratchPath), '--disable-sandbox', '--jobs', '6'];
  try {
    execFileSync('/usr/bin/xcrun', args, { env, stdio: 'inherit' });
    const output = execFileSync('/usr/bin/xcrun', [...args, '--show-bin-path'], { env, encoding: 'utf8' }).trim();
    await copyFile(join(output, 'DeepfieldExecutionProbe'), staged);
    await chmod(staged, 0o755);
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'com.deepfield.execution', '--entitlements', entitlements, '--timestamp=none', staged], { env, stdio: 'inherit' });
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', staged], { env, stdio: 'inherit' });
    const architecture = execFileSync('/usr/bin/lipo', ['-archs', staged], { env, encoding: 'utf8' }).trim();
    if (architecture !== 'arm64') throw new Error('execution_build_architecture');
    await rename(staged, destination);
    return destination;
  } finally { await rm(staged, { force: true }); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  console.log(await buildExecutionRuntimeHelper(process.argv[2] ? resolve(process.argv[2]) : undefined, process.argv[3]));
}
