import { chmod, mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { CodingWorkspaceHost } from './workspace-host.js';
import { openCodingExecution } from './execution-task.js';
import { prepareWorkspaceSnapshot } from './workspace-snapshot.js';
import { createToolWorkerHost } from '../tool-worker-host.js';
import { HostClient } from '../../worker/host-client.js';
import { createToolRuntime } from '../../worker/tools/tool-runtime.js';
const nativeRoot = process.env.DEEPFIELD_EXECUTION_INTERACTIVE_ROOT;

it.runIf(Boolean(nativeRoot))('preserves pipeline failures and explicit shell recovery in the actual VM shell', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coding-vm-pipelines-'));
  const source = join(root, 'source'), storage = join(root, 'private');
  await mkdir(source); await mkdir(storage);
  await writeFile(join(source, 'input.txt'), 'original');
  let session: Awaited<ReturnType<typeof openCodingExecution>> | undefined;
  try {
    const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    session = await openCodingExecution({ snapshot, signal: new AbortController().signal, runtime: {
      storage, executable: process.env.DEEPFIELD_EXECUTION_INTERACTIVE_HELPER ?? join(nativeRoot!, 'native-build/debug/DeepfieldExecutionProbe'),
      runtimeRoot: process.env.DEEPFIELD_EXECUTION_RUNTIME_ROOT ?? join(nativeRoot!, 'prepared-runtime'),
      kernel: join(nativeRoot!, 'vmlinux'), supervisor: resolve('apps/desktop/native/execution/guest-supervisor.py'),
    } });
    const cases = [
      { command: "(printf 'diagnostic\\n'; exit 7) | tail -1", code: 7, output: 'diagnostic\n' },
      { command: "printf 'verified\\n' | cat", code: 0, output: 'verified\n' },
      { command: "(exit 7) | cat || printf recovered", code: 0, output: 'recovered' },
      { command: "printf 'failed is ordinary data'", code: 0, output: 'failed is ordinary data' },
      { command: "(exit 7) | cat; printf subsequent", code: 0, output: 'subsequent' },
      { command: 'yes diagnostic | head -1', code: 141, output: 'diagnostic\n' },
    ];
    for (const [index, test] of cases.entries()) {
      expect(await session.exec(`pipeline-${index}`, test.command, 5)).toMatchObject({ exitCode: test.code, output: test.output, timedOut: false });
    }
    expect(await session.exec('after-pipelines', 'printf still-usable', 5)).toMatchObject({ exitCode: 0, output: 'still-usable' });
    await session.close();
    expect(session.terminal).toMatchObject({ status: 'completed', stop: 'stopped' });
    expect(await readFile(join(source, 'input.txt'), 'utf8')).toBe('original');
  } finally {
    await session?.cancel();
    async function unlock(path: string) { await chmod(path, 0o700); for (const item of await readdir(path, { withFileTypes: true })) if (item.isDirectory()) await unlock(join(path, item.name)); }
    await unlock(root); await rm(root, { recursive: true, force: true });
  }
}, 120_000);

it.runIf(Boolean(nativeRoot))('imports and exports a 1000-file project above the old byte and manifest limits without changing its source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coding-vm-project-'));
  const source = join(root, 'source'), storage = join(root, 'private');
  const directory = ['a'.repeat(200), 'b'.repeat(200), 'c'.repeat(200)].join('/');
  await mkdir(join(source, directory), { recursive: true }); await mkdir(storage);
  const content = Buffer.alloc(8192, 43);
  for (let index = 0; index < 1000; index++) await writeFile(join(source, directory, `file-${index}.txt`), content);
  let session: Awaited<ReturnType<typeof openCodingExecution>> | undefined;
  try {
    const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    session = await openCodingExecution({ snapshot, signal: new AbortController().signal, runtime: {
      storage, executable: process.env.DEEPFIELD_EXECUTION_INTERACTIVE_HELPER ?? join(nativeRoot!, 'native-build/debug/DeepfieldExecutionProbe'),
      runtimeRoot: process.env.DEEPFIELD_EXECUTION_RUNTIME_ROOT ?? join(nativeRoot!, 'prepared-runtime'),
      kernel: join(nativeRoot!, 'vmlinux'), supervisor: resolve('apps/desktop/native/execution/guest-supervisor.py'),
    } });
    const result = await session.exec('verify-project', `python3 -c 'from pathlib import Path; files=list(Path(".").rglob("*.txt")); assert len(files)==1000; assert all(p.read_bytes()==bytes([43])*8192 for p in files); next(p for p in files if p.name=="file-0.txt").write_text("verified output 43"); print("1000 files verified")'`, 10);
    expect(result).toMatchObject({ exitCode: 0, output: '1000 files verified\n' });
    await session.close();
    expect(session.terminal).toMatchObject({ status: 'completed', stop: 'stopped' });
    const artifact = session.terminal!.artifact!;
    expect(artifact.files).toHaveLength(1000);
    for (const file of artifact.files) {
      expect(await readFile(join(artifact.storagePath, file.object))).toEqual(file.path.endsWith('/file-0.txt') ? Buffer.from('verified output 43') : content);
      expect(await readFile(join(source, file.path))).toEqual(content);
    }
  } finally {
    await session?.cancel();
    async function unlock(path: string) { await chmod(path, 0o700); for (const item of await readdir(path, { withFileTypes: true })) if (item.isDirectory()) await unlock(join(path, item.name)); }
    await unlock(root); await rm(root, { recursive: true, force: true });
  }
}, 120_000);

