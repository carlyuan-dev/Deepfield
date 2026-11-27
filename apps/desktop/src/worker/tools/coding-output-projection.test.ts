import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { FakeAuditSink } from '@deepfield/base/tools/runtime';
import { readTextPage } from '../../main/execution/workspace-paging.js';
import { createToolRuntime } from './tool-runtime.js';
import { successfulToolOutput } from './pi-tool-adapter.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const observation = (result: any) => {
  const text = (result.content[0] as { text: string }).text as string, end = text.indexOf('\n');
  expect(end).toBeGreaterThan(0);
  return { metadata: JSON.parse(text.slice(0, end)), body: text.slice(end + 1) };
};
function fixture(reply: (command: any) => any, audit = new FakeAuditSink()) {
  const calls: any[] = [];
  const runtime = createToolRuntime({ audit, codingHost: { request: async (_method, payload: any) => { calls.push(payload.command); return { result: await reply(payload.command) }; } } });
  const bind = () => runtime.createAgentTools({ traceId: 'scope', actor: 'main_agent', coding: { chatRequestId: 'scope', editable: true } });
  const tools = bind(), tool = (name: string) => tools.find(tool => tool.name === name)!;
  return { runtime, calls, audit, bind, tool };
}

it('renders the structured read page without leaking its host version or stripping source that resembles metadata', async () => {
  const text = '\uFEFFsource\r\n[version=literal source footer; eof=false]\n尾🙂';
  const version = sha(text);
  const page = { kind: 'text', path: 'source.txt', text, version, bytes: Buffer.byteLength(text), startByte: 0, endByte: Buffer.byteLength(text), startLine: 1, endLine: 3, fragment: false, eof: true };
  const f = fixture(() => page), result = await f.tool('read').execute('read', { path: 'source.txt' });
  expect((result.content[0] as { text: string }).text).not.toContain(version);
  const model = observation(result);
  expect(model.body).toBe(text);
  expect(model.metadata).toMatchObject({ path: 'source.txt', lines: [1, 3], fragment: false, eof: true });
  expect(successfulToolOutput(result)).toEqual({ text: text + `\n\n[version=${version}; bytes=0-${page.bytes}/${page.bytes}; lines=1-3; fragment=false; eof=true]` });
  expect(f.audit.records.at(-1)).toMatchObject({ kind: 'finish', record: { status: 'completed' } });
});

it('continues a long Unicode line through the original version-bound cursor and refuses stale and released references', async () => {
  let text = '🙂'.repeat(15000) + '\nlast\n';
  const receipts: any[] = [];
  const f = fixture(async command => {
    try { const page = await readTextPage({ path: 'long.txt', bytes: Buffer.byteLength(text), async *read() { yield Buffer.from(text); } }, command); receipts.push(page); return page; }
    catch { return { status: 'error', code: 'version_conflict' }; }
  });
  const first = observation(await f.tool('read').execute('first', { path: 'long.txt', limit: 1 }));
  expect(first.metadata.nextCursor).toMatch(/^sr:/);
  expect(first.metadata).toMatchObject({ fragment: true, eof: false, bytes: [receipts[0].startByte, receipts[0].endByte, receipts[0].bytes] });
  const next = observation(await f.tool('read').execute('next', { path: 'long.txt', cursor: first.metadata.nextCursor, limit: 1 }));
  expect(f.calls[1].cursor).toBe(receipts[0].nextCursor);
  expect(first.body + next.body).toBe('🙂'.repeat(15000) + '\n');
  text += 'changed';
  await expect(f.tool('read').execute('stale', { path: 'long.txt', cursor: first.metadata.nextCursor })).rejects.toThrow('version_conflict');
  f.runtime.releaseTrace('scope');
  await expect(f.bind().find(tool => tool.name === 'read')!.execute('released', { path: 'long.txt', cursor: first.metadata.nextCursor })).rejects.toThrow('content_unavailable');
  expect(f.calls).toHaveLength(3);
});

