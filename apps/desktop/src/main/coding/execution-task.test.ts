import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { executionImport, type CodingExecutionFactory } from './execution-task.js';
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

it('executes each baseline on its imported source, discards it without export, and binds its environment', async () => {
  const { createHash } = await import('node:crypto');
  const { openCodingExecution } = await import('./execution-task.js');
  const { workspaceDigest } = await import('../execution/workspace-checkpoint.js');
  const root = await mkdtemp(join(tmpdir(), 'coding-baseline-isolation-'));
  const events: string[] = []; let index = 0, slots = 0, unknownAux = false;
  let startupFailure: Error | undefined;
  try {
    const source = join(root, 'source'); await mkdir(source); await mkdir(join(root, 'private')); await writeFile(join(source, 'answer.txt'), 'imported dirty bytes');
    const snapshot = await prepareWorkspaceSnapshot({ source, storage: join(root, 'private'), forbiddenRoots: [] });
    const factory: CodingExecutionFactory = {
      supportsWorkspaceStreaming: true, prepare: async request => request,
      childRuntime: async () => { slots++; return { runtime: { executable: '', kernel: '', supervisor: '', runtimeRoot: '' }, release: stop => { if (stop === 'stopped') slots--; } }; },
      start: async options => {
        if (startupFailure) throw startupFailure;
        await options.contentStore!.initialize();
        const id = ++index, files = new Map<string, string>();
        for (const [i, row] of options.request.workspaceSource!.manifest.entries.entries()) if (row.kind === 'file') {
          const parts: Buffer[] = []; for await (const bytes of options.request.workspaceSource!.read(i)) parts.push(Buffer.from(bytes)); files.set(row.path, Buffer.concat(parts).toString());
        }
        const version = () => createHash('sha256').update(files.get('answer.txt')!).digest('hex');
        const terminal = (status: 'completed' | 'cancelled') => ({ runId: `run-${id}`, generation: `generation-${id}`, status, stop: unknownAux && id > 1 ? 'unknown' as const : 'stopped' as const, storagePath: options.storage });
        return { runId: `run-${id}`, generation: `generation-${id}`, environmentId: 'a'.repeat(64),
          ...(id > 1 ? { workspacePaths: { workingDirectory: '/fixture', sameCopyPaths: ['/fixture', '/alias'] } } : {}),
          read: async () => ({ text: files.get('answer.txt')!, version: version() }),
          write: async (_path, text) => { files.set('answer.txt', text); return { version: version() }; }, list: async () => [], search: async () => ({ matches: [], truncated: false }),
          exec: async () => { const output = files.get('answer.txt')!; files.set('answer.txt', 'temporary check mutation'); events.push(`exec:${id}`); return { version: 1, exitCode: 0, output, timedOut: false, truncated: false, outputBytes: Buffer.byteLength(output), retainedBytes: Buffer.byteLength(output) }; },
          checkpoint: async () => { const text = files.get('answer.txt')!, entries = [{ path: 'answer.txt', kind: 'file' as const, mode: 0o644, bytes: Buffer.byteLength(text), sha256: version(), contentBase64: Buffer.from(text).toString('base64') }]; return { revision: 0, entries, digest: workspaceDigest(entries) }; },
          integrate: async () => { throw Error('baseline must not integrate'); },
          close: async () => { events.push(`export:${id}`); return terminal('completed'); },
          cancel: async () => { events.push(`discard:${id}`); return terminal('cancelled'); },
        };
      },
    };
    const execution = await openCodingExecution({ snapshot, signal: new AbortController().signal, factory, runtime: { executable: '', kernel: '', supervisor: '', runtimeRoot: '', storage: root } });
    const working = await execution.exec('working-check', 'check', 1);
    expect(working).not.toHaveProperty('workspacePaths'); // Unknown factories must not inherit Native or Docker facts.
    const read = await execution.read('answer.txt'); await execution.write('modify', 'answer.txt', 'working change', read.version);
    const first = await execution.execBaseline('check-1', 'check', 1);
    expect(first).toMatchObject({ workspace: 'baseline', output: 'imported dirty bytes', stop: 'stopped',
      workspacePaths: { workingDirectory: '/fixture', sameCopyPaths: ['/fixture', '/alias'] } });
    expect(await execution.execBaseline('check-1', 'check', 1)).toEqual(first);
    expect(await execution.execBaseline('check-2', 'check', 1)).toMatchObject({ output: 'imported dirty bytes', environmentId: first.environmentId });
    expect(await execution.read('answer.txt')).toMatchObject({ text: 'working change' });
    expect(events).toEqual(['exec:1', 'exec:2', 'discard:2', 'exec:3', 'discard:3']); expect(slots).toBe(0);
    startupFailure = Object.assign(Error('startup failed after launch'), { receipt: { runId: 'aux-started', generation: 'aux-generation', stop: 'stopped' } });
    await expect(execution.execBaseline('failed-start', 'check', 1)).rejects.toThrow('execution_baseline_failed');
    expect(startupFailure).toMatchObject({ receipt: { runId: 'aux-started', generation: 'aux-generation', stop: 'stopped' } });
    const { createExecutionReceiptStore } = await import('../execution/receipt-store.js');
    const saved = await createExecutionReceiptStore(join(snapshot.storagePath, 'operations')).get({ taskId: `baseline:${execution.taskId}`, generation: execution.generation }, 'failed-start');
    expect(saved).toMatchObject({ state: 'rejected', executionId: 'aux-started', executionGeneration: 'aux-generation' });
    startupFailure = undefined;
    unknownAux = true;
    await expect(execution.execBaseline('unknown-check', 'check', 1)).rejects.toThrow('execution_stop_unconfirmed');
    await expect(execution.close()).rejects.toThrow('execution_stop_unconfirmed');
    expect(events.at(-1)).toBe('discard:1');
    expect(execution.terminal).toMatchObject({ status: 'failed', stop: 'unknown', error: 'execution_baseline_stop_unconfirmed' });
    const { readFile } = await import('node:fs/promises');
    expect(JSON.parse(await readFile(join(snapshot.storagePath, 'execution-result.json'), 'utf8'))).toMatchObject({ stop: 'unknown', rootStop: 'stopped' });
  } finally {
    const { chmod, readdir } = await import('node:fs/promises');
    const writable = async (path: string) => { await chmod(path, 0o700); for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await writable(join(path, entry.name)); };
    await writable(root); await rm(root, { recursive: true, force: true });
  }
});
