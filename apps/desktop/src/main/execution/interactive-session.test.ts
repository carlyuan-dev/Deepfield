import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { ExecutionRejectedError } from '@deepfield/base/execution';
import { tmpdir } from 'node:os';
import { afterEach, expect, test, vi } from 'vitest';
import * as filesystem from 'node:fs/promises';
import { startInteractiveSession } from './interactive-session.js';
import { mergeWorkspaceCheckpoints, workspaceDigest } from './workspace-checkpoint.js';

vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    async function unlock(path: string) {
      await chmod(path, 0o700);
      for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await unlock(join(path, entry.name));
    }
    await unlock(root); await rm(root, { recursive: true, force: true });
  }
});

async function fixture(mode = 'normal') {
  const storage = await mkdtemp(join(tmpdir(), 'interactive-owner-')); roots.push(storage);
  const executable = join(storage, 'helper');
  await writeFile(executable, `#!${process.execPath}
const crypto=require('node:crypto');
const readline=require('node:readline');
const fs=require('node:fs');
const mode=${JSON.stringify(mode)};
let r; let executions=0; const files=new Map();
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const emit=(kind,values={})=>process.stdout.write(JSON.stringify({runId:r.runId,generation:r.generation,kind,...values})+'\\n');
const stopped=()=>{if(mode!=='no-stop'&&mode!=='cancel-output-no-stop')process.stderr.write(JSON.stringify({kind:'hostStop',runId:r.runId,generation:r.generation,state:'stopped'})+'\\n');};
process.on('SIGTERM',()=>{
if(mode.startsWith('cancel-output')){process.stdout.write('x'.repeat(256*1024),error=>{if(error)process.exit(1);stopped();process.exit(130)});return;}
stopped();process.exit(130)
});
readline.createInterface({input:process.stdin}).on('line',line=>{
const v=JSON.parse(line);
if(!r){r=v;for(const f of r.files)files.set(f.path,Buffer.from(f.contentBase64,'base64'));if(mode==='initial-tree')fs.writeFileSync(${JSON.stringify(join(storage, 'initial.json'))},line);emit('ready');return;}
fs.appendFileSync(${JSON.stringify(join(storage, 'calls.jsonl'))},JSON.stringify(v)+'\\n');
if(v.operation==='close'){
emit('quiescent'); const rows=[...files].map(([path,b])=>({path,type:'file',bytes:b.length,sha256:hash(b)}));emit('manifest',{files:rows});
[...files.values()].forEach((b,index)=>{emit('data',{index,data:b.toString('base64')});emit('fileEnd',{index});});emit('exportEnd');stopped();process.exit(0);return;
}
if(v.operation==='exec'&&v.command==='stall')return;
let result;
if(v.operation==='checkpoint'){
const entries=[...files].map(([path,b])=>({path,kind:'file',mode:420,bytes:b.length,sha256:hash(b),contentBase64:b.toString('base64')}));
result={revision:0,entries,digest:hash(JSON.stringify(entries.map(x=>[x.path,x.kind,x.mode,x.bytes,x.sha256])))};
}
if(v.operation==='read'){const b=mode==='quoted-limit'?Buffer.alloc(1024*1024,34):mode==='escaped-limit'?Buffer.alloc(1024*1024,1):mode==='escaped-over-limit'?Buffer.alloc(1024*1024+1,1):files.get(v.path);result={text:b.toString('utf8'),version:hash(b)};}
if(v.operation==='list')result=[...files].map(([path,b])=>({path,kind:'file',bytes:b.length}));
if(v.operation==='list'&&mode==='list-links')result.push({path:'alias',kind:'symlink',bytes:0,target:'input.txt'});
if(v.operation==='search'){
result={matches:[{path:v.path==='.'?'input.txt':v.path,line:1,text:'acceptance input 17'}],truncated:false,nextOffset:v.offset+1};
if(mode==='search-escape')result.matches[0].path='../outside';
if(mode==='search-scope')result.matches[0].path='outside.txt';
if(mode==='search-line')result.matches[0].line=0;
if(mode==='search-text')result.matches[0].text='x'.repeat(1001);
if(mode==='search-count')result.matches=Array(v.limit+1).fill(result.matches[0]);
if(mode==='search-cursor')result.nextOffset=v.offset;
if(mode==='search-truncated')result.truncated='false';
}

if(v.operation==='exec'&&v.command==='change-existing')files.set('input.txt',Buffer.from('command changed input'));
if(v.operation==='write'&&mode!=='reject-write'){if(files.has(v.path)&&v.expectedVersion!==hash(files.get(v.path))){emit('operation',{version:1,sequence:v.sequence,operationId:v.operationId,ok:false,error:'version_conflict'});return;}const b=Buffer.from(v.contentBase64,'base64');files.set(v.path,b);result={version:hash(b)};}
if(v.operation==='exec')result={version:1,index:executions++,exitCode:7,timedOut:false,output:'fixture assertion failed\\n',truncated:false,outputBytes:25,retainedBytes:25};
if(mode==='reject-write'&&v.operation==='write')emit('operation',{version:1,sequence:v.sequence,operationId:v.operationId,ok:false,error:'version_conflict'});
else emit('operation',{version:1,sequence:mode==='wrong-sequence'?v.sequence+1:v.sequence,operationId:v.operationId,ok:true,result});
});
`);
  await chmod(executable, 0o700);
  return { storage, executable, runtimeRoot: storage, kernel: 'unused', supervisor: 'unused', request: { files: [{ path: 'input.txt', contentBase64: Buffer.from('acceptance input 17').toString('base64') }] } };
}