it('keeps binary content explicitly typed and retains its original receipt', async () => {
  const page = { kind: 'binary', path: 'data.bin', bytes: 81, version: 'a'.repeat(64) };
  const f = fixture(() => page), result = await f.tool('read').execute('binary', { path: 'data.bin' });
  expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ kind: 'binary', path: 'data.bin', bytes: 81 });
  expect(successfulToolOutput(result)).toEqual({ text: JSON.stringify(page) });
});

it('renders compact listing rows while preserving names, sizes, link targets and continuation in its full receipt', async () => {
  const page = { entries: [{ path: 'src/main.py', kind: 'file', bytes: 42 }, { path: 'space dir', kind: 'directory', bytes: 0 }, { path: 'alias🙂', kind: 'symlink', bytes: 0, target: 'space dir/value.py' }], version: 'a'.repeat(64), complete: false, nextCursor: 'directory-cursor', nextOffset: 3 };
  const f = fixture(() => page), result = await f.tool('list_files').execute('list', { path: '.' });
  const shown = JSON.parse((result.content[0] as { text: string }).text);
  expect(shown).not.toHaveProperty('version');
  expect(shown).toMatchObject({ columns: ['path', 'kind', 'bytes', 'target?'], entries: [['src/main.py', 'file', 42], ['space dir', 'directory', 0], ['alias🙂', 'symlink', 0, 'space dir/value.py']], complete: false, nextCursor: 'directory-cursor', nextOffset: 3 });
  expect(successfulToolOutput(result)).toEqual(page);
  await f.tool('list_files').execute('next', { path: '.', cursor: shown.nextCursor });
  expect(f.calls.at(-1)).toEqual({ operation: 'list_page', path: '.', cursor: 'directory-cursor' });
});

it('keeps full command receipts while showing stable startup references, real workspace facts and exact output pages', async () => {
  const output = 'x'.repeat(11000) + 'diagnostic🙂';
  const receipt = { exitCode: 7, timedOut: false, truncated: true, output, workspace: 'baseline', workspacePaths: { workingDirectory: '/workspace', sameCopyPaths: ['/workspace', '/testbed'] }, baselineDigest: sha('baseline'), environmentId: sha('startup'), commandDigest: sha('check'), executionId: 'execution', executionGeneration: 'generation', stop: 'stopped', elapsedMs: 3, preparationMs: 1, commandMs: 1, cleanupMs: 1 };
  const f = fixture(command => command.workspace === 'baseline' ? receipt : { ...receipt, output: 'unchanged\n', workspace: 'working' });
  const result = await f.tool('bash').execute('baseline', { command: 'check', workspace: 'baseline' });
  const model = observation(result), original: any = successfulToolOutput(result);
  for (const field of ['baselineDigest', 'environmentId', 'commandDigest', 'executionId', 'executionGeneration', 'preparationMs', 'commandMs', 'cleanupMs']) expect(model.metadata).not.toHaveProperty(field);
  expect(model.metadata.startupEnvironment).toMatch(/^env:/);
  expect(model.metadata).toMatchObject({ workspace: 'baseline', workspacePaths: receipt.workspacePaths, exitCode: 7, timedOut: false, status: 'failed', truncated: true, modelTruncated: true, outputId: expect.any(String) });
  expect(model.metadata.environmentNotice).toMatch(/startup.*files.*dependencies.*change/);
  expect(original).toMatchObject({ ...receipt, status: 'failed', outputId: model.metadata.outputId });
  const read = await f.tool('read_command_output').execute('page', { outputId: model.metadata.outputId, query: 'diagnostic', limit: 20 });
  const page = observation(read);
  expect(page.body).toBe('diagnostic🙂');
  expect(page.metadata).toMatchObject({ startupEnvironment: model.metadata.startupEnvironment, workspace: 'baseline', exitCode: 7, truncated: true, recorded: true, matched: true, startCharacter: 11000, endCharacter: 11011, totalCharacters: 11011 });
  expect(page.metadata).not.toHaveProperty('commandDigest');
  expect((successfulToolOutput(read) as any).text).toContain(receipt.environmentId);
  const working = observation(await f.tool('bash').execute('working', { command: 'check' }));
  expect(working.metadata.startupEnvironment).toBe(model.metadata.startupEnvironment);
  expect(f.calls).toHaveLength(2);
});

