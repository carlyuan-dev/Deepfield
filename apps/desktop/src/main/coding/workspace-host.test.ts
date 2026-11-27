import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { CodingWorkspaceHost } from './workspace-host.js';
import type { openCodingExecution } from './execution-task.js';
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'coding-host-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'project'); await mkdir(source);
  await writeFile(join(source, 'data.txt'), 'first\nneedle\n');
  await writeFile(join(source, '.env'), 'SECRET');
  const storage = join(root, 'private');
  const host = new CodingWorkspaceHost(storage, [], id => ['a', 'b'].includes(id));
  await host.initialize(); cleanups.push(() => host.dispose());
  return { root, source, storage, host };
}
it('binds one operation ID to its workspace before dispatch and shares the command budget', async () => {
  const { host, source } = await setup(); let commands = 0, baselines = 0;
  await host.choose('a', async () => source);
  await host.begin('targets', 'a', async () => ({ exec: async () => { commands++; }, execBaseline: async () => { baselines++; },
    cancel: async () => {}, close: async () => {}, terminal: undefined,
  }) as unknown as Awaited<ReturnType<typeof openCodingExecution>>);
  await host.call('targets', { operation: 'exec', command: 'check', timeoutSeconds: 1 }, 'same');
  await expect(host.call('targets', { operation: 'exec', command: 'check', timeoutSeconds: 1, workspace: 'baseline' }, 'same')).rejects.toThrow('execution_operation_conflict');
  for (let index = 1; index < 40; index++) await host.call('targets', { operation: 'exec', command: 'check', timeoutSeconds: 1, workspace: 'baseline' }, `call-${index}`);
  await expect(host.call('targets', { operation: 'exec', command: 'check', timeoutSeconds: 1 }, 'overflow')).rejects.toThrow('execution_command_budget_exhausted');
  expect([commands, baselines]).toEqual([1, 39]); await host.end('targets');
});
it.each(['write-first', 'baseline-first'])('rejects a reused mutation ID across write and baseline: %s', async order => {
  const { host, source } = await setup(); const dispatched: string[] = [];
  await host.choose('a', async () => source);
  await host.begin('mutation-identity', 'a', async () => ({ write: async () => { dispatched.push('write'); }, execBaseline: async () => { dispatched.push('baseline'); },
    cancel: async () => {}, close: async () => {}, terminal: undefined,
  }) as unknown as Awaited<ReturnType<typeof openCodingExecution>>);
  const write = () => host.call('mutation-identity', { operation: 'write', path: 'data.txt', text: 'changed', expectedVersion: 'a'.repeat(64) }, 'reused');
  const baseline = () => host.call('mutation-identity', { operation: 'exec', command: 'check', timeoutSeconds: 1, workspace: 'baseline' }, 'reused');
  const [first, second] = order === 'write-first' ? [write, baseline] : [baseline, write];
  await first!(); await expect(second!()).rejects.toThrow('execution_operation_conflict');
  expect(dispatched).toEqual([order === 'write-first' ? 'write' : 'baseline']);
  await host.end('mutation-identity');
});
it('uses a fresh copy per request and keeps directory selection bound to its conversation', async () => {
  const { host, source, storage } = await setup();
  const view = await host.choose('a', async () => source);
  expect(view).toMatchObject({ files: 1, omitted: 1, name: 'project' });
  expect(await host.begin('unbound', 'b')).toBeUndefined();
  await expect(host.call('unbound', { operation: 'read', path: 'data.txt' })).rejects.toThrow('workspace_scope_revoked');
  const first = await host.begin('one', 'a');
  expect(await host.call('one', { operation: 'read', path: 'data.txt' })).toMatchObject({ text: 'first\nneedle\n' });
  await expect(host.choose('a', async () => source)).rejects.toThrow('workspace_busy');
  expect(await host.call('one', { operation: 'search', path: '.', query: 'needle' })).toEqual({ matches: [{ path: 'data.txt', line: 2, text: 'needle' }], truncated: false });
  host.cancel('one');
  await expect(host.call('one', { operation: 'read', path: 'data.txt' })).rejects.toThrow('workspace_scope_revoked');
  await host.end('one');
  await writeFile(join(source, 'data.txt'), 'second');
  const second = await host.begin('two', 'a');
  expect(second?.generation).not.toBe(first?.generation);
  expect(await host.call('two', { operation: 'read', path: 'data.txt' })).toMatchObject({ text: 'second' });
  await host.end('two');
  expect(await readdir(storage)).toEqual([]);
  host.clear('a');
  expect(await host.begin('after-clear', 'a')).toBeUndefined();
});
it('reports publication only for the request whose stopped artifact becomes a durable candidate', async () => {
  const { createHash } = await import('node:crypto');
  const { host, source, root } = await setup();
  await host.choose('a', async () => source);
  const exported = join(root, 'frozen'); await mkdir(exported);
  await writeFile(join(exported, '0'), 'changed\n');
  const terminal = { runId: 'published-task', generation: 'g', status: 'completed' as const, stop: 'stopped' as const, storagePath: root,
    artifact: { runId: 'published-task', generation: 'g', storagePath: exported, commands: [],
      files: [{ path: 'data.txt', object: '0', bytes: 8, sha256: createHash('sha256').update('changed\n').digest('hex') }] } };
  await host.begin('published-request', 'a', async () => ({ terminal, close: async () => {}, cancel: async () => {} }) as unknown as Awaited<ReturnType<typeof openCodingExecution>>);
  expect(await host.end('published-request')).toBe(true);
  expect(host.candidate('a', 'published-task').requestId).toBe('published-request');
  expect(await host.end('published-request')).toBe(false);
  await host.begin('later-cancelled', 'a', async () => ({
    terminal: { runId: 'later-task', generation: 'g2', status: 'cancelled', stop: 'stopped', storagePath: root },
    close: async () => {}, cancel: async () => {},
  }) as unknown as Awaited<ReturnType<typeof openCodingExecution>>);
  host.cancel('later-cancelled');
  expect(await host.end('later-cancelled')).toBe(false);
  expect(host.result('a')?.taskId).toBe('published-task');
});
it('does not restore permissions after restart or complete a stale folder dialog after conversation deletion', async () => {
  const { host, source, storage } = await setup();
  await host.choose('a', async () => source);
  const restarted = new CodingWorkspaceHost(storage, [], () => true);
  expect(restarted.get('a')).toBeNull();
  let finish!: (path: string) => void;
  const selection = host.choose('b', () => new Promise(resolve => { finish = resolve; }));
  await host.forget('b'); finish(source);
  await expect(selection).rejects.toThrow('workspace_conversation_unavailable');
});
it('rejects selecting a credential directory itself, its descendant, or a case variant', async () => {
  const { host, source } = await setup();
  for (const name of ['.aws', '.AWS', '.git', '.codex']) {
    const secret = join(source, name); await mkdir(join(secret, 'nested'), { recursive: true });
    await writeFile(join(secret, 'credentials'), 'DO_NOT_READ');
    for (const path of [secret, join(secret, 'nested')]) await expect(host.choose('a', async () => path)).rejects.toThrow('workspace_protected_source');
    await rm(secret, { recursive: true });
  }
  await writeFile(join(source, '.ENV'), 'SECRET');
  expect(await host.choose('a', async () => source)).toMatchObject({ files: 1 });
});

