import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { openCodingExecution } from './execution-task.js';
import { prepareWorkspaceSnapshot } from './workspace-snapshot.js';
const nativeRoot = process.env.DEEPFIELD_EXECUTION_INTERACTIVE_ROOT;

it.runIf(Boolean(nativeRoot))('prepares a fixed official Python wheel in a real offline VM, invalidates manifest edits, and exports only source results', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coding-python-vm-'));
  const source = join(root, 'source'), storage = join(root, 'private');
  await mkdir(source); await mkdir(storage);
  const requirements = 'idna==3.10\npyfiglet==1.0.2\n';
  await writeFile(join(source, 'requirements.txt'), requirements);
  await writeFile(join(source, 'pip.py'), 'raise RuntimeError("source pip must not run during dependency installation")\n');
  const original = 'import idna\nfrom pathlib import Path\nassert idna.__version__ == "3.10"\nPath("result.txt").write_text(idna.encode("例子.测试").decode())\nprint(idna.__version__)\n';
  await writeFile(join(source, 'main.py'), original);
  let session: Awaited<ReturnType<typeof openCodingExecution>> | undefined;
  const runtime = { storage, executable: process.env.DEEPFIELD_EXECUTION_INTERACTIVE_HELPER ?? join(nativeRoot!, 'native-build/debug/DeepfieldExecutionProbe'), runtimeRoot: process.env.DEEPFIELD_EXECUTION_RUNTIME_ROOT ?? join(nativeRoot!, 'prepared-runtime'), kernel: join(nativeRoot!, 'vmlinux'), supervisor: resolve('apps/desktop/native/execution/guest-supervisor.py') };
  try {
    const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    session = await openCodingExecution({ snapshot, signal: new AbortController().signal, runtime });
    const result = await session.exec('run-with-wheel', 'pyfiglet --help >/dev/null && python3 main.py', 10);
    expect(result).toMatchObject({ exitCode: 0, output: '3.10\n' });
    const manifest = await session.read('requirements.txt');
    await session.write('change-lock', 'requirements.txt', 'idna==3.9\n', manifest.version);
    await expect(session.exec('stale-environment', 'echo must-not-run > stale.txt', 10)).rejects.toThrow('python_dependencies_manifest_changed');
    await session.close();
    expect(session.terminal).toMatchObject({ status: 'completed', stop: 'stopped' });
    const artifact = session.terminal!.artifact!;
    expect(artifact.files.map(file => file.path).sort()).toEqual(['main.py', 'pip.py', 'requirements.txt', 'result.txt']);
    const output = artifact.files.find(file => file.path === 'result.txt')!;
    expect(await readFile(join(artifact.storagePath, output.object), 'utf8')).toBe('xn--fsqu00a.xn--0zwm56d');
    expect(await readFile(join(source, 'main.py'), 'utf8')).toBe(original);
    expect(await readFile(join(source, 'requirements.txt'), 'utf8')).toBe(requirements);
    expect(JSON.parse(await readFile(join(snapshot.storagePath, 'dependency-preparation.json'), 'utf8')).status).toBe('installed');
    // Reuse verified cached downloads in another VM and abort during the
    // identity-bound installation phase, rather than guessing a startup delay.
    const cancelledSnapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    const previous = new Set(await readdir(storage));
    const controller = new AbortController();
    const preparing = openCodingExecution({ snapshot: cancelledSnapshot, signal: controller.signal, runtime });
    const cancelled = expect(preparing).rejects.toMatchObject({ receipt: { stop: 'stopped' } });
    let installing = false;
    const deadline = Date.now() + 30_000;
    while (!installing && Date.now() < deadline) {
      for (const entry of await readdir(storage)) {
        if (!entry.startsWith('execution-') || previous.has(entry)) continue;
        try { installing = JSON.parse(await readFile(join(storage, entry, 'receipt.json'), 'utf8')).status === 'preparing_dependencies'; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        if (installing) break;
      }
      if (!installing) await new Promise(resolve => setTimeout(resolve, 25));
    }
    controller.abort(); await cancelled;
    expect(installing).toBe(true);
    expect(JSON.parse(await readFile(join(cancelledSnapshot.storagePath, 'dependency-preparation-error.json'), 'utf8')).status).toBe('cancelled');
    expect(await readdir(cancelledSnapshot.storagePath)).not.toContain('execution-result.json');
    // An incomplete transitive closure must fail before any session/candidate.
    await writeFile(join(source, 'requirements.txt'), 'requests==2.32.3\n');
    const incomplete = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    await expect(openCodingExecution({ snapshot: incomplete, signal: new AbortController().signal, runtime })).rejects.toThrow('python_dependencies_install_failed');
    expect(JSON.parse(await readFile(join(incomplete.storagePath, 'dependency-preparation-error.json'), 'utf8'))).toMatchObject({ status: 'failed', diagnostic: expect.stringMatching(/No matching distribution|Could not find a version/u) });
    expect((await readdir(incomplete.storagePath)).some(path => path === 'execution-result.json')).toBe(false);
  } finally {
    await session?.cancel();
    async function unlock(path: string) { await chmod(path, 0o700); for (const item of await readdir(path, { withFileTypes: true })) if (item.isDirectory()) await unlock(join(path, item.name)); }
    await unlock(root); await rm(root, { recursive: true, force: true });
  }
}, 180_000);