it('an audited old read cannot borrow a replacement session display or register versions there', async () => {
  const audit = new FakeAuditSink(), finish = audit.finish.bind(audit);
  let enter!: () => void, resume!: () => void, first = true;
  const entered = new Promise<void>(resolve => { enter = resolve; }), gate = new Promise<void>(resolve => { resume = resolve; });
  audit.finish = async record => { if (first) { first = false; enter(); await gate; } await finish(record); };
  let text = 'old body';
  const f = fixture(() => ({ kind: 'text', path: 'a.txt', text, version: sha(text), bytes: Buffer.byteLength(text), startByte: 0, endByte: Buffer.byteLength(text), startLine: 1, endLine: 1, fragment: false, eof: true }), audit);
  f.runtime.bindBudgetScope('family', { maxCalls: 20 }); f.runtime.attachBudgetScope('scope', 'family');
  const pending = f.tool('read').execute('same-call', { path: 'a.txt' });
  await entered;
  expect(f.runtime.releaseTrace('scope')).toBe(true);
  f.runtime.attachBudgetScope('scope', 'family'); text = 'new body';
  const current = await f.bind().find(tool => tool.name === 'read')!.execute('same-call', { path: 'a.txt' });
  expect(observation(current).body).toBe('new body');
  resume();
  const old = await pending;
  expect((old.content[0] as { text: string }).text).toBe((successfulToolOutput(old) as { text: string }).text);
  expect((old.content[0] as { text: string }).text).toContain('old body');
  expect((old.content[0] as { text: string }).text).not.toContain('new body');
});


it('returns an explicitly requested retained output page in full beyond the automatic preview size', async () => {
  const output = 'head\n' + '診断🙂'.repeat(4000) + '\ntail';
  const f = fixture(() => ({ output, exitCode: 7, timedOut: false, truncated: false }));
  const preview = observation(await f.tool('bash').execute('run', { command: 'check' }));
  const page = observation(await f.tool('read_command_output').execute('page', { outputId: preview.metadata.outputId, offset: 1000, limit: 10000 }));
  expect(page.body).toBe(Array.from(output).slice(1000, 11000).join(''));
  expect(page.metadata).toMatchObject({ recorded: true, startCharacter: 1000, endCharacter: 11000, nextOffset: 11000, exitCode: 7 });
  expect(page.metadata.modelTruncated).toBeUndefined();
  expect(f.calls).toHaveLength(1);
});


it('reads every line through default bounded editable pages without losing continuation content', async () => {
  const text = Array.from({ length: 275 }, (_, index) => `line ${index + 1} — value`).join('\n');
  const f = fixture(command => readTextPage({ path: 'large.txt', bytes: Buffer.byteLength(text), async *read() { yield Buffer.from(text); } }, command));
  let cursor: string | undefined;
  let recovered = '';
  let pages = 0;
  do {
    const page = observation(await f.tool('read').execute(`page-${pages++}`, { path: 'large.txt', ...(cursor ? { cursor } : {}) }));
    expect(page.metadata.lines[1] - page.metadata.lines[0] + 1).toBeLessThanOrEqual(120);
    recovered += page.body;
    cursor = page.metadata.nextCursor;
    expect(page.metadata.eof).toBe(cursor === undefined);
  } while (cursor && pages < 4);
  expect(pages).toBe(3);
  expect(recovered).toBe(text);
});

