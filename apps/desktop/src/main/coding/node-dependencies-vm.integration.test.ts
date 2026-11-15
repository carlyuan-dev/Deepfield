import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { openCodingExecution } from './execution-task.js';
import { prepareWorkspaceSnapshot } from './workspace-snapshot.js';
const nativeRoot = process.env.DEEPFIELD_EXECUTION_INTERACTIVE_ROOT;
const manifest = { name: 'node-fixture', version: '1.0.0', dependencies: { 'is-number': '7.0.0', semver: '7.7.2' } };
const lock = { name: 'node-fixture', version: '1.0.0', lockfileVersion: 3, packages: {
  '': manifest,
  'node_modules/is-number': { version: '7.0.0', resolved: 'https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz', integrity: 'sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==' },
  'node_modules/semver': { version: '7.7.2', resolved: 'https://registry.npmjs.org/semver/-/semver-7.7.2.tgz', integrity: 'sha512-RF0Fw+rO5AMf9MAyaRXI4AV0Ulj5lMHqVxxdSgiVbixSCXoEmmX/jk0CuJw4+3SqroYO9VoUh+HcuJivvtJemA==', bin: { semver: 'bin/semver.js' } },
} };

it.runIf(Boolean(nativeRoot))('installs official fixed JS dependencies in a real offline VM for CJS, ESM and CLI without exporting modules or changing source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coding-node-vm-'));
  const source = join(root, 'source'), storage = join(root, 'private'); await mkdir(source); await mkdir(storage);
  await writeFile(join(source, 'package.json'), JSON.stringify(manifest));
  await writeFile(join(source, 'package-lock.json'), JSON.stringify(lock));
  await writeFile(join(source, 'main.cjs'), 'const n=require("is-number");if(!n("3.5")||n("wrong"))throw Error("incorrect CJS result");console.log("cjs verified");\n');
  await writeFile(join(source, 'main.mjs'), 'import n from "is-number";import{writeFileSync}from"node:fs";if(!n("43")||n("wrong"))throw Error("incorrect ESM result");writeFileSync("result.txt","CJS and ESM verified 43");console.log("esm verified");\n');
  await writeFile(join(source, '.npmrc'), 'registry=https://must-not-use.invalid\n');
  let session: Awaited<ReturnType<typeof openCodingExecution>> | undefined;
  const runtime = { storage, executable: process.env.DEEPFIELD_EXECUTION_INTERACTIVE_HELPER ?? join(nativeRoot!, 'native-build/debug/DeepfieldExecutionProbe'), runtimeRoot: process.env.DEEPFIELD_EXECUTION_RUNTIME_ROOT ?? join(nativeRoot!, 'prepared-runtime'), kernel: join(nativeRoot!, 'vmlinux'), supervisor: resolve('apps/desktop/native/execution/guest-supervisor.py') };
  try {
    const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    session = await openCodingExecution({ snapshot, signal: new AbortController().signal, runtime });
    expect(await session.exec('verify-node', 'node main.cjs && node main.mjs && semver 7.7.2', 10)).toMatchObject({ exitCode: 0, output: 'cjs verified\nesm verified\n7.7.2\n' });
    const current = await session.read('package.json'); await session.write('change-manifest', 'package.json', JSON.stringify({ ...manifest, description: 'edited' }), current.version);
    await expect(session.exec('reject-stale', 'echo should-not-run > stale.txt', 10)).rejects.toThrow('node_dependencies_manifest_changed');
    await session.close(); expect(session.terminal).toMatchObject({ status: 'completed', stop: 'stopped' });
    const artifact = session.terminal!.artifact!;
    expect(artifact.files.map(file => file.path).sort()).toEqual(['main.cjs', 'main.mjs', 'package-lock.json', 'package.json', 'result.txt']);
    const result = artifact.files.find(file => file.path === 'result.txt')!;
    expect(await readFile(join(artifact.storagePath, result.object), 'utf8')).toBe('CJS and ESM verified 43');
    expect(await readFile(join(source, 'package.json'), 'utf8')).toBe(JSON.stringify(manifest));
    expect(await readFile(join(source, 'package-lock.json'), 'utf8')).toBe(JSON.stringify(lock));
    expect(await readFile(join(source, '.npmrc'), 'utf8')).toContain('must-not-use.invalid');
    // Verified host cache supports the next fresh VM; cancellation during npm
    // preparation must leave no ready session or candidate.
    const cancelledSnapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    const previous = new Set(await readdir(storage)); const controller = new AbortController();
    const preparing = openCodingExecution({ snapshot: cancelledSnapshot, signal: controller.signal, runtime });
    const cancelled = expect(preparing).rejects.toMatchObject({ receipt: { stop: 'stopped' } });
    let installing = false; const deadline = Date.now() + 30_000;
    while (!installing && Date.now() < deadline) {
      for (const entry of await readdir(storage)) {
        if (!entry.startsWith('execution-') || previous.has(entry)) continue;
        try { const value = JSON.parse(await readFile(join(storage, entry, 'receipt.json'), 'utf8')); installing = value.status === 'preparing_dependencies' && value.dependencyLanguage === 'node'; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        if (installing) break;
      }
      if (!installing) await new Promise(resolve => setTimeout(resolve, 25));
    }
    controller.abort(); await cancelled; expect(installing).toBe(true);
    expect(JSON.parse(await readFile(join(cancelledSnapshot.storagePath, 'dependency-preparation-error.json'), 'utf8')).status).toBe('cancelled');
    expect(await readdir(cancelledSnapshot.storagePath)).not.toContain('execution-result.json');
    // An intentionally incomplete lock omits the tarball's declared has-flag
    // dependency. Installed-tree verification must catch that real missing edge.
    const incompleteManifest = { name: 'node-fixture', version: '1.0.0', dependencies: { 'supports-color': '7.2.0' } };
    const incompleteLock = { name: 'node-fixture', version: '1.0.0', lockfileVersion: 3, packages: {
      '': incompleteManifest,
      'node_modules/supports-color': { version: '7.2.0', resolved: 'https://registry.npmjs.org/supports-color/-/supports-color-7.2.0.tgz', integrity: 'sha512-qpCAvRl9stuOHveKsn7HncJRvv501qIacKzQlO/+Lwxc9+0q2wLyv4Dfvt80/DPn2pqOBsJdDiogXGR9+OvwRw==' },
    } };
    await writeFile(join(source, 'package.json'), JSON.stringify(incompleteManifest));
    await writeFile(join(source, 'package-lock.json'), JSON.stringify(incompleteLock));
    const incompleteSnapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    await expect(openCodingExecution({ snapshot: incompleteSnapshot, signal: new AbortController().signal, runtime }).then(async value => { await value.cancel(); return value; })).rejects.toThrow('node_dependencies_install_failed');
    expect(JSON.parse(await readFile(join(incompleteSnapshot.storagePath, 'dependency-preparation-error.json'), 'utf8')).diagnostic).toMatch(/has-flag|missing|differs from the complete locked/u);
    expect(await readdir(incompleteSnapshot.storagePath)).not.toContain('execution-result.json');
  } finally {
    await session?.cancel();
    async function unlock(path: string) { await chmod(path, 0o700); for (const item of await readdir(path, { withFileTypes: true })) if (item.isDirectory()) await unlock(join(path, item.name)); }
    await unlock(root); await rm(root, { recursive: true, force: true });
  }
}, 180_000);