it('does not transfer a folder grant to a replacement directory at the same path', async () => {
  const { host, source, root } = await setup();
  await host.choose('a', async () => source);
  await rename(source, join(root, 'old-project'));
  await mkdir(source); await writeFile(join(source, 'data.txt'), 'DIFFERENT_PROJECT');
  await expect(host.begin('changed', 'a')).rejects.toThrow('workspace_source_changed');
  await expect(host.call('changed', { operation: 'read', path: 'data.txt' })).rejects.toThrow('workspace_scope_revoked');
});

it('a read-only selection cannot write or run commands even with a tool call id', async () => {
  const { host, source } = await setup();
  await host.choose('a', async () => source); await host.begin('read-only', 'a');
  await expect(host.call('read-only', { operation: 'write', path: 'data.txt', text: 'overwritten', expectedVersion: null }, 'write')).rejects.toThrow('execution_not_authorized');
  await expect(host.call('read-only', { operation: 'exec', command: 'touch effect', timeoutSeconds: 1 }, 'exec')).rejects.toThrow('execution_not_authorized');
  expect(await host.call('read-only', { operation: 'read', path: 'data.txt' })).toMatchObject({ text: 'first\nneedle\n' });
});

it('retains dependency failure diagnostics without publishing candidates and only removes a proven stopped copy', async () => {
  const { readFile } = await import('node:fs/promises');
  const { host, source, storage } = await setup(); await host.choose('a', async () => source);
  for (const [index, receipt] of [{ stop: 'stopped' }, { stop: 'unknown' }, { stop: 'unknown', started: false }].entries()) {
    const stop = receipt.started === false ? 'stopped' : receipt.stop;
    let snapshotPath = '';
    await expect(host.begin(`prepare-${index}`, 'a', async snapshot => {
      snapshotPath = snapshot.storagePath;
      await writeFile(join(snapshotPath, 'dependency-preparation-error.json'), JSON.stringify({ error: 'missing_dependency' }));
      throw Object.assign(new Error('Python 依赖安装失败'), { dependencyPreparation: true, receipt });
    })).rejects.toThrow('Python 依赖安装失败');
    expect(host.result('a')).toBeNull();
    expect(JSON.parse(await readFile(join(snapshotPath, 'execution-result.json'), 'utf8'))).toMatchObject({ status: 'failed', stop });
    expect(await readdir(snapshotPath)).toContain('dependency-preparation-error.json');
    expect((await readdir(snapshotPath)).includes('work')).toBe(stop === 'unknown');
  }
  expect(await readdir(storage)).toHaveLength(3);
});

