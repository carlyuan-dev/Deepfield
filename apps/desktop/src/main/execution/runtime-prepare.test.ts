import { execFile, spawn } from 'node:child_process';
import { chmod, cp, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';

// Optional real native, offline protocol verification. These commands only
// import/validate images; they never execute the helper's Run/VM command.
const helper = process.env.DEEPFIELD_EXECUTION_PREPARE_HELPER;
const bundle = process.env.DEEPFIELD_EXECUTION_COMPONENT_BUNDLE;
const kernel = process.env.DEEPFIELD_EXECUTION_PREPARE_KERNEL;
const run = promisify(execFile);
const native = test.skipIf(!helper || !bundle);
let root: string, prepared: string;
beforeAll(async () => {
  if (!helper || !bundle) return;
  root = await mkdtemp(join(tmpdir(), 'native-runtime-prepare-'));
  prepared = join(root, 'prepared');
  await run(helper, ['prepare', '--component-bundle', bundle, '--runtime-root', prepared], { timeout: 120_000, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } });
}, 120_000);

test.skipIf(!helper || !bundle || !kernel)('unknown slot remains blocked in the same boot and a previous-boot owner can be reclaimed', async () => {
  const request = join(root, 'slot-request.json');
  const owner = join(root, 'execution-slots/slot-0/owner.json');
  await writeFile(request, JSON.stringify({ version: 1, runId: 'slot-recovery', generation: randomUUID(), files: [], commands: [] }) + '\n');
  const args = ['--runtime-root', prepared, '--kernel', kernel!, '--supervisor', join(process.cwd(), 'apps/desktop/native/execution/guest-supervisor.py'), '--request', request];
  await run(helper!, args, { timeout: 60_000 });
  const stopped = JSON.parse(await readFile(owner, 'utf8'));
  expect(stopped.state).toBe('stopped');
  expect(stopped.bootId).toMatch(/^[a-f0-9-]{36}$/i);
  try {
    await writeFile(owner, JSON.stringify({ ...stopped, state: 'running' }));
    await expect(run(helper!, args, { timeout: 10_000 })).rejects.toMatchObject({ stderr: expect.stringContaining('execution_runtime_blocked') });
    // Simulated record from an earlier boot, not an assertion that the OS rebooted.
    await writeFile(owner, JSON.stringify({ ...stopped, state: 'running', bootId: randomUUID() }));
    await run(helper!, args, { timeout: 60_000 });
    expect(JSON.parse(await readFile(owner, 'utf8'))).toMatchObject({ state: 'stopped', bootId: stopped.bootId });
  } finally { await writeFile(owner, JSON.stringify(stopped)); }
}, 120_000);
afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });
async function validate(target: string) {
  return run(helper!, ['prepare', '--component-bundle', bundle!, '--runtime-root', target, '--validate-only'], { timeout: 120_000, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } });
}
async function snapshot(path: string): Promise<unknown[]> {
  const entries: unknown[] = [];
  for (const name of (await readdir(path)).sort()) {
    const info = await lstat(join(path, name));
    entries.push([name, info.size, info.mode, info.mtimeMs, info.isDirectory() ? await snapshot(join(path, name)) : null]);
  }
  return entries;
}

native('installed validation checks fixed images without reading or modifying mutable VM files', async () => {
  await mkdir(join(prepared, 'containers'));
  await writeFile(join(prepared, 'initfs.ext4'), 'task-owned mutable filesystem');
  // Inaccessible task contents make accidental whole-tree traversal observable.
  await chmod(join(prepared, 'containers'), 0o000);
  try {
    const before = await snapshot(join(prepared, 'content'));
    expect((await validate(prepared)).stdout.trim()).toBe('{"ready":true}');
    expect(await snapshot(join(prepared, 'content'))).toEqual(before);
    expect(await readFile(join(prepared, 'initfs.ext4'), 'utf8')).toBe('task-owned mutable filesystem');
  } finally { await chmod(join(prepared, 'containers'), 0o700); }
}, 120_000);

