import { expect, it } from 'vitest';
import { FakeAuditSink } from '@deepfield/base/tools/runtime';
import { readTextPage, searchTextPage } from '../../main/execution/workspace-paging.js';
import { createToolRuntime } from './tool-runtime.js';
import { successfulToolOutput } from '../agent/pi-trusted-tool-output.js';

const shown = (result: any) => JSON.parse(result.content[0].text);
function fixture(audit = new FakeAuditSink()) {
  let text = '🙂'.repeat(1500) + ' needle long line\n' + Array.from({ length: 12 }, (_, i) => `needle ${i}`).join('\n');
  const calls: any[] = [], receipts: any[] = [];
  const source = () => ({ path: 'src/a.txt', bytes: Buffer.byteLength(text), async *read() { yield Buffer.from(text); } });
  const runtime = createToolRuntime({ audit, codingHost: { async request(_method, payload: any) {
    calls.push(payload.command);
    try {
      const command = payload.command;
      if (command.operation === 'search_page') {
        const result = await searchTextPage(command.path, command.query, [source()], 'scope', command); receipts.push(structuredClone(result)); return { result };
      }
      if (command.operation === 'read_page') return { result: await readTextPage(source(), command) };
      throw Error('unexpected command');
    } catch (error) {
      if (String(error).includes('version_conflict')) return { result: { status: 'error', code: 'version_conflict' } };
      throw error;
    }
  } } });
  const tools = (traceId = 'parent') => runtime.createAgentTools({ traceId, actor: 'main_agent', coding: { chatRequestId: traceId, editable: true } });
  const find = (items: ReturnType<typeof tools>, name: string) => items.find(x => x.name === name)!;
  return { runtime, tools, find, calls, receipts, change() { text += '\nchanged'; } };
}

it('search projection preserves every hit and coverage field and reads a long-line hit through the original cursor', async () => {
  const f = fixture(), ts = f.tools();
  const result = await f.find(ts, 'search_files').execute('search', { path: 'src', query: 'needle', limit: 3 });
  const model = shown(result), original: any = successfulToolOutput(result);
  expect(model.files.map((file: any) => file.path)).toEqual(['src/a.txt']);
  expect(JSON.stringify(model)).not.toContain(original.matches[0].version);
  expect(model.columns).toEqual(['line', 'byteOffset', 'readCursor', 'text']);
  expect(original).toEqual(f.receipts[0]);
  const { files, columns: _columns, ...coverage } = model;
  const { matches: rawMatches, ...rawCoverage } = original;
  const hits = files.flatMap(({ path, hits }: any) => hits.map(([line, byteOffset, readCursor, text]: any) => ({ path, line, byteOffset, readCursor, text })));
  expect(coverage).toEqual(rawCoverage);
  expect(hits.map(({ readCursor: _cursor, ...rest }: any, i: number) => ({ ...rest, readCursor: rawMatches[i].readCursor }))).toEqual(rawMatches.map(({ version: _version, ...hit }: any) => hit));
  expect(hits[0].readCursor.length).toBeLessThan(32);
  expect(JSON.stringify(model).length).toBeLessThan(JSON.stringify(original).length);
  const read = await f.find(ts, 'read').execute('read', { path: '/workspace/' + files[0].path, cursor: hits[0].readCursor, limit: 1 });
  expect(read.content[0]).toMatchObject({ text: expect.stringContaining('needle long line') });
  expect(f.calls.at(-1).cursor).toBe(rawMatches[0].readCursor);
  const next = await f.find(ts, 'search_files').execute('next', { path: 'src', query: 'needle', cursor: model.nextCursor, limit: 3 });
  expect(shown(next).files.flatMap((file: any) => file.hits.map((hit: any[]) => hit[3]))).toEqual(['needle 2', 'needle 3', 'needle 4']);
});

it('search references reject wrong paths, foreign scopes, unknown IDs and changed file versions', async () => {
  const f = fixture(), ts = f.tools();
  const model = shown(await f.find(ts, 'search_files').execute('s', { path: 'src', query: 'needle', limit: 1 }));
  const cursor = model.files[0].hits[0][2], before = f.calls.length;
  await expect(f.find(ts, 'read').execute('wrong', { path: 'src/b.txt', cursor })).rejects.toThrow('invalid_input');
  await expect(f.find(f.tools('other'), 'read').execute('foreign', { path: '/workspace/src/a.txt', cursor })).rejects.toThrow('content_unavailable');
  await expect(f.find(ts, 'read').execute('unknown', { path: 'src/a.txt', cursor: 'sr:unknown' })).rejects.toThrow('content_unavailable');
  expect(f.calls).toHaveLength(before);
  f.change();
  await expect(f.find(ts, 'read').execute('changed', { path: '/workspace/src/a.txt', cursor })).rejects.toThrow('version_conflict');
});

