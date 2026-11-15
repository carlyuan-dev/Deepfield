import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { executionImport } from './execution-task.js';
import { prepareWorkspaceSnapshot } from './workspace-snapshot.js';

it('imports the verified baseline bytes and refuses tampered or oversized copies before VM dispatch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coding-execution-import-'));
  try {
    const source = join(root, 'source'), storage = join(root, 'private');
    await mkdir(source); await mkdir(storage);
    const bytes = Buffer.from([0, 7, 128, 255]); await writeFile(join(source, 'fixture.bin'), bytes);
    const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    const signal = new AbortController().signal;
    expect(await executionImport(snapshot, signal)).toEqual({ files: [{ path: 'fixture.bin', contentBase64: bytes.toString('base64') }] });
    await writeFile(join(snapshot.copyPath, 'fixture.bin'), Buffer.from([0, 8, 128, 255]));
    await expect(executionImport(snapshot, signal)).rejects.toThrow('workspace_snapshot_changed');
    await expect(executionImport({ ...snapshot, files: Array(1001).fill(snapshot.files[0]) }, signal)).rejects.toThrow('execution_import_limit');
    await expect(executionImport({ ...snapshot, files: Array.from({ length: 9 }, (_, index) => ({ ...snapshot.files[0]!, path: `file-${index}`, bytes: 1024 * 1024 })) }, signal)).rejects.toThrow('execution_import_limit');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('cancels dependency downloads before helper launch and never creates a ready preparation or candidate', async () => {
  const { vi } = await import('vitest');
  const { readFile, readdir } = await import('node:fs/promises');
  const { openCodingExecution } = await import('./execution-task.js');
  const root = await mkdtemp(join(tmpdir(), 'coding-dependency-cancel-'));
  const controller = new AbortController();
  let started!: () => void;
  const downloading = new Promise<void>(resolve => { started = resolve; });
  const fetcher = vi.fn((_url: string, options: { signal: AbortSignal }) => new Promise<Response>((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }); started();
  }));
  vi.stubGlobal('fetch', fetcher);
  try {
    const source = join(root, 'source'), storage = join(root, 'private');
    await mkdir(source); await mkdir(storage); await writeFile(join(source, 'requirements.txt'), 'idna==3.10\n');
    const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    const preparing = openCodingExecution({ snapshot, signal: controller.signal, runtime: {
      executable: '/must-not-launch', runtimeRoot: '/unused', kernel: '/unused', supervisor: '/unused', storage,
    } });
    const rejected = expect(preparing).rejects.toMatchObject({ receipt: { stop: 'stopped', started: false } });
    await downloading; controller.abort(); await rejected;
    expect(JSON.parse(await readFile(join(snapshot.storagePath, 'dependency-preparation-error.json'), 'utf8')).status).toBe('cancelled');
    expect(await readdir(snapshot.storagePath)).not.toContain('dependency-preparation.json');
    expect(await readdir(snapshot.storagePath)).not.toContain('execution-result.json');
    expect(await readFile(join(source, 'requirements.txt'), 'utf8')).toBe('idna==3.10\n');
  } finally { vi.unstubAllGlobals(); await rm(root, { recursive: true, force: true }); }
});