native('installed validation rejects same-size corruption of a pinned image layer', async () => {
  const damaged = join(root, 'damaged');
  await cp(prepared, damaged, { recursive: true });
  const blobs = join(damaged, 'content', 'blobs', 'sha256');
  const manifest = JSON.parse(await readFile(join(blobs, 'c8feed4347872ed2ce160057990e6d6448a6c64f0f46b6a4f755e0eafa39174a'), 'utf8'));
  const layer = join(blobs, manifest.layers[0].digest.slice(7));
  const file = await open(layer, 'r+');
  try { await file.write(Buffer.from('!'), 0, 1, 0); } finally { await file.close(); }
  await expect(validate(damaged)).rejects.toMatchObject({ stderr: expect.stringContaining('component checksum mismatch') });
}, 120_000);

native('installed validation rejects an incomplete runtime without creating missing store files', async () => {
  const incomplete = join(root, 'incomplete');
  await mkdir(incomplete);
  await writeFile(join(incomplete, 'state.json'), '{}');
  const before = await snapshot(incomplete);
  await expect(validate(incomplete)).rejects.toMatchObject({ stderr: expect.stringContaining('runtime image reference missing') });
  expect(await snapshot(incomplete)).toEqual(before);
});

native('repair preserves a working generation on failure and recovers an interrupted replacement', async () => {
  const invalidBundle = join(root, 'invalid-bundle');
  await mkdir(invalidBundle);
  await writeFile(join(prepared, 'old-generation'), 'previous working environment');
  const before = await snapshot(join(prepared, 'content'));
  await expect(run(helper!, ['prepare', '--repair', '--component-bundle', invalidBundle, '--runtime-root', prepared])).rejects.toBeDefined();
  expect(await snapshot(join(prepared, 'content'))).toEqual(before);
  expect((await validate(prepared)).stdout.trim()).toBe('{"ready":true}');
  const abandoned = join(root, 'preparing-' + randomUUID());
  await mkdir(abandoned);
  await writeFile(join(abandoned, 'partial'), 'interrupted import');
  await run(helper!, ['prepare', '--repair', '--component-bundle', bundle!, '--runtime-root', prepared]);
  await expect(lstat(join(prepared, 'old-generation'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(lstat(abandoned)).rejects.toMatchObject({ code: 'ENOENT' });
  await writeFile(join(prepared, 'restore-marker'), 'verified generation before interrupted rename');
  await rename(prepared, join(root, 'previous-prepared'));
  await run(helper!, ['prepare', '--component-bundle', bundle!, '--runtime-root', prepared]);
  expect(await readFile(join(prepared, 'restore-marker'), 'utf8')).toBe('verified generation before interrupted rename');
  await expect(lstat(join(root, 'previous-prepared'))).rejects.toMatchObject({ code: 'ENOENT' });
}, 120_000);

test.skipIf(!helper || !bundle || !kernel)('a live Run helper excludes repair and a second task across app processes until it exits', async () => {
  const supervisor = join(root, 'supervisor.py');
  await writeFile(supervisor, '# This script is never executed: no initial request is sent.');
  const child = spawn(helper!, ['--interactive', '--runtime-root', prepared, '--kernel', kernel!, '--supervisor', supervisor], {
    stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  let diagnostic = '';
  child.stdout.resume(); child.stderr.on('data', chunk => { diagnostic += chunk.toString(); });
  try {
    await vi.waitFor(() => { expect(diagnostic).toContain('"kind":"hostRuntimeReady"'); }, { timeout: 10_000, interval: 50 });
    const before = await snapshot(join(prepared, 'content'));
    await expect(run(helper!, ['prepare', '--repair', '--component-bundle', bundle!, '--runtime-root', prepared])).rejects.toMatchObject({ stderr: expect.stringContaining('execution_runtime_busy') });
    await expect(run(helper!, ['--interactive', '--runtime-root', prepared, '--kernel', kernel!, '--supervisor', supervisor])).rejects.toMatchObject({ stderr: expect.stringContaining('execution_runtime_busy') });
    expect(await snapshot(join(prepared, 'content'))).toEqual(before);
  } finally {
    // EOF fails before ContainerManager creation, so this test never starts VM.
    child.stdin.end();
    await closed;
  }
  expect((await validate(prepared)).stdout.trim()).toBe('{"ready":true}');
}, 120_000);