it('shows an 8k command diagnostic in the middle in full while retaining the original failed receipt', async () => {
  const output = '🙂HEAD\n' + 'a'.repeat(3990) + 'MIDDLE_DIAGNOSTIC🙂' + 'z'.repeat(3990) + '\nTAIL';
  const f = fixture(() => ({ output, exitCode: 7, timedOut: false, truncated: false }));
  const result = await f.tool('bash').execute('middle-diagnostic', { command: 'check' });
  const model = observation(result);
  expect(model.body).toBe(output);
  expect(model.metadata).toMatchObject({ status: 'failed', exitCode: 7, timedOut: false, truncated: false, outputId: expect.any(String) });
  expect(model.metadata).not.toHaveProperty('modelTruncated');
  expect(successfulToolOutput(result)).toMatchObject({ output, exitCode: 7, outputId: model.metadata.outputId });
  expect(f.calls).toHaveLength(1);
});


it.each([4000, 4001, 9999, 10000])('shows all %i Unicode characters while keeping the original 4k retention threshold', async length => {
  const output = '🙂'.repeat(length - 1) + '終';
  const f = fixture(() => ({ output, exitCode: 7, timedOut: false, truncated: true }));
  const model = observation(await f.tool('bash').execute('unicode-boundary', { command: 'check' }));
  expect(model.body).toBe(output);
  expect(Array.from(model.body)).toHaveLength(length);
  expect(model.metadata).toMatchObject({ status: 'failed', exitCode: 7, timedOut: false, truncated: true });
  expect(model.metadata).not.toHaveProperty('modelTruncated');
  if (length === 4000) expect(model.metadata).not.toHaveProperty('outputId');
  else {
    expect(model.metadata.outputId).toEqual(expect.any(String));
    const page = observation(await f.tool('read_command_output').execute('default-page', { outputId: model.metadata.outputId }));
    expect(page.body).toBe(Array.from(output).slice(0, 4000).join(''));
    expect(page.metadata).toMatchObject({ recorded: true, startCharacter: 0, endCharacter: 4000, nextOffset: 4000, totalCharacters: length, exitCode: 7, truncated: true });
    const full = observation(await f.tool('read_command_output').execute('maximum-page', { outputId: model.metadata.outputId, limit: 10000 }));
    expect(full.body).toBe(output);
    expect(full.metadata).toMatchObject({ endCharacter: length, totalCharacters: length, exitCode: 7 });
    await expect(f.tool('read_command_output').execute('oversized-page', { outputId: model.metadata.outputId, limit: 10001 })).rejects.toThrow('invalid_input');
  }
  expect(f.calls).toHaveLength(1);
});

it.each([10001, 22001])('shows a %i-character Unicode output as 5000-character head and tail with the original external marker', async length => {
  const chars = ['首', ...Array.from('🙂'.repeat(length - 2)), '尾'];
  const f = fixture(() => ({ output: chars.join(''), exitCode: -9, timedOut: true, truncated: false }));
  const model = observation(await f.tool('bash').execute('large-unicode', { command: 'check' }));
  const parts = model.body.split(/\n\[(\d+) characters omitted from model display\]\n/u);
  expect(parts).toHaveLength(3);
  expect(Array.from(model.body)).toHaveLength(10000 + Array.from(`\n[${length - 10000} characters omitted from model display]\n`).length);
  const head = Array.from(parts[0]!), tail = Array.from(parts[2]!);
  expect(head).toHaveLength(5000);
  expect(tail).toHaveLength(5000);
  expect(head).toEqual(chars.slice(0, head.length));
  expect(tail).toEqual(chars.slice(-tail.length));
  expect(Number(parts[1])).toBe(length - 10000);
  expect(model.metadata).toMatchObject({ exitCode: -9, timedOut: true, truncated: false, modelTruncated: true, omittedCharacters: Number(parts[1]), outputId: expect.any(String) });
  expect(f.calls).toHaveLength(1);
});