test('interactive owner reads, writes, runs again and freezes exact results only after trusted stop', async () => {
  const options = await fixture();
  const session = await startInteractiveSession(options);
  expect(session.workspacePaths).toEqual({ workingDirectory: '/workspace', sameCopyPaths: ['/workspace'] });
  const initial = await session.read('input.txt');
  expect(initial.text).toBe('acceptance input 17');
  await session.write('input.txt', 'candidate output 29', initial.version);
  const command = await session.exec('test -f input.txt', 2);
  expect(command).toMatchObject({ exitCode: 7, timedOut: false, output: 'fixture assertion failed\n', truncated: false });
  expect(await session.read('input.txt')).toMatchObject({ text: 'candidate output 29' });
  const result = await session.close();
  expect(result).toMatchObject({ status: 'completed', stop: 'stopped' });
  const file = result.artifact!.files.find(row => row.path === 'input.txt')!;
  expect(await readFile(join(result.artifact!.storagePath, file.object), 'utf8')).toBe('candidate output 29');
  expect(result.artifact!.commands.map(row => row.exitCode)).toEqual([7]);
  const calls = (await readFile(join(options.storage, 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(calls.map(row => row.sequence)).toEqual([1, 2, 3, 4, 5]);
  expect(new Set(calls.map(row => row.operationId)).size).toBe(5);
  const receipt = JSON.parse(await readFile(join(result.storagePath, 'receipt.json'), 'utf8'));
  expect(receipt.operations.map((row: any) => row.status)).toEqual(['completed', 'completed', 'completed', 'completed', 'completed']);
});

test('cancel during checkpoint storage preserves terminal evidence and does not return a snapshot', async () => {
  const options = await fixture();
  const session = await startInteractiveSession(options);
  let reached!: () => void, resume!: () => void;
  const entered = new Promise<void>(resolve => { reached = resolve; });
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const original = filesystem.open;
  const fault = vi.spyOn(filesystem, 'open').mockImplementation(async (...args) => {
    if (String(args[0]).endsWith('/checkpoint.json')) { reached(); await gate; }
    return original(...args);
  });
  const pending = session.checkpoint(); pending.catch(() => {});
  try {
    await entered;
    const terminal = await session.cancel();
    expect(terminal).toMatchObject({ status: 'cancelled', stop: 'stopped' });
    const before = await readFile(join(terminal.storagePath, 'receipt.json'), 'utf8');
    resume();
    await expect(pending).rejects.toThrow();
    expect(await readFile(join(terminal.storagePath, 'receipt.json'), 'utf8')).toBe(before);
  } finally { resume(); fault.mockRestore(); await session.cancel(); }
});

test('child import sends full-size source only once and carries tree metadata separately', async () => {
  const options = await fixture('initial-tree');
  const entries = Array.from({ length: 8 }, (_, index) => {
    const data = Buffer.alloc(1024 * 1024, index);
    return { path: `file-${index}`, kind: 'file' as const, mode: 0o644, bytes: data.length, contentBase64: data.toString('base64'), sha256: createHash('sha256').update(data).digest('hex') };
  });
  const session = await startInteractiveSession({ ...options, request: {
    files: entries.map(({ path, contentBase64 }) => ({ path, contentBase64 })),
    workspaceTree: { revision: 0, entries, digest: workspaceDigest(entries) },
  } });
  try {
    const initial = await readFile(join(options.storage, 'initial.json'), 'utf8');
    expect(Buffer.byteLength(initial)).toBeLessThan(12 * 1024 * 1024);
    expect(JSON.parse(initial).workspaceTree.entries.every((row: object) => !('contentBase64' in row))).toBe(true);
  } finally { await session.cancel(); }
});

test('host retains reads across unchanged commands, rejects changed bytes and validates input before dispatch', async () => {
  const options = await fixture();
  const session = await startInteractiveSession(options);
  const read = await session.read('input.txt');
  await session.exec('true', 1);
  const written = await session.write('input.txt', 'verified overwrite', read.version);
  await session.exec('change-existing', 1);
  await expect(session.write('input.txt', 'stale overwrite', written.version)).rejects.toThrow('execution_version_conflict');
  expect(await session.read('input.txt')).toMatchObject({ text: 'command changed input' });
  await expect(session.read('../outside')).rejects.toThrow('execution_invalid_path');
  await expect(session.write('huge', 'x'.repeat(1024 * 1024 + 1), null)).rejects.toThrow('execution_file_limit');
  expect((await readFile(join(options.storage, 'calls.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(6);
  const cancelled = await session.cancel();
  expect(cancelled).toMatchObject({ status: 'cancelled', stop: 'stopped' });
  expect(cancelled.artifact).toBeUndefined();
});

test('oversized projects and conflicting import paths are wholly rejected before a helper starts', async () => {
  const options = await fixture();
  const empty = (path: string) => ({ path, contentBase64: '' });
  for (const files of [
    Array.from({ length: 1001 }, (_, index) => empty(`file-${index}`)),
    [...Array.from({ length: 8 }, (_, index) => ({ path: `file-${index}`, contentBase64: Buffer.alloc(1024 * 1024).toString('base64') })), { path: 'extra', contentBase64: 'AA==' }],
    [empty('src'), empty('src/a.py')],
    [empty('Src/a.py'), empty('src/b.py')],
    Array.from({ length: 65 }, (_, index) => empty(`${Array.from({ length: 127 }, (_, depth) => `d${index}-${depth}`).join('/')}/file`)),
  ]) {
    await expect(startInteractiveSession({ ...options, request: { files } })).rejects.toMatchObject({ receipt: { started: false, stop: 'stopped' } });
    expect((await readdir(options.storage)).filter(name => name.startsWith('execution-'))).toEqual([]);
  }
});

test('cancel interrupts an outstanding operation, awaits stop and never exports', async () => {
  const options = await fixture();
  const session = await startInteractiveSession(options);
  const pending = session.exec('stall', 10);
  const rejected = expect(pending).rejects.toThrow();
  await new Promise<void>(resolve => setImmediate(resolve));
  const cancelled = await session.cancel();
  await rejected;
  expect(cancelled).toMatchObject({ status: 'cancelled', stop: 'stopped' });
  expect(cancelled.artifact).toBeUndefined();
  expect((await readdir(cancelled.storagePath)).some(name => name.startsWith('candidate-'))).toBe(false);
});

test.each([['cancel-output', 'stopped'], ['cancel-output-no-stop', 'unknown']])('cancel after a completed command drains shutdown output and requires trusted stop: %s', async (mode, stop) => {
  const session = await startInteractiveSession(await fixture(mode));
  await session.exec('true', 1);
  const cancelled = await session.cancel();
  expect(cancelled).toMatchObject({ status: 'cancelled', stop });
  expect(cancelled.artifact).toBeUndefined();
  expect((await readdir(cancelled.storagePath)).some(name => name.startsWith('candidate-'))).toBe(false);
});

test.each(['wrong-sequence', 'no-stop'])('invalid protocol or missing stop proof cannot publish a candidate: %s', async mode => {
  const options = await fixture(mode);
  const session = await startInteractiveSession(options);
  if (mode === 'wrong-sequence') await expect(session.read('input.txt')).rejects.toThrow('execution_operation_mismatch');
  const result = await session.close();
  expect(result.status).toBe('failed');
  expect(result.artifact).toBeUndefined();
  expect(result.stop).toBe(mode === 'no-stop' ? 'unknown' : 'stopped');
});

test('a definite guest version rejection remains recoverable and uses the neutral rejection type', async () => {
  const session = await startInteractiveSession(await fixture('reject-write'));
  const initial = await session.read('input.txt');
  await expect(session.write('input.txt', 'rejected mutation', initial.version)).rejects.toBeInstanceOf(ExecutionRejectedError);
  expect(await session.list('.')).toEqual([{ path: 'input.txt', kind: 'file', bytes: Buffer.byteLength('acceptance input 17') }]);
  expect(await session.read('input.txt')).toMatchObject({ text: 'acceptance input 17' });
  expect((await session.close()).status).toBe('completed');
});

test.each([['quoted-limit', '"'], ['escaped-limit', '\x01']])('reads a full 1MiB file despite JSON expansion: %s', async (mode, character) => {
  const session = await startInteractiveSession(await fixture(mode));
  try {
    const text = character.repeat(1024 * 1024);
    expect((await session.read('input.txt')).text).toBe(text);
    await session.write('new.txt', text, null);
  } finally { await session.cancel(); }
});

test('a read one byte beyond the file limit still fails despite a larger wire-frame allowance', async () => {
  const session = await startInteractiveSession(await fixture('escaped-over-limit'));
  await expect(session.read('input.txt')).rejects.toThrow('execution_read_result');
  expect((await session.close()).status).toBe('failed');
});

test('final receipt failure removes the frozen candidate and leaves a failed terminal receipt', async () => {
  const session = await startInteractiveSession(await fixture());
  const fault = vi.mocked(filesystem.rename);
  const rename = fault.getMockImplementation()!;
  let injected = false;
  fault.mockImplementation(async (source, destination) => {
    if (!injected && String(destination).endsWith('/receipt.json')) {
      const receipt = JSON.parse(await readFile(source, 'utf8'));
      if (receipt.status === 'completed' && receipt.candidate) { injected = true; throw new Error('injected_final_receipt_failure'); }
    }
    return rename(source, destination);
  });
  try {
    const closed = await session.close();
    expect(injected).toBe(true);
    expect(closed).toMatchObject({ status: 'failed', stop: 'stopped', error: 'injected_final_receipt_failure' });
    expect(closed.artifact).toBeUndefined();
    expect((await readdir(closed.storagePath)).some(name => name.startsWith('candidate-'))).toBe(false);
    expect(JSON.parse(await readFile(join(closed.storagePath, 'receipt.json'), 'utf8'))).toMatchObject({ status: 'failed' });
  } finally { fault.mockImplementation(rename); await session.cancel(); }
});

const realRoot = process.env.DEEPFIELD_EXECUTION_INTERACTIVE_ROOT;
function nativeOptions(storage: string) {
  return { storage, executable: process.env.DEEPFIELD_EXECUTION_INTERACTIVE_HELPER ?? join(realRoot!, 'native-build/debug/DeepfieldExecutionProbe'),
    runtimeRoot: process.env.DEEPFIELD_EXECUTION_RUNTIME_ROOT ?? join(realRoot!, 'runtime'),
    kernel: join(realRoot!, 'vmlinux'), supervisor: resolve('apps/desktop/native/execution/guest-supervisor.py'),
    request: { files: [{ path: 'input.txt', contentBase64: Buffer.from('initial fixture 17').toString('base64') }] } };
}

test.runIf(Boolean(realRoot && process.env.DEEPFIELD_EXECUTION_LARGE_WORKSPACE && process.env.DEEPFIELD_APPLY_HELPER))('256MiB workspace completes VM checkpoint freeze paged review and 64MiB native apply', async () => {
  const { mkdir, open, stat } = await import('node:fs/promises');
  const { prepareWorkspaceSnapshot } = await import('../coding/workspace-snapshot.js');
  const { openCodingExecution } = await import('../coding/execution-task.js');
  const { buildCodingChangeSet } = await import('../coding/change-set.js');
  const { applyFrozenCodingChanges, readFrozenChangePage } = await import('../coding/apply.js');
  const { fileContent } = await import('../coding/file-content.js');
  const storage = await mkdtemp(join(tmpdir(), 'workspace-capacity-vm-')); roots.push(storage);
  const source = join(storage, 'source'), privateRoot = join(storage, 'private');
  await mkdir(source); await mkdir(privateRoot); await mkdir(join(source, 'empty'), { mode: 0o750 });
  const expected = new Map<string, string>();
  for (const [path, byte] of [['large.txt', 97], ['zero.bin', 0], ['high.bin', 128], ['last.bin', 255]] as const) {
    const handle = await open(join(source, path), 'wx', path === 'large.txt' ? 0o750 : 0o640);
    const chunk = Buffer.alloc(65536, byte), hash = createHash('sha256');
    try { for (let part = 0; part < 1024; part++) { await handle.write(chunk); hash.update(chunk); } }
    finally { await handle.close(); }
    expected.set(path, hash.digest('hex'));
  }
  for (let index = 0; index < 1002; index++) await writeFile(join(source, `empty-${index}`), '');
  const snapshot = await prepareWorkspaceSnapshot({ source, storage: privateRoot, forbiddenRoots: [] });
  expect(snapshot.files).toHaveLength(1006);
  expect(snapshot.files.reduce((sum, row) => sum + row.bytes, 0)).toBe(256 * 1024 * 1024);
  const started = performance.now();
  const task = await openCodingExecution({ snapshot, signal: new AbortController().signal, runtime: nativeOptions(privateRoot) });
  try {
    const baseline = await task.checkpoint();
    expect((await task.checkpoint()).digest).toBe(baseline.digest);
    const result = await task.exec('modify-large-tail', "python3 -c \"from pathlib import Path; p=Path('large.txt'); f=p.open('r+b'); f.seek(-1,2); f.write(b'z'); f.close(); print(Path('/proc/1/status').read_text())\"", 5);
    expect(result).toMatchObject({ exitCode: 0 });
    if (!('output' in result)) throw new Error('expected command result');
    await task.close();
    const terminal = task.terminal!;
    expect(terminal, terminal.error).toMatchObject({ status: 'completed', stop: 'stopped' });
    expect(terminal.artifact!.workspace!.entries.find(row => row.path === 'empty')).toMatchObject({ kind: 'directory', mode: 0o750 });
    for (const row of terminal.artifact!.files) {
      const wanted = expected.get(row.path);
      if (!wanted || row.path === 'large.txt') continue;
      const hash = createHash('sha256');
      for await (const chunk of fileContent(join(terminal.artifact!.storagePath, row.object), row)) hash.update(chunk);
      expect(hash.digest('hex')).toBe(wanted);
    }
    const review = await buildCodingChangeSet(snapshot, terminal);
    expect(review.changes.map(row => row.path)).toEqual(['large.txt']);
    expect(review.excluded).toEqual([]);
    const tail = await readFrozenChangePage(snapshot, review, 'large.txt', 'after', 64 * 1024 * 1024 - 64);
    expect(tail.text).toBe('a'.repeat(63) + 'z'); expect(tail.nextOffset).toBeUndefined();
    const applied = await applyFrozenCodingChanges({ helperPath: process.env.DEEPFIELD_APPLY_HELPER!, storage: privateRoot, snapshot,
      changeSet: review, operationId: randomUUID() });
    expect(applied.status).toBe('applied');
    const after = review.changes[0]!;
    for await (const _chunk of fileContent(join(source, 'large.txt'), { bytes: after.afterBytes!, sha256: after.afterHash! })) { /* full source verification */ }
    expect((await stat(join(source, 'large.txt'))).mode & 0o777).toBe(0o750);
    console.info('expanded VM journey', { files: snapshot.files.length, bytes: 256 * 1024 * 1024,
      elapsedMs: Math.round(performance.now() - started), supervisorPeakKiB: /VmHWM:\s+(\d+)/.exec(result.output)?.[1], apply: applied.status });
  } finally { await task.cancel(); }
}, 300_000);

test.runIf(Boolean(realRoot))('streamed snapshot import preserves resources and modes through a real VM and frozen export', async () => {
  const { mkdir } = await import('node:fs/promises');
  const { prepareWorkspaceSnapshot } = await import('../coding/workspace-snapshot.js');
  const { openCodingExecution } = await import('../coding/execution-task.js');
  const storage = await mkdtemp(join(tmpdir(), 'workspace-stream-vm-')); roots.push(storage);
  const source = join(storage, 'source'), privateRoot = join(storage, 'private');
  await mkdir(source); await mkdir(privateRoot); await mkdir(join(source, 'empty'));
  const binary = Buffer.alloc(1024 * 1024, 0x80); binary[42] = 0;
  await writeFile(join(source, 'fixture.bin'), binary);
  await writeFile(join(source, 'check.sh'), '#!/bin/sh\nprintf verified\n', { mode: 0o750 });
  const snapshot = await prepareWorkspaceSnapshot({ source, storage: privateRoot, forbiddenRoots: [] });
  const task = await openCodingExecution({ snapshot, signal: new AbortController().signal, runtime: nativeOptions(privateRoot) });
  try {
    const result = await task.exec('verify-stream-import', 'test -d empty && test -x check.sh && ./check.sh && python3 -c "from pathlib import Path; b=Path(\'fixture.bin\').read_bytes(); assert len(b)==1048576 and b[42]==0 and b[41]==128"', 5);
    expect(result).toMatchObject({ exitCode: 0, output: 'verified' });
    const checkpoint = await task.checkpoint();
    expect(JSON.stringify(checkpoint)).not.toContain('contentBase64');
    await task.close();
    const terminal = task.terminal!;
    expect(terminal, terminal.error).toMatchObject({ status: 'completed', stop: 'stopped' });
    const file = terminal.artifact!.files.find(row => row.path === 'fixture.bin')!;
    expect(await readFile(join(terminal.artifact!.storagePath, file.object))).toEqual(binary);
    expect(await readFile(join(source, 'fixture.bin'))).toEqual(binary);
    const { WorkspaceContentStore } = await import('./workspace-content-store.js');
    const { readWorkspaceEntry } = await import('./workspace-checkpoint.js');
    const recovered = new WorkspaceContentStore(snapshot.storagePath); await recovered.initialize();
    const metadata = JSON.parse(await readFile(join(terminal.artifact!.storagePath, 'manifest.json'), 'utf8'));
    const tree = await recovered.load(metadata.contentReference);
    const bytes: Buffer[] = []; for await (const part of readWorkspaceEntry(tree.entries.find(row => row.path === 'fixture.bin')!)) bytes.push(Buffer.from(part));
    expect(Buffer.concat(bytes)).toEqual(binary);
    const references = await readdir(join(snapshot.storagePath, 'workspace-content/references'));
    expect(references).toEqual([metadata.contentReference.id + '.json']);
  } finally { await task.cancel(); }
}, 120_000);

test.runIf(Boolean(realRoot))('cancelling a stalled streamed import settles startup with a trusted stop and no candidate', async () => {
  const { createWorkspaceManifest } = await import('./workspace-transfer.js');
  const storage = await mkdtemp(join(tmpdir(), 'workspace-stream-cancel-')); roots.push(storage);
  const controller = new AbortController();
  let entered!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pending = startInteractiveSession({ ...nativeOptions(storage), signal: controller.signal, request: {
    files: [], workspaceSource: {
      manifest: createWorkspaceManifest([{ path: 'input.txt', kind: 'file', mode: 0o600, bytes: 1, sha256: createHash('sha256').update('a').digest('hex') }]),
      async *read() { entered(); await gate; yield Buffer.from('a'); },
    },
  } });
  try {
    await Promise.race([reading, pending.then(() => { throw new Error('unexpected startup success'); })]);
    const start = Date.now(); controller.abort();
    await expect(pending).rejects.toMatchObject({ receipt: { status: 'cancelled', stop: 'stopped' } });
    expect(Date.now() - start).toBeLessThan(20_000);
    const run = (await readdir(storage)).find(name => name.startsWith('execution-'))!;
    expect(JSON.parse(await readFile(join(storage, run, 'receipt.json'), 'utf8'))).toMatchObject({ status: 'cancelled', stop: 'stopped' });
    expect((await readdir(join(storage, run))).some(name => name.startsWith('candidate-'))).toBe(false);
  } finally { controller.abort(); release(); await pending.catch(() => {}); }
}, 120_000);

test.runIf(Boolean(realRoot))('real interactive VM keeps one task across edits, commands and bounded export', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'interactive-vm-')); roots.push(storage);
  const session = await startInteractiveSession(nativeOptions(storage));
  try {
    const original = await session.read('input.txt');
    expect(original.text).toBe('initial fixture 17');
    const write = await session.write('input.txt', 'changed fixture 29', original.version);
    expect(await session.read('input.txt')).toEqual({ text: 'changed fixture 29', version: write.version });
    const python = await session.exec(`python3 -c 'from pathlib import Path; import subprocess; assert subprocess.check_output(["/bin/echo", "你好"]).decode().strip()=="你好"; assert Path("input.txt").read_text()=="changed fixture 29"; Path("result.txt").write_text("verified output 43")'`, 3);
    expect(python).toMatchObject({ exitCode: 0, timedOut: false });
    const retained = await session.write('input.txt', 'verified after unchanged command', write.version);
    expect(await session.exec("printf 'command changed input' > input.txt", 3)).toMatchObject({ exitCode: 0 });
    await expect(session.write('input.txt', 'stale overwrite', retained.version)).rejects.toMatchObject({ message: 'execution_version_conflict' });
    expect(await session.read('input.txt')).toMatchObject({ text: 'command changed input' });
    const timed = await session.exec('sleep 5', 0.1);
    expect(timed.timedOut).toBe(true);
    expect(timed.exitCode).not.toBe(0);
    const detached = await session.exec(`setsid sh -c 'sleep .5; printf late > late.txt' & printf settled > marker.txt`, 3);
    expect(detached.exitCode).toBe(0);
    const nonzero = await session.exec(`sleep 1; test ! -e late.txt || exit 90; node -e 'process.stderr.write("expected failure 7\\n");process.exit(7)'`, 3);
    expect(nonzero).toMatchObject({ exitCode: 7, timedOut: false, output: 'expected failure 7\n', truncated: false });
    expect(await session.read('result.txt')).toMatchObject({ text: 'verified output 43' });
    const closed = await session.close();
    expect(closed, closed.error).toMatchObject({ status: 'completed', stop: 'stopped' });
    const result = closed.artifact!.files.find(row => row.path === 'result.txt')!;
    expect(await readFile(join(closed.artifact!.storagePath, result.object), 'utf8')).toBe('verified output 43');
    expect(closed.artifact!.commands.map(row => row.exitCode)).toEqual([0, 0, timed.exitCode, 0, 7]);
    expect(closed.artifact!.files.some(row => row.path === 'late.txt')).toBe(false);
  } finally { await session.cancel(); }
}, 120_000);

test.runIf(Boolean(realRoot))('real interactive VM cancellation stops active detached workloads without a candidate', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'interactive-vm-cancel-')); roots.push(storage);
  const session = await startInteractiveSession(nativeOptions(storage));
  const pending = session.exec(`setsid sh -c 'while :; do echo tick >> busy.txt; sleep .1; done' & sleep 25`, 30);
  const rejected = expect(pending).rejects.toThrow();
  await new Promise(resolve => setTimeout(resolve, 300));
  const result = await session.cancel();
  await rejected;
  expect(result, result.error).toMatchObject({ status: 'cancelled', stop: 'stopped' });
  expect(result.artifact).toBeUndefined();
  expect((await readdir(result.storagePath)).some(name => name.startsWith('candidate-'))).toBe(false);
}, 120_000);

test.runIf(Boolean(realRoot))('real interactive VM cancel after exec receives trusted stop without publishing a candidate', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'interactive-vm-idle-cancel-')); roots.push(storage);
  const session = await startInteractiveSession(nativeOptions(storage));
  try {
    expect(await session.exec(`node -e 'console.log(42)'`, 3)).toMatchObject({ exitCode: 0, output: '42\n' });
    const cancelled = await session.cancel();
    const receipt = JSON.parse(await readFile(join(cancelled.storagePath, 'receipt.json'), 'utf8'));
    console.info('interactive cancel-after-exec', { stop: cancelled.stop, helperExit: receipt.helperExit });
    expect(cancelled).toMatchObject({ status: 'cancelled', stop: 'stopped' });
    expect(receipt.helperExit).toEqual({ code: 130, signal: null });
    expect(cancelled.artifact).toBeUndefined();
    expect((await readdir(cancelled.storagePath)).some(name => name.startsWith('candidate-'))).toBe(false);
  } finally { await session.cancel(); }
}, 120_000);

