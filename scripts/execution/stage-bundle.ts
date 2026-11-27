import { cp, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildCodingApplyHelper } from './build-apply-helper.ts';

// Developer packaging entry; ordinary users receive these components in the app.
// Build the signed release helper first with build-runtime-helper.ts. Debug
// dependency invariants can make image unpacking exceed the startup deadline.
const [helperArg, bundleArg, kernelArg] = process.argv.slice(2);
if (!helperArg || !bundleArg || !kernelArg) throw new Error('Usage: stage-bundle.ts <built helper> <component bundle> <kernel>');
const helper = resolve(helperArg), bundle = resolve(bundleArg), kernel = resolve(kernelArg);
if (!(await stat(helper)).isFile()) throw new Error('execution_helper_missing');
execFileSync('/usr/bin/codesign', ['--verify', '--strict', helper]);
const entitlements = execFileSync('/usr/bin/codesign', ['-d', '--entitlements', ':-', helper], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
if (!entitlements.includes('com.apple.security.virtualization')) throw new Error('execution_entitlement_missing');
const digest = createHash('sha256').update(await readFile(kernel)).digest('hex');
if (digest !== '67bac9f416af4cdc9b151e4ba4962d6515e0ad7acc53816761cf964aa6af6ea0') throw new Error('execution_kernel_mismatch');
for (const [name, expected] of [
  ['runtime', 'sha256:c8feed4347872ed2ce160057990e6d6448a6c64f0f46b6a4f755e0eafa39174a'],
  ['init', 'sha256:9a96afedb91d48be2b089c97664045acd8832fbe6ccac336876fa93ff58cd7fe'],
]) {
  const index = JSON.parse(await readFile(join(bundle, name!, 'index.json'), 'utf8'));
  if (index.manifests?.length !== 1 || index.manifests[0].digest !== expected) throw new Error('execution_image_mismatch');
}
const destination = resolve('out/execution');
await mkdir(destination, { recursive: true });
await buildCodingApplyHelper(join(destination, 'DeepfieldCodingApply'));
if (helper !== join(destination, 'DeepfieldExecutionProbe')) await cp(helper, join(destination, 'DeepfieldExecutionProbe'));
await cp(kernel, join(destination, 'vmlinux'));
await cp('apps/desktop/native/execution/guest-supervisor.py', join(destination, 'guest-supervisor.py'));
await rm(join(destination, 'components'), { recursive: true, force: true });
await cp(bundle, join(destination, 'components'), { recursive: true, dereference: false });
console.log('Execution components staged in out/execution; runtime activation verifies every referenced blob.');