it.runIf(Boolean(nativeRoot))('repairs a real Python failure through Pi/Runner/RPC/Base.Execution/VM and preserves the original project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coding-vm-chain-'));
  const source = join(root, 'source'); await mkdir(source);
  const original = 'def total(values):\n    return sum(values) + 1\n';
  await writeFile(join(source, 'calc.py'), original);
  const workspace = new CodingWorkspaceHost(join(root, 'private'), [], id => id === 'conversation');
  await workspace.initialize();
  const auditRows: { tool: string; status?: string }[] = [];
  const audit = { start: async (row: {tool:{name:string}}) => { auditRows.push({tool:row.tool.name}); }, finish: async () => {} };
  let host!: ReturnType<typeof createToolWorkerHost>;
  const client = new HostClient({ postMessage: value => host.handleRequest(value) });
  host = createToolWorkerHost({ audit, secrets: { get: () => undefined }, coding: workspace, postMessage: value => client.handleReply(value) });
  const runtime = createToolRuntime({ audit, codingHost: client });
  try {
    await workspace.choose('conversation', async () => source);
    const context = await workspace.begin('request', 'conversation', (snapshot, signal) => openCodingExecution({ snapshot, signal, runtime: {
      storage: join(root, 'sessions'), executable: process.env.DEEPFIELD_EXECUTION_INTERACTIVE_HELPER ?? join(nativeRoot!, 'native-build/debug/DeepfieldExecutionProbe'),
      runtimeRoot: process.env.DEEPFIELD_EXECUTION_RUNTIME_ROOT ?? join(nativeRoot!, 'prepared-runtime'),
      kernel: join(nativeRoot!, 'vmlinux'), supervisor: resolve('apps/desktop/native/execution/guest-supervisor.py'),
    } }));
    expect(context?.editable).toBe(true);
    runtime.bindBudgetScope('coding-scope', { maxCalls: 20 });
    runtime.attachBudgetScope('request', 'coding-scope');
    runtime.attachBudgetScope('child-review', 'coding-scope');
    runtime.bindCodingChild('child-review', { chatRequestId: 'request' });
    const childRead = runtime.createAgentTools({ traceId: 'child-review', actor: 'child_agent' }).find(tool => tool.name === 'read')!;
    expect(JSON.stringify(await childRead.execute('before-edit', { path: 'calc.py' }))).toContain('sum(values) + 1');
    const available = runtime.createAgentTools({ traceId:'request', actor:'main_agent', coding:{chatRequestId:'request',editable:true} });
    const invoke = (name:string,id:string,args:object) => available.find(tool=>tool.name===name)!.execute(id,args,new AbortController().signal);
    const failed = await invoke('bash','test-before',{command:'python3 -c "from calc import total; assert total([2, 3, 5]) == 10"'});
    expect(JSON.stringify(failed)).toContain('AssertionError');
    expect(JSON.stringify(failed)).toContain('failed');
    await invoke('read','read-source',{path:'calc.py'});
    await invoke('edit','fix-source',{path:'calc.py',edits:[{oldText:'return sum(values) + 1',newText:'return sum(values)'}]});
    const reviewed = JSON.stringify(await childRead.execute('after-edit', { path: 'calc.py' }));
    expect(reviewed).toContain('return sum(values)');
    expect(reviewed).not.toContain('sum(values) + 1');
    const passed = await invoke('bash','test-after',{command:'python3 -c "from calc import total; assert total([2, 3, 5]) == 10; assert total([]) == 0; print(\'two checks passed\')"'});
    expect(JSON.stringify(passed)).toContain('two checks passed');
    await invoke('write','write-note',{path:'result.txt',content:'Two checks passed.\n'});
    await workspace.end('request');
    expect(await readFile(join(source,'calc.py'),'utf8')).toBe(original);
    const result = workspace.result('conversation');
    expect(result?.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({path:'calc.py',kind:'modified',before:original,after:'def total(values):\n    return sum(values)\n'}),
      expect.objectContaining({path:'result.txt',kind:'added',after:'Two checks passed.\n'}),
    ]));
    expect(auditRows.filter(row => row.tool === 'read')).toHaveLength(3);
    await expect(childRead.execute('after-close', { path: 'calc.py' })).rejects.toThrow('scope_closed');
  } finally {
    workspace.cancel('request'); await workspace.dispose(); runtime.releaseTrace('request'); runtime.releaseTrace('child-review'); runtime.releaseBudgetScope('coding-scope'); client.dispose(); host.dispose();
    async function unlock(path:string) { await chmod(path,0o700); for(const item of await readdir(path,{withFileTypes:true})) if(item.isDirectory()) await unlock(join(path,item.name)); }
    await unlock(root); await rm(root,{recursive:true,force:true});
  }
},120_000);