test.runIf(Boolean(realRoot))('real interactive VM type-checks TypeScript and runs its emitted JavaScript offline', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'interactive-ts-')); roots.push(storage);
  const session = await startInteractiveSession(nativeOptions(storage));
  try {
    await session.write('total.ts', 'const total: number = "wrong";\nconsole.log(total);\n', null);
    const invalid = await session.exec('tsc total.ts --strict --target ES2020 --outDir dist --noEmitOnError', 20);
    expect(invalid.exitCode).not.toBe(0);
    expect(invalid.output).toContain('not assignable to type');
    const source = await session.read('total.ts');
    await session.write('total.ts', 'const total = (values: number[]): number => values.reduce((sum, value) => sum + value, 0);\nconsole.log(JSON.stringify([total([2, 3, 5]), total([])]));\n', source.version);
    const valid = await session.exec('tsc total.ts --strict --target ES2020 --outDir dist --noEmitOnError && node dist/total.js > result.json', 20);
    expect(valid, valid.output).toMatchObject({ exitCode: 0, timedOut: false });
    expect(JSON.parse((await session.read('result.json')).text)).toEqual([10, 0]);
    const closed = await session.close();
    expect(closed, closed.error).toMatchObject({ status: 'completed', stop: 'stopped' });
    const file = closed.artifact!.files.find(row => row.path === 'result.json')!;
    expect(JSON.parse(await readFile(join(closed.artifact!.storagePath, file.object), 'utf8'))).toEqual([10, 0]);
  } finally { await session.cancel(); }
}, 120_000);

