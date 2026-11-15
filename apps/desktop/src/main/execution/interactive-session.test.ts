import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { ExecutionRejectedError } from '@deepfield/base/execution';
import { tmpdir } from 'node:os';
import { afterEach, expect, test, vi } from 'vitest';
import * as filesystem from 'node:fs/promises';
import { startInteractiveSession } from './interactive-session.js';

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
let r; const files=new Map();
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const emit=(kind,values={})=>process.stdout.write(JSON.stringify({runId:r.runId,generation:r.generation,kind,...values})+'\\n');
const stopped=()=>{if(mode!=='no-stop'&&mode!=='cancel-output-no-stop')process.stderr.write(JSON.stringify({kind:'hostStop',runId:r.runId,generation:r.generation,state:'stopped'})+'\\n');};
process.on('SIGTERM',()=>{
if(mode.startsWith('cancel-output')){process.stdout.write('x'.repeat(256*1024),error=>{if(error)process.exit(1);stopped();process.exit(130)});return;}
stopped();process.exit(130)
});
readline.createInterface({input:process.stdin}).on('line',line=>{
const v=JSON.parse(line);
if(!r){r=v;for(const f of r.files)files.set(f.path,Buffer.from(f.contentBase64,'base64'));emit('ready');return;}
fs.appendFileSync(${JSON.stringify(join(storage, 'calls.jsonl'))},JSON.stringify(v)+'\\n');
if(v.operation==='close'){
emit('quiescent'); const rows=[...files].map(([path,b])=>({path,type:'file',bytes:b.length,sha256:hash(b)}));emit('manifest',{files:rows});
[...files.values()].forEach((b,index)=>{emit('data',{index,data:b.toString('base64')});emit('fileEnd',{index});});emit('exportEnd');stopped();process.exit(0);return;
}
if(v.operation==='exec'&&v.command==='stall')return;
let result;
if(v.operation==='read'){const b=mode==='quoted-limit'?Buffer.alloc(1024*1024,34):mode==='escaped-limit'?Buffer.alloc(1024*1024,1):mode==='escaped-over-limit'?Buffer.alloc(1024*1024+1,1):files.get(v.path);result={text:b.toString('utf8'),version:hash(b)};}
if(v.operation==='list')result=[...files].map(([path,b])=>({path,kind:'file',bytes:b.length}));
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

if(v.operation==='write'&&mode!=='reject-write'){const b=Buffer.from(v.contentBase64,'base64');files.set(v.path,b);result={version:hash(b)};}
if(v.operation==='exec')result={version:1,index:0,exitCode:7,timedOut:false,output:'fixture assertion failed\\n',truncated:false,outputBytes:25,retainedBytes:25};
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

test('host requires a fresh read version after a command and rejects unsafe or oversized input before dispatch', async () => {
  const options = await fixture();
  const session = await startInteractiveSession(options);
  const read = await session.read('input.txt');
  await session.exec('true', 1);
  await expect(session.write('input.txt', 'unsafe overwrite', read.version)).rejects.toThrow('execution_read_required');
  await expect(session.read('../outside')).rejects.toThrow('execution_invalid_path');
  await expect(session.write('huge', 'x'.repeat(1024 * 1024 + 1), null)).rejects.toThrow('execution_file_limit');
  expect((await readFile(join(options.storage, 'calls.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(2);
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

test.runIf(Boolean(realRoot))('real interactive VM keeps one task across edits, commands and bounded export', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'interactive-vm-')); roots.push(storage);
  const session = await startInteractiveSession(nativeOptions(storage));
  try {
    const original = await session.read('input.txt');
    expect(original.text).toBe('initial fixture 17');
    const write = await session.write('input.txt', 'changed fixture 29', original.version);
    expect(await session.read('input.txt')).toEqual({ text: 'changed fixture 29', version: write.version });
    const python = await session.exec(`python3 -c 'from pathlib import Path; assert Path("input.txt").read_text()=="changed fixture 29"; Path("result.txt").write_text("verified output 43")'`, 3);
    expect(python).toMatchObject({ exitCode: 0, timedOut: false });
    await expect(session.write('input.txt', 'stale overwrite', write.version)).rejects.toBeInstanceOf(ExecutionRejectedError);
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
    expect(closed.artifact!.commands.map(row => row.exitCode)).toEqual([0, timed.exitCode, 0, 7]);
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