it.each([undefined, { stop: 'unknown' }])('retains the group and durable owners when startup has no trusted stop: %j', async receipt => {
  const { WorkspaceContentStore } = await import('../execution/workspace-content-store.js');
  const { workspaceDigest } = await import('../execution/workspace-checkpoint.js');
  const { host, source } = await setup(); await host.choose('a', async () => source);
  let group = '', reference: import('../execution/workspace-content-store.js').WorkspaceReference | undefined;
  await expect(host.begin('startup-unknown', 'a', async snapshot => {
    group = snapshot.storagePath;
    const store = new WorkspaceContentStore(group); await store.initialize();
    reference = await store.hold({ revision: 0, digest: workspaceDigest([]), entries: [] }, { kind: 'session', id: 'started', generation: 'one' });
    throw Object.assign(new Error('workspace_transfer_stalled'), { receipt });
  })).rejects.toThrow('workspace_transfer_stalled');
  expect(await readdir(group)).toContain('work');
  expect(await readdir(join(group, 'workspace-content/references'))).toContain(reference!.id + '.json');
  expect(host.result('a')).toBeNull();
});

it('searching a large editable tree preserves the session budget and forwards the continuation cursor', async () => {
  const { openCodingExecution } = await import('./execution-task.js');
  const { createHash } = await import('node:crypto');
  const { ExecutionRejectedError } = await import('@deepfield/base/execution');
  const { host, source, storage } = await setup();
  await host.choose('a', async () => source);
  const files = new Map(Array.from({ length: 250 }, (_, index) => [`file-${String(index).padStart(3, '0')}.txt`, `needle ${index}`]));
  const version = (text: string) => createHash('sha256').update(text).digest('hex');
  let operations = 0;
  const admit = () => { if (++operations > 119) throw new ExecutionRejectedError('execution_operation_budget_exhausted'); };
  await host.begin('editable-search', 'a', (snapshot, signal) => openCodingExecution({ snapshot, signal,
    runtime: { executable: '/unused', runtimeRoot: '/unused', kernel: '/unused', supervisor: '/unused', storage },
    factory: { prepare: async request => request, start: async () => ({ runId: 'task', generation: 'generation',
      checkpoint: async () => { throw new Error('unsupported test operation'); },
      integrate: async () => { throw new Error('unsupported test operation'); },
      read: async path => { admit(); const text = files.get(path)!; return { text, version: version(text) }; },
      list: async () => { admit(); return [...files].map(([path, text]) => ({ path, kind: 'file' as const, bytes: text.length })); },
      search: async (_path: string, _query: string, offset: number, limit: number) => { admit(); return { matches: [...files].slice(offset, offset + limit).map(([path, text]) => ({ path, line: 1, text })), truncated: false, nextOffset: offset + limit }; },
      write: async (path, text) => { admit(); files.set(path, text); return { version: version(text) }; },
      exec: async () => { admit(); return { version: 1, exitCode: 0, timedOut: false, output: files.get('file-000.txt')!, truncated: false, outputBytes: 7, retainedBytes: 7 }; },
      close: async () => ({ runId: 'task', generation: 'generation', storagePath: storage, status: 'cancelled', stop: 'stopped' }),
      cancel: async () => ({ runId: 'task', generation: 'generation', storagePath: storage, status: 'cancelled', stop: 'stopped' }),
    }) },
  }));
  expect(await host.call('editable-search', { operation: 'search', path: '.', query: 'needle', offset: 200, limit: 2 })).toEqual({
    matches: [{ path: 'file-200.txt', line: 1, text: 'needle 200' }, { path: 'file-201.txt', line: 1, text: 'needle 201' }], truncated: false, nextOffset: 202,
  });
  for (let index = 0; index < 116; index++) await host.call('editable-search', { operation: 'read', path: 'file-000.txt' });
  await host.call('editable-search', { operation: 'write', path: 'file-000.txt', text: 'updated', expectedVersion: version('needle 0') }, 'edit');
  expect(await host.call('editable-search', { operation: 'exec', command: 'cat file-000.txt', timeoutSeconds: 1 }, 'verify')).toMatchObject({ exitCode: 0, output: 'updated' });
  expect(operations).toBe(119);
  await expect(host.call('editable-search', { operation: 'read', path: 'file-000.txt' })).rejects.toThrow('execution_operation_budget_exhausted');
});