test.runIf(Boolean(realRoot))('real interactive VM stdin EOF is cancellation and never completes an export', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'interactive-vm-eof-')); roots.push(storage);
  const options = nativeOptions(storage);
  const runId = randomUUID(); const generation = randomUUID();
  const child = spawn(options.executable, ['--interactive', '--runtime-root', options.runtimeRoot, '--kernel', options.kernel, '--supervisor', options.supervisor], {
    stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
  });
  let output = ''; let diagnostic = ''; let ended = false;
  const startedAt = performance.now();
  let readyAt: number | undefined;
  let watchdogTriggered: 'startup' | 'stop' | undefined;
  let stopWatchdog: ReturnType<typeof setTimeout> | undefined;
  let forced: ReturnType<typeof setTimeout> | undefined;
  function timeout(phase: 'startup' | 'stop') {
    watchdogTriggered = phase;
    child.kill('SIGTERM');
    forced = setTimeout(() => child.kill('SIGKILL'), 5000);
  }
  const startupWatchdog = setTimeout(() => timeout('startup'), 60_000);
  child.stdout.on('data', (data: Buffer) => {
    output += data.toString('utf8');
    if (!ended && output.includes('"kind":"ready"')) {
      ended = true; readyAt = performance.now(); clearTimeout(startupWatchdog);
      stopWatchdog = setTimeout(() => timeout('stop'), 30_000);
      child.stdin.end();
    }
  });
  child.stderr.on('data', (data: Buffer) => { diagnostic += data.toString('utf8'); });
  try {
    child.stdin.write(JSON.stringify({ version: 1, mode: 'interactive', runId, generation, files: [] }) + '\n');
    const code = await new Promise<number | null>((done, reject) => { child.once('error', reject); child.once('close', done); });
    const closedAt = performance.now();
    console.info('interactive EOF timing', { startupMs: readyAt === undefined ? null : Math.round(readyAt - startedAt), stopMs: readyAt === undefined ? null : Math.round(closedAt - readyAt), watchdog: watchdogTriggered ?? null });
    expect(code).not.toBe(0);
    expect(output).not.toContain('"kind":"exportEnd"');
    const receipt = diagnostic.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }).find(row => row.kind === 'hostStop');
    expect(ended, diagnostic).toBe(true);
    expect(watchdogTriggered, diagnostic).toBeUndefined();
    expect(receipt, diagnostic).toMatchObject({ runId, generation, state: 'stopped' });
  } finally { clearTimeout(startupWatchdog); if (stopWatchdog) clearTimeout(stopWatchdog); if (forced) clearTimeout(forced); if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); }
}, 120_000);


