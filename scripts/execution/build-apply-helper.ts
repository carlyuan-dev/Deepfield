import { execFileSync } from 'node:child_process';
import { chmod, mkdir, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Developer build only. End users receive this signed helper in app resources;
 * the product never invokes a compiler or loads project hooks to prepare Apply. */
export async function buildCodingApplyHelper(destination = resolve('out/execution/DeepfieldCodingApply')): Promise<string> {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('coding_apply_build_platform');
  const source = fileURLToPath(new URL('../../apps/desktop/native/coding-apply/Apply.swift', import.meta.url));
  const cache = join(tmpdir(), 'deepfield-coding-apply-module-cache');
  await mkdir(cache, { recursive: true, mode: 0o700 });
  await mkdir(dirname(destination), { recursive: true });
  const staged = join(dirname(destination), `.DeepfieldCodingApply-${randomUUID()}`);
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', CLANG_MODULE_CACHE_PATH: cache, SWIFT_MODULECACHE_PATH: cache };
  try {
    execFileSync('/usr/bin/xcrun', ['swiftc', '-O', '-target', 'arm64-apple-macosx26.0', '-module-cache-path', cache, source, '-o', staged], { env, stdio: 'inherit' });
    await chmod(staged, 0o755);
    // Apply uses no virtualization entitlement and includes no test barriers.
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'com.deepfield.coding-apply', '--timestamp=none', staged], { env, stdio: 'inherit' });
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', staged], { env, stdio: 'inherit' });
    const architecture = execFileSync('/usr/bin/lipo', ['-archs', staged], { env, encoding: 'utf8' }).trim();
    if (architecture !== 'arm64') throw new Error('coding_apply_build_architecture');
    await rename(staged, destination);
    return destination;
  } finally { await rm(staged, { force: true }); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  console.log(await buildCodingApplyHelper(process.argv[2] ? resolve(process.argv[2]) : undefined));
}