it('captures validation declarations from the authorized startup snapshot, not later source edits', async () => {
  const { host, source } = await setup();
  await writeFile(join(source, 'README.rst'), 'Project\n=======\n\nTests\n-----\nRun `python -m unittest discover`.\n\nDeploy\n------\nnot validation\n');
  await host.choose('a', async () => source);
  const context = await host.begin('declarations', 'a', async () => ({ cancel: async () => {}, close: async () => {} }) as unknown as Awaited<ReturnType<typeof openCodingExecution>>);
  await writeFile(join(source, 'README.rst'), 'changed outside the snapshot');
  const declarations = (context as any)?.repositoryValidation;
  expect(declarations).toMatchObject({ requestId: 'declarations', workspaceId: context?.workspaceId, generation: context?.generation });
  expect(declarations.display).toContain('python -m unittest discover');
  expect(declarations.display).not.toContain('not validation');
  expect(declarations.display).not.toContain(source);
  expect(declarations.sources[0]).toMatchObject({ path: 'README.rst', startLine: 4, endLine: 7 });
  expect(declarations.sources[0].version).toMatch(/^[a-f0-9]{64}$/);
  await host.end('declarations');
  const readonly = await host.begin('readonly-declarations', 'a');
  expect((readonly as any)?.repositoryValidation).toBeUndefined();
});

it('opts writable startup collection into structured validation while preserving default and readonly behavior', async () => {
  const { host, source } = await setup();
  await writeFile(join(source, 'README.md'), '# Tests\nRun python -m pytest.\n');
  await writeFile(join(source, 'setup.cfg'), '[mypy-pytest]\nignore_missing_imports = True\n');
  await host.choose('a', async () => source);
  const execution = async () => ({ cancel: async () => {}, close: async () => {} }) as unknown as Awaited<ReturnType<typeof openCodingExecution>>;
  const legacy = await host.begin('legacy-policy', 'a', execution);
  expect(legacy?.repositoryValidation?.sources.map(item => item.path)).toEqual(['setup.cfg', 'README.md']);
  await host.end('legacy-policy');
  const structured = await host.begin('structured-policy', 'a', execution, { structuredValidation: true });
  expect(structured?.repositoryValidation?.sources.map(item => item.path)).toEqual(['README.md']);
  expect(structured?.repositoryValidation?.display).toContain('Run python -m pytest.');
  expect(structured?.repositoryValidation?.sectionIndex.map(item => item.header)).toContain('[mypy-pytest]');
  await host.end('structured-policy');
  const readonly = await host.begin('readonly-policy', 'a', undefined, { structuredValidation: true });
  expect(readonly?.repositoryValidation).toBeUndefined();
});