test('search is one native operation and forwards bounded pagination without granting a write version', async () => {
  const options = await fixture();
  const session = await startInteractiveSession(options);
  expect(await session.search('.', 'acceptance', 20, 2)).toEqual({ matches: [{ path: 'input.txt', line: 1, text: 'acceptance input 17' }], truncated: false, nextOffset: 21 });
  const calls = (await readFile(join(options.storage, 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ operation: 'search', path: '.', query: 'acceptance', offset: 20, limit: 2 });
  const { createHash } = await import('node:crypto');
  await expect(session.write('input.txt', 'replacement', createHash('sha256').update('acceptance input 17').digest('hex'))).rejects.toThrow('execution_read_required');
  await session.cancel();
});

test('invalid search inputs are rejected before dispatch and leave the owner readable', async () => {
  const options = await fixture();
  const session = await startInteractiveSession(options);
  await expect(session.search('../escape', 'needle')).rejects.toThrow('execution_invalid_path');
  for (const [query, offset, limit] of [['', 0, 1], ['needle', -1, 1], ['needle', 0, 201]] as const) {
    await expect(session.search('.', query, offset, limit)).rejects.toThrow('execution_invalid_search');
  }
  expect(await session.read('input.txt')).toMatchObject({ text: 'acceptance input 17' });
  expect((await readFile(join(options.storage, 'calls.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1);
  await session.cancel();
});

test.each(['search-escape', 'search-scope', 'search-line', 'search-text', 'search-count', 'search-cursor', 'search-truncated'])('invalid search replies fail closed: %s', async mode => {
  const session = await startInteractiveSession(await fixture(mode));
  await expect(session.search('input.txt', 'acceptance', 0, 2)).rejects.toThrow();
  await expect(session.read('input.txt')).rejects.toThrow('execution_session_closed');
  expect(await session.close()).toMatchObject({ status: 'failed', stop: 'stopped' });
});


test.runIf(Boolean(realRoot))('parent and child VMs run independently while template stays immutable', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'interactive-two-vms-')); roots.push(storage);
  const base = nativeOptions(storage);
  const before = await readFile(join(base.runtimeRoot, 'state.json'), 'utf8');
  const parent = await startInteractiveSession({ ...base, slotId: 'slot-0' });
  let child: Awaited<ReturnType<typeof startInteractiveSession>> | undefined;
  try {
    expect(await parent.exec('printf parent > parent.txt; printf cache > /tmp/parent-cache', 3)).toMatchObject({ exitCode: 0 });
    child = await startInteractiveSession({ ...base, slotId: 'slot-1' });
    expect(await child.exec('test ! -e parent.txt && test ! -e /tmp/parent-cache && printf child > child.txt', 3)).toMatchObject({ exitCode: 0 });
    expect(await parent.exec('test ! -e child.txt && test "$(cat /tmp/parent-cache)" = cache', 3)).toMatchObject({ exitCode: 0 });
    expect(await child.cancel()).toMatchObject({ stop: 'stopped' });
    expect(await parent.exec('test "$(cat parent.txt)" = parent', 3)).toMatchObject({ exitCode: 0 });
    expect(await readFile(join(base.runtimeRoot, 'state.json'), 'utf8')).toBe(before);
    expect(await parent.close()).toMatchObject({ status: 'completed', stop: 'stopped' });
  } finally { await child?.cancel(); await parent.cancel(); }
}, 180_000);

test.runIf(Boolean(realRoot))('live parent integrates an independent child tree and continues testing in the same VM', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'interactive-merge-vms-')); roots.push(storage);
  const options = nativeOptions(storage);
  const parent = await startInteractiveSession({ ...options, slotId: 'slot-0' });
  let child: Awaited<ReturnType<typeof startInteractiveSession>> | undefined;
  try {
    expect(await parent.exec('mkdir empty; printf "#!/bin/sh\nprintf original" > run.sh; chmod 750 run.sh; printf retained > /tmp/parent-state', 3)).toMatchObject({ exitCode: 0 });
    const base = await parent.checkpoint();
    child = await startInteractiveSession({ ...options, slotId: 'slot-1', request: {
      files: base.entries.filter(row => row.kind === 'file').map(row => ({ path: row.path, contentBase64: row.contentBase64! })), workspaceTree: base,
    } });
    expect((await child.checkpoint()).digest).toBe(base.digest);
    expect(await child.exec('test -d empty && ./run.sh; printf child > input.txt; printf added > child.txt', 3)).toMatchObject({ exitCode: 0, output: 'original' });
    const result = await child.checkpoint();
    expect(await child.close()).toMatchObject({ status: 'completed', stop: 'stopped' });
    expect(await parent.exec('printf independent > parent.txt', 3)).toMatchObject({ exitCode: 0 });
    const current = await parent.checkpoint();
    const merged = mergeWorkspaceCheckpoints(base, result, current);
    expect(await parent.integrate(current, merged)).toMatchObject({ outcome: 'committed', revision: current.revision + 1 });
    expect(await parent.exec('test "$(cat input.txt)" = child && test "$(cat child.txt)" = added && test "$(cat parent.txt)" = independent && test "$(cat /tmp/parent-state)" = retained && test -d empty && ./run.sh', 3)).toMatchObject({ exitCode: 0, output: 'original' });
    // Repeating an old proposal must not mutate the now-current parent.
    await expect(parent.integrate(current, merged)).rejects.toThrow('execution_version_conflict');
    const after = await parent.checkpoint();
    expect(after.digest).toBe(merged.digest);
    const forbidden = { path: 'package.json', kind: 'file' as const, mode: 0o600, bytes: 2, sha256: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a', contentBase64: 'e30=' };
    const entries = [...after.entries, forbidden];
    await expect(parent.integrate(after, { revision: after.revision, entries, digest: workspaceDigest(entries) })).rejects.toThrow('execution_dependency_manifest_changed');
    expect((await parent.checkpoint()).digest).toBe(after.digest);
    expect(await parent.close()).toMatchObject({ status: 'completed', stop: 'stopped' });
  } finally { await child?.cancel(); await parent.cancel(); }
}, 180_000);