it('released and rebound sessions cannot resolve old references, including child scopes', async () => {
  const f = fixture(), ts = f.tools();
  const model = shown(await f.find(ts, 'search_files').execute('s', { path: 'src', query: 'needle', limit: 1 }));
  const cursor = model.files[0].hits[0][2];
  f.runtime.bindBudgetScope('family', { maxCalls: 20 }); f.runtime.attachBudgetScope('child', 'family');
  f.runtime.bindCodingChild('child', { chatRequestId: 'parent', childRunId: 'child', editable: true });
  const child = f.runtime.createAgentTools({ traceId: 'child', actor: 'child_agent' });
  await expect(f.find(child, 'read').execute('foreign', { path: '/workspace/src/a.txt', cursor })).rejects.toThrow('content_unavailable');
  expect(f.runtime.releaseTrace('parent')).toBe(true);
  await expect(f.find(f.tools(), 'read').execute('old', { path: 'src/a.txt', cursor })).rejects.toThrow('content_unavailable');
});

it('a late result cannot borrow references from a rebound session during audit completion', async () => {
  const audit = new FakeAuditSink(), finish = audit.finish.bind(audit);
  let enter!: () => void, resume!: () => void, first = true;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { resume = resolve; });
  audit.finish = async record => {
    if (first) { first = false; enter(); await gate; }
    await finish(record);
  };
  const f = fixture(audit);
  f.runtime.bindBudgetScope('family', { maxCalls: 20 });
  f.runtime.attachBudgetScope('parent', 'family');
  const old = f.find(f.tools(), 'search_files').execute('same-tool-call', { path: 'src', query: 'needle', limit: 1 });
  await entered;
  expect(f.runtime.releaseTrace('parent')).toBe(true);
  f.runtime.attachBudgetScope('parent', 'family');
  const current = await f.find(f.tools(), 'search_files').execute('same-tool-call', { path: 'src', query: 'needle', limit: 1 });
  expect(shown(current).files[0].hits[0][2]).toMatch(/^sr:/);
  resume();
  expect(shown(await old)).toEqual(f.receipts[0]);
});

it('queued search/list and in-flight read cannot migrate into a replacement session', async () => {
  const { createCodingToolDefinitions } = await import('./coding-tools.js');
  const text = 'needle\n', source = { path: 'a.txt', bytes: Buffer.byteLength(text), async *read() { yield Buffer.from(text); } };
  let session: import('./coding-tools.js').CodingToolSession = { chatRequestId: 'old', editable: true, readVersions: new Map() };
  const oldSession = session;
  let enter!: () => void, resume!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const calls: string[] = [];
  const definitions = createCodingToolDefinitions({ async request(_method, payload: any) {
    calls.push(payload.command.operation); enter(); await gate;
    return { result: await readTextPage(source, payload.command) };
  } }, () => session);
  const context = { traceId: 'same', actor: 'main_agent' as const, toolCallId: 'read', executionId: 'read-exec' };
  const signal = new AbortController().signal;
  const reading = definitions[0].execute({ path: 'a.txt' }, context, signal);
  const readingCheck = expect(reading).rejects.toMatchObject({ code: 'scope_closed' });
  await entered;
  const searching = definitions[2].execute({ path: '.', query: 'needle' }, { ...context, toolCallId: 'search', executionId: 'search-exec' }, signal);
  const searchingCheck = expect(searching).rejects.toMatchObject({ code: 'scope_closed' });
  const listing = definitions[1].execute({ path: '.' }, { ...context, toolCallId: 'list', executionId: 'list-exec' }, signal);
  const listingCheck = expect(listing).rejects.toMatchObject({ code: 'scope_closed' });
  session = { chatRequestId: 'new', editable: true, readVersions: new Map() };
  resume();
  await Promise.all([readingCheck, searchingCheck, listingCheck]);
  expect(calls).toEqual(['read_page']);
  expect(session.readVersions.size).toBe(0);
  expect(oldSession.readVersions.size).toBe(0);
  expect(session.searchProjection).toBeUndefined();
});