test.runIf(Boolean(realRoot))('v2 checkpoints share immutable content while two child VMs integrate independent changes', async () => {
  const { WorkspaceContentStore } = await import('./workspace-content-store.js');
  const { createWorkspaceManifest, checkpointWorkspaceSource } = await import('./workspace-transfer.js');
  const storage = await mkdtemp(join(tmpdir(), 'workspace-content-vms-')); roots.push(storage);
  const store = new WorkspaceContentStore(storage);
  const data = new Map<string, Buffer>([['left.txt', Buffer.from('old left')], ['right.txt', Buffer.from('old right')],
    ['check.sh', Buffer.from('#!/bin/sh\nprintf verified')], ['image.bin', Buffer.alloc(1024 * 1024, 0x80)]]);
  const manifest = createWorkspaceManifest([{ path: 'empty', kind: 'directory', mode: 0o750, bytes: 0 }, ...[...data].map(([path, value]) => ({
    path, kind: 'file' as const, mode: path === 'check.sh' ? 0o750 : 0o644, bytes: value.length, sha256: createHash('sha256').update(value).digest('hex'),
  }))]);
  const options = { ...nativeOptions(storage), contentStore: store };
  const parent = await startInteractiveSession({ ...options, slotId: 'slot-0', request: { files: [], workspaceSource: {
    manifest, async *read(index) { const value = data.get(manifest.entries[index]!.path)!; for (let offset = 0; offset < value.length; offset += 65536) yield value.subarray(offset, offset + 65536); },
  } } });
  const children: Awaited<ReturnType<typeof startInteractiveSession>>[] = [];
  try {
    const base = await parent.checkpoint();
    expect(JSON.stringify(base)).not.toContain('contentBase64');
    const objectCount = (await readdir(join(storage, 'workspace-content/objects'))).length;
    expect((await parent.checkpoint()).digest).toBe(base.digest);
    expect((await readdir(join(storage, 'workspace-content/objects'))).length).toBe(objectCount);
    for (const slotId of ['slot-1', 'slot-2']) children.push(await startInteractiveSession({ ...options, slotId,
      request: { files: [], workspaceSource: checkpointWorkspaceSource(base) } }));
    const [left, right] = children;
    expect(await left!.exec('printf child-left > left.txt', 3)).toMatchObject({ exitCode: 0 });
    expect(await right!.exec('test "$(cat left.txt)" = "old left" && printf child-right > right.txt', 3)).toMatchObject({ exitCode: 0 });
    const leftTree = await left!.checkpoint(), rightTree = await right!.checkpoint();
    expect(await left!.close()).toMatchObject({ status: 'completed', stop: 'stopped' });
    expect(await right!.close()).toMatchObject({ status: 'completed', stop: 'stopped' });
    expect(await parent.exec('test "$(cat left.txt)" = "old left" && printf parent > parent.txt', 3)).toMatchObject({ exitCode: 0 });
    let current = await parent.checkpoint();
    const leftMerged = mergeWorkspaceCheckpoints(base, leftTree, current);
    expect(await parent.integrate(current, leftMerged)).toMatchObject({ outcome: 'committed' });
    current = await parent.checkpoint();
    const both = mergeWorkspaceCheckpoints(base, rightTree, current);
    expect(await parent.integrate(current, both)).toMatchObject({ outcome: 'committed' });
    expect(() => mergeWorkspaceCheckpoints(base, leftTree, both)).toThrow('execution_version_conflict');
    expect(await parent.exec('test "$(cat left.txt)" = child-left && test "$(cat right.txt)" = child-right && test "$(cat parent.txt)" = parent && test -d empty && ./check.sh && python3 -c "from pathlib import Path; assert Path(\'image.bin\').read_bytes()==bytes([128])*1048576"', 5)).toMatchObject({ exitCode: 0, output: 'verified' });
    const final = await parent.close();
    expect(final, final.error).toMatchObject({ status: 'completed', stop: 'stopped' });
    const metadata = JSON.parse(await readFile(join(final.artifact!.storagePath, 'manifest.json'), 'utf8'));
    expect(metadata.workspace.entries).toContainEqual({ path: 'empty', kind: 'directory', mode: 0o750, bytes: 0 });
    expect(metadata.workspace.entries.find((row: { path: string }) => row.path === 'check.sh').mode).toBe(0o750);
    expect(metadata.contentReference.owner.kind).toBe('candidate');
    expect((await readdir(join(storage, 'workspace-content/objects'))).length).toBe(objectCount + 3);
    const image = final.artifact!.files.find(row => row.path === 'image.bin')!;
    expect(await readFile(join(final.artifact!.storagePath, image.object))).toEqual(data.get('image.bin'));
  } finally { for (const child of children) await child.cancel(); await parent.cancel(); }
}, 180_000);

test.runIf(Boolean(realRoot))('paged Coding tools read and search generated large files in a real VM without widening source limits', async () => {
  const { mkdir } = await import('node:fs/promises');
  const { CodingWorkspaceHost } = await import('../coding/workspace-host.js');
  const { openCodingExecution } = await import('../coding/execution-task.js');
  const { createToolRuntime } = await import('../../worker/tools/tool-runtime.js');
  const { FakeAuditSink } = await import('@deepfield/base/tools/runtime');
  const storage = await mkdtemp(join(tmpdir(), 'workspace-pager-vm-')); roots.push(storage);
  const source = join(storage, 'source'), privateRoot = join(storage, 'private');
  await mkdir(source); await mkdir(privateRoot); await writeFile(join(source, 'seed.txt'), 'seed');
  const host = new CodingWorkspaceHost(privateRoot, [], () => true);
  await host.choose('conversation', async () => source);
  await host.begin('pager-request', 'conversation', (snapshot, signal) => openCodingExecution({ snapshot, signal, runtime: nativeOptions(privateRoot) }));
  const replies: unknown[] = [];
  const runtime = createToolRuntime({ audit: new FakeAuditSink(), codingHost: { request: async (_method, payload: any) => {
    const result = await host.call(payload.chatRequestId, payload.command, payload.toolCallId); replies.push(result); return { result };
  } } });
  const tools = runtime.createAgentTools({ traceId: 'pager-request', actor: 'main_agent', coding: { chatRequestId: 'pager-request', editable: true } });
  const tool = (name: string) => tools.find(item => item.name === name)!;
  try {
    expect(await host.call('pager-request', { operation: 'exec', command: `python3 -c "from pathlib import Path; Path('large.txt').write_text('€'*700000+'needle\\n'); Path('binary.bin').write_bytes(bytes([0,255])); Path('items').mkdir(); [Path('items',str(i).zfill(3)).write_text('') for i in range(205)]"`, timeoutSeconds: 5 }, 'build-pager-fixture')).toMatchObject({ exitCode: 0 });
    await tool('read').execute('first-page', { path: 'large.txt' });
    const first = replies.at(-1) as import('@deepfield/base/execution').ExecutionReadPage;
    expect(first.kind).toBe('text'); if (first.kind !== 'text') throw new Error('text expected');
    expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(51200); expect(first.fragment).toBe(true);
    expect(first.version).toBe(createHash('sha256').update('€'.repeat(700000) + 'needle\n').digest('hex'));
    await tool('read').execute('second-page', { path: 'large.txt', cursor: first.nextCursor! });
    const second = replies.at(-1) as typeof first; expect(second.startByte).toBe(first.endByte);
    await tool('search_files').execute('search-tail', { path: 'large.txt', query: 'needle', limit: 1 });
    const found = replies.at(-1) as import('@deepfield/base/execution').ExecutionSearchPage;
    expect(found.matches[0]?.byteOffset).toBe(2100000); expect(found.hashedBytes).toBe(2100007);
    await tool('read').execute('read-hit', { path: 'large.txt', cursor: found.matches[0]!.readCursor! });
    expect(replies.at(-1)).toMatchObject({ kind: 'text', text: expect.stringContaining('needle') });
    const binary = await tool('read').execute('binary-header', { path: 'binary.bin' });
    expect(JSON.parse((binary.content[0] as { text: string }).text)).toMatchObject({ kind: 'binary', bytes: 2 });
    await tool('list_files').execute('list-first', { path: 'items', limit: 200 });
    const listing = replies.at(-1) as import('@deepfield/base/execution').ExecutionListPage;
    expect(listing.entries).toHaveLength(200);
    await tool('list_files').execute('list-tail', { path: 'items', cursor: listing.nextCursor! });
    expect(replies.at(-1)).toMatchObject({ complete: true, entries: expect.any(Array) });
    expect((replies.at(-1) as typeof listing).entries).toHaveLength(5);
    expect(await host.call('pager-request', { operation: 'exec', command: `python3 -c "f=open('large.txt','r+b'); f.write(b'XYZ')"`, timeoutSeconds: 3 }, 'change-version')).toMatchObject({ exitCode: 0 });
    await expect(host.call('pager-request', { operation: 'read_page', path: 'large.txt', cursor: first.nextCursor! }, 'stale-page')).rejects.toThrow('execution_version_conflict');
    const measured = await host.call('pager-request', { operation: 'exec', timeoutSeconds: 3, command: `python3 - <<'PY'\nimport os,json\np=os.getppid(); peak=None\nfor _ in range(8):\n d=dict(line.split(':',1) for line in open('/proc/%s/status'%p) if ':' in line)\n if d.get('Name','').strip().startswith('python') and d.get('Uid','').split()[0]=='0':\n  peak=int(d['VmHWM'].split()[0]); break\n p=int(d.get('PPid','0'));\n if p<=0: break\nprint(json.dumps({'supervisorPeakKiB':peak,'guestMemTotalKiB':int(open('/proc/meminfo').readline().split()[1])}))\nPY` }, 'measure-pager') as { output: string };
    const metrics = JSON.parse(measured.output); console.info('paging VM metrics', metrics);
    expect(metrics.supervisorPeakKiB).toBeGreaterThan(0);
  } finally { host.cancel('pager-request'); await host.end('pager-request'); runtime.releaseTrace('pager-request'); }
}, 120_000);


test('legacy file listing preserves link target without terminating the session', async () => {
  const session = await startInteractiveSession(await fixture('list-links'));
  try {
    expect(await session.list('.')).toContainEqual({ path: 'alias', kind: 'symlink', bytes: 0, target: 'input.txt' });
    expect(await session.read('input.txt')).toMatchObject({ text: 'acceptance input 17' });
    expect(await session.close()).toMatchObject({ status: 'completed', stop: 'stopped' });
  } finally { await session.cancel(); }
});

test.runIf(Boolean(realRoot))('final delivery projects new runtime links while preserving new source and confirmed writeback', async () => {
  const { mkdir, lstat } = await import('node:fs/promises');
  const { prepareWorkspaceSnapshot } = await import('../coding/workspace-snapshot.js');
  const { openCodingExecution } = await import('../coding/execution-task.js');
  const { buildCodingChangeSet } = await import('../coding/change-set.js');
  const { applyFrozenCodingChanges } = await import('../coding/apply.js');
  const storage = await mkdtemp(join(tmpdir(), 'final-delivery-vm-')); roots.push(storage);
  const source = join(storage, 'source'), privateRoot = join(storage, 'private');
  await mkdir(source); await mkdir(privateRoot); await writeFile(join(source, 'calc.py'), 'before');
  const snapshot = await prepareWorkspaceSnapshot({ source, storage: privateRoot, forbiddenRoots: [] });
  const task = await openCodingExecution({ snapshot, signal: new AbortController().signal, runtime: nativeOptions(privateRoot) });
  try {
    expect(await task.exec('test-outputs', `python3 -c "from pathlib import Path; Path('calc.py').write_text('after'); Path('new.py').write_text('new source'); Path('absolute').symlink_to('/private/must-not-be-read'); Path('dangling').symlink_to('missing'); Path('.pytest_cache').mkdir(); Path('.pytest_cache/state').write_text('cache')"`, 5)).toMatchObject({ exitCode: 0 });
    await expect(task.checkpoint()).rejects.toMatchObject({ name: 'ExecutionRejectedError', message: 'execution_unsafe_workspace_entry' });
    await task.close();
    const terminal = task.terminal!;
    expect(terminal, terminal.error).toMatchObject({ status: 'completed', stop: 'stopped' });
    const review = await buildCodingChangeSet(snapshot, terminal);
    expect(review.changes.map(row => [row.path, row.after])).toEqual([['calc.py', 'after'], ['new.py', 'new source']]);
    expect(review.excluded).toEqual([{ path: 'absolute', reason: 'unsupported_symlink' }, { path: 'dangling', reason: 'unsupported_symlink' }, { path: '.pytest_cache/state', reason: 'generated_cache' }]);
    expect(terminal.artifact!.workspace!.entries.some(row => row.path === 'absolute' || row.path === 'dangling')).toBe(false);
    const manifest = JSON.parse(await readFile(join(terminal.artifact!.storagePath, 'manifest.json'), 'utf8'));
    expect(manifest.delivery).toEqual(terminal.artifact!.delivery);
    expect(await readFile(join(source, 'calc.py'), 'utf8')).toBe('before');
    await expect(lstat(join(source, 'new.py'))).rejects.toMatchObject({ code: 'ENOENT' });
    if (process.env.DEEPFIELD_APPLY_HELPER) {
      expect((await applyFrozenCodingChanges({ helperPath: process.env.DEEPFIELD_APPLY_HELPER, storage: privateRoot, snapshot, changeSet: review, operationId: randomUUID() })).status).toBe('applied');
      expect(await readFile(join(source, 'calc.py'), 'utf8')).toBe('after');
      expect(await readFile(join(source, 'new.py'), 'utf8')).toBe('new source');
      for (const path of ['absolute', 'dangling', '.pytest_cache']) await expect(lstat(join(source, path))).rejects.toMatchObject({ code: 'ENOENT' });
    }
  } finally { await task.cancel(); }
}, 120_000);

test('streamed checkpoint rejection keeps the session available for final delivery', async () => {
  const { createWorkspaceManifest } = await import('./workspace-transfer.js');
  const storage = await mkdtemp(join(tmpdir(), 'checkpoint-rejection-')); roots.push(storage);
  const executable = join(storage, 'helper');
  // Exercise the real Python import, strict checkpoint, final projection and
  // transport on host pipes. Only VM/cgroup stop ownership is supplied here.
  await writeFile(executable, `#!/usr/bin/env python3
import importlib.util,json,sys
from pathlib import Path
spec=importlib.util.spec_from_file_location('guest',${JSON.stringify(resolve('apps/desktop/native/execution/guest-supervisor.py'))})
guest=importlib.util.module_from_spec(spec)
spec.loader.exec_module(guest)
request=json.loads(sys.stdin.buffer.readline())
guest.identity.update(runId=request['runId'],generation=request['generation'])
guest.WORK=Path(${JSON.stringify(join(storage, 'work'))})
guest.OBJECTS=Path(${JSON.stringify(join(storage, 'objects'))})
guest.stop_group=lambda group:None
guest.receive_workspace(sys.stdin.buffer)
(guest.WORK/'source.py').write_text('after')
(guest.WORK/'output').symlink_to('/private/never-read')
guest.emit('ready')
operation,revision=guest.interactive(sys.stdin.buffer,streamed=True)
guest.emit('quiescent')
tree,receipt=guest.final_delivery_checkpoint(revision,operation)
guest.send_delivery_receipt(receipt)
guest.send_workspace(sys.stdin.buffer,tree,operation)
guest.emit('exportEnd')
print(json.dumps(dict(kind='hostStop',state='stopped',**guest.identity)),file=sys.stderr,flush=True)
`);
  await chmod(executable, 0o700);
  const data = Buffer.from('before');
  const manifest = createWorkspaceManifest([{ path: 'source.py', kind: 'file', bytes: data.length, mode: 0o644, sha256: createHash('sha256').update(data).digest('hex') }]);
  const session = await startInteractiveSession({ storage, executable, runtimeRoot: storage, kernel: 'unused', supervisor: 'unused', request: { files: [], workspaceSource: { manifest, async *read() { yield data; } } } });
  try {
    await expect(session.checkpoint()).rejects.toMatchObject({ name: 'ExecutionRejectedError', message: 'execution_unsafe_workspace_entry' });
    const terminal = await session.close();
    expect(terminal, terminal.error).toMatchObject({ status: 'completed', stop: 'stopped' });
    expect(terminal.artifact!.delivery!.entries).toContainEqual({ path: 'output', kind: 'symlink', bytes: 0, target: '/private/never-read', mode: 0o777 });
    expect(terminal.artifact!.files.map(row => row.path)).toEqual(['source.py']);
    expect(await readFile(join(terminal.artifact!.storagePath, terminal.artifact!.files[0]!.object), 'utf8')).toBe('after');
  } finally { await session.cancel(); }
});

test('streamed checkpoint rejects an identity-valid successful inline reply without a transfer', async () => {
  const { createWorkspaceManifest } = await import('./workspace-transfer.js');
  const storage = await mkdtemp(join(tmpdir(), 'checkpoint-inline-reply-')); roots.push(storage);
  const executable = join(storage, 'helper');
  await writeFile(executable, `#!/usr/bin/env python3
import importlib.util,json,signal,sys
from pathlib import Path
spec=importlib.util.spec_from_file_location('guest',${JSON.stringify(resolve('apps/desktop/native/execution/guest-supervisor.py'))})
guest=importlib.util.module_from_spec(spec)
spec.loader.exec_module(guest)
request=json.loads(sys.stdin.buffer.readline())
guest.identity.update(runId=request['runId'],generation=request['generation'])
def stop(*args):
 print(json.dumps(dict(kind='hostStop',state='stopped',**guest.identity)),file=sys.stderr,flush=True)
 sys.exit(0)
signal.signal(signal.SIGTERM,stop)
guest.WORK=Path(${JSON.stringify(join(storage, 'work'))})
guest.OBJECTS=Path(${JSON.stringify(join(storage, 'objects'))})
guest.receive_workspace(sys.stdin.buffer)
checkpoint=guest.workspace_checkpoint(0)
guest.emit('ready')
operation=json.loads(sys.stdin.buffer.readline())
# All operation identity fields and the inline checkpoint are valid. A
# streaming session must still require its authorized workspace transfer.
guest.emit('operation',version=1,sequence=operation['sequence'],operationId=operation['operationId'],ok=True,result=checkpoint)
for line in sys.stdin.buffer:
 pass
stop()
`);
  await chmod(executable, 0o700);
  const data = Buffer.from('before');
  const manifest = createWorkspaceManifest([{ path: 'source.py', kind: 'file', bytes: data.length, mode: 0o644, sha256: createHash('sha256').update(data).digest('hex') }]);
  const session = await startInteractiveSession({ storage, executable, runtimeRoot: storage, kernel: 'unused', supervisor: 'unused', request: { files: [], workspaceSource: { manifest, async *read() { yield data; } } } });
  try {
    await expect(session.checkpoint()).rejects.toThrow('execution_checkpoint_transfer_missing');
    expect(await session.close()).toMatchObject({ status: 'failed', stop: 'stopped', error: 'execution_checkpoint_transfer_missing' });
    expect((await session.close()).artifact).toBeUndefined();
  } finally { await session.cancel(); }
});

test.runIf(Boolean(realRoot))('real execution retains prior reads across checks and still enforces content CAS and path types', async () => {
  const { mkdir } = await import('node:fs/promises');
  const { prepareWorkspaceSnapshot } = await import('../coding/workspace-snapshot.js');
  const { openCodingExecution } = await import('../coding/execution-task.js');
  const storage = await mkdtemp(join(tmpdir(), 'retained-read-vm-')); roots.push(storage);
  const source = join(storage, 'source'), privateRoot = join(storage, 'private');
  await mkdir(source); await mkdir(privateRoot);
  await writeFile(join(source, 'calc.py'), 'def answer():\n    return 1\n');
  await writeFile(join(source, 'keep.txt'), 'unchanged\n');
  const snapshot = await prepareWorkspaceSnapshot({ source, storage: privateRoot, forbiddenRoots: [] });
  const task = await openCodingExecution({ snapshot, signal: new AbortController().signal, runtime: nativeOptions(privateRoot) });
  try {
    let version = (await task.read('calc.py')).version;
    for (const [id, command, timeout, expected] of [
      ['no-change', 'true', 3, { exitCode: 0, timedOut: false }],
      ['failed-check', 'exit 7', 3, { exitCode: 7, timedOut: false }],
      ['stopped-timeout', 'sleep 5', 0.1, { timedOut: true }],
    ] as const) {
      expect(await task.exec(id, command, timeout)).toMatchObject(expected);
      const written = await task.write(`write-${id}`, 'calc.py', `verified after ${id}`, version);
      if (!('version' in written)) throw new Error('expected write version');
      version = written.version;
    }
    expect(await task.exec('change-content', 'printf command-change > calc.py', 3)).toMatchObject({ exitCode: 0 });
    await expect(task.write('stale-content', 'calc.py', 'must not overwrite', version)).rejects.toMatchObject({ message: 'execution_version_conflict' });
    const actual = await task.read('calc.py');
    expect(actual.text).toBe('command-change');
    expect(await task.exec('create-unread', 'printf command-created > generated.txt', 3)).toMatchObject({ exitCode: 0 });
    await expect(task.write('blind-created', 'generated.txt', 'must not overwrite', null)).rejects.toMatchObject({ message: 'execution_version_conflict' });
    expect((await task.read('generated.txt')).text).toBe('command-created');
    expect(await task.exec('replace-with-link', 'rm calc.py && ln -s keep.txt calc.py', 3)).toMatchObject({ exitCode: 0 });
    await expect(task.write('reject-link', 'calc.py', 'must not follow target', actual.version)).rejects.toMatchObject({ message: 'execution_unsafe_workspace_entry' });
    expect(await task.exec('verify-link-target', 'test -L calc.py && test "$(cat keep.txt)" = unchanged', 3)).toMatchObject({ exitCode: 0 });
    expect(await readFile(join(source, 'calc.py'), 'utf8')).toBe('def answer():\n    return 1\n');
    expect(await readFile(join(source, 'keep.txt'), 'utf8')).toBe('unchanged\n');
  } finally { await task.cancel(); }
  expect(task.terminal).toMatchObject({ status: 'cancelled', stop: 'stopped' });
}, 120_000);
