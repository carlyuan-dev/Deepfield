import { createHash } from 'node:crypto';
import { describe, expect, it } from "vitest";
import { FakeAuditSink } from "@deepfield/base/tools/runtime";
import { createToolRuntime } from "./tool-runtime.js";
import type { HostClient } from "../host-client.js";

function setup() {
  const calls: Array<{ method: string; payload: any }> = [];
  const audit = new FakeAuditSink();
  const content = 'alpha\nexpected project content\nomega', version = createHash('sha256').update(content).digest('hex');
  const host = { request: async (method: string, payload: any) => {
    calls.push({ method, payload });
    if (payload.command.operation === "read") return { result: { text: content, version } };
    if (payload.command.operation === "read_page") {
      const partial = payload.command.offset === 2 && payload.command.limit === 1;
      return { result: { kind: 'text', path: payload.command.path, text: partial ? 'expected project content\n' : content, version, bytes: Buffer.byteLength(content),
        startByte: partial ? 6 : 0, endByte: partial ? 31 : Buffer.byteLength(content), startLine: partial ? 2 : 1, endLine: partial ? 2 : 3, fragment: false, eof: !partial,
        ...(partial ? { nextCursor: 'next-text-page' } : {}) } };
    }
    if (payload.command.operation === "list_page") return { result: { entries: [{ path: "src/main.ts", kind: "file", bytes: 42 }], version, complete: false, nextCursor: 'next-list-page' } };
    return { result: { matches: [{ path: "src/main.ts", line: 2, text: "expected project.* content", byteOffset: 6, version }], scannedBytes: 36, hashedBytes: 36, scannedFiles: 1, complete: true, uncovered: [] } };
  } } as unknown as HostClient;
  const runtime = createToolRuntime({ audit, codingHost: host });
  const tools = runtime.createAgentTools({ traceId: "root-request", actor: "main_agent", coding: { chatRequestId: "root-request" } });
  const tool = (name: string) => tools.find(item => item.name === name)!;
  return { runtime, calls, audit, tool };
}

describe("Coding read-only tools", () => {
  it("reads the requested line through the host and shared audited Runner", async () => {
    const { runtime, calls, audit, tool } = setup();
    const result = await tool("read").execute("read-call", { path: "src/main.ts", offset: 2, limit: 1 });
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining('expected project content\n') });
    expect(JSON.parse((result.content[0] as { text: string }).text.split('\n')[0]!)).toMatchObject({ lines: [2, 2], fragment: false, eof: false, nextCursor: expect.stringMatching(/^sr:/) });
    expect(calls).toEqual([{ method: "coding.call", payload: { chatRequestId: "root-request", toolCallId: "read-call", command: { operation: "read_page", path: "src/main.ts", offset: 2, limit: 1 } } }]);
    expect(audit.records).toEqual([
      { kind: "start", record: expect.objectContaining({ tool: { name: "read", version: 1 }, toolCallId: "read-call", actor: "main_agent" }) },
      { kind: "finish", record: expect.objectContaining({ status: "completed", budgetConsumed: true }) },
    ]);
    expect(runtime.budgetSnapshot("root-request").total.consumed).toBe(1);
  });

  it("keeps listing and literal search bounded and exposes continuation", async () => {
    const { calls, tool } = setup();
    const listed = await tool("list_files").execute("list-call", { path: "/workspace", limit: 10 });
    expect(JSON.parse((listed.content[0] as { text: string }).text)).toMatchObject({ entries: [["src/main.ts", "file", 42]], complete: false, nextCursor: 'next-list-page' });
    const searched = await tool("search_files").execute("search-call", { path: "/workspace/src", query: "project.*", offset: 0, limit: 20 });
    expect(JSON.parse((searched.content[0] as { text: string }).text)).toMatchObject({ files: [{ path: "src/main.ts", hits: [[2, 6, null, "expected project.* content"]] }], complete: true, uncovered: [], scannedBytes: 36, hashedBytes: 36 });
    expect(calls.map(call => call.payload.command)).toEqual([{ operation: "list_page", path: ".", limit: 10 }, { operation: "search_page", path: "src", query: "project.*", offset: 0, limit: 20 }]);
  });

  it("excludes file tools for unbound actors and rejects child-selected parent scopes", () => {
    const { runtime } = setup();
    for (const actor of ["main_agent", "child_agent", "capability", "direct_ui"] as const) {
      if (actor === "child_agent") {
        expect(() => runtime.createAgentTools({ traceId: actor, actor, coding: { chatRequestId: "root-request" } })).toThrow("child_coding_binding_requires_coordinator");
        expect(runtime.createAgentTools({ traceId: actor, actor }).some(tool => tool.name === "read")).toBe(false);
        continue;
      }
      const tools = runtime.createAgentTools({ traceId: actor, actor, ...(actor === "main_agent" ? {} : { coding: { chatRequestId: "root-request" } }) });
      expect(tools.map(tool => tool.name).filter(name => ["read", "list_files", "search_files"].includes(name))).toEqual([]);
    }
  });

  it("rejects traversal, absolute paths, invalid ranges and oversized queries before RPC", async () => {
    const { calls, tool } = setup();
    for (const path of ["../secret", "/etc/passwd", "src/../../secret", "C:\\secret", "a\\b"]) {
      await expect(tool("read").execute("bad-path", { path })).rejects.toThrow();
    }
    await expect(tool("read").execute("bad-range", { path: "src/main.ts", offset: -1 })).rejects.toThrow();
    await expect(tool("read").execute("ambiguous-page", { path: "src/main.ts", cursor: 'cursor', offset: 1 })).rejects.toThrow();
    await expect(tool("search_files").execute("bad-query", { path: "", query: "x".repeat(201) })).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it("revokes previously captured file tools when their trace is released", async () => {
    const { runtime, calls, tool } = setup();
    expect(runtime.releaseTrace("root-request")).toBe(true);
    await expect(tool("read").execute("stale-call", { path: "src/main.ts" })).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it("blocks host dispatch when the shared tool-call budget is exhausted", async () => {
    const { runtime, calls, tool } = setup();
    for (let index = 0; index < 12; index++) await tool("read").execute(`read-${index}`, { path: "src/main.ts" });
    await expect(tool("read").execute("over-budget", { path: "src/main.ts" })).rejects.toThrow(/budget_exceeded/u);
    expect(calls).toHaveLength(12);
    expect(runtime.budgetSnapshot("root-request").total.consumed).toBe(12);
  });
});


it('exposes bounded audited finish only to editable main requests and revokes released bindings', async () => {
  const { runtime, calls, audit } = setup();
  const main = runtime.createAgentTools({ traceId: 'editable', actor: 'main_agent', coding: { chatRequestId: 'editable', editable: true } });
  const finish = main.find(tool => tool.name === 'finish_coding')!;
  expect(finish).toBeDefined();
  const result = await finish.execute('submit', { summary: 'No change needed; inspected the existing result.' });
  expect(result.content).toEqual([{ type: 'text', text: 'No change needed; inspected the existing result.' }]);
  expect(runtime.budgetSnapshot('editable').total.consumed).toBe(1);
  expect(audit.records).toContainEqual({ kind: 'start', record: expect.objectContaining({ tool: { name: 'finish_coding', version: 1 }, toolCallId: 'submit' }) });
  expect(audit.records).toContainEqual({ kind: 'finish', record: expect.objectContaining({ status: 'completed' }) });
  for (const summary of ['', '  \n ', 'x'.repeat(16001)]) await expect(finish.execute('invalid', { summary })).rejects.toThrow();
  runtime.bindBudgetScope('family', { maxCalls: 10 });
  runtime.attachBudgetScope('child', 'family');
  runtime.bindCodingChild('child', { chatRequestId: 'editable', editable: true });
  expect(runtime.createAgentTools({ traceId: 'child', actor: 'child_agent' }).map(tool => tool.name)).not.toContain('finish_coding');
  expect(runtime.createAgentTools({ traceId: 'root-request', actor: 'main_agent' }).map(tool => tool.name)).not.toContain('finish_coding');
  expect(runtime.createAgentTools({ traceId: 'unbound', actor: 'main_agent' }).map(tool => tool.name)).not.toContain('finish_coding');
  expect(runtime.releaseTrace('editable')).toBe(true);
  await expect(finish.execute('stale', { summary: 'must fail' })).rejects.toThrow();
  expect(calls).toEqual([]);
});

it('cannot use finish to bypass an exhausted shared tool budget', async () => {
  const { runtime } = setup();
  const editable = runtime.createAgentTools({ traceId: 'limited', actor: 'main_agent', coding: { chatRequestId: 'limited', editable: true } });
  const finish = editable.find(tool => tool.name === 'finish_coding')!;
  for (let index = 0; index < 12; index++) await finish.execute(`used-${index}`, { summary: 'bounded receipt' });
  await expect(finish.execute('over-budget', { summary: 'must fail' })).rejects.toThrow(/budget_exceeded/u);
  expect(runtime.budgetSnapshot('limited').total.consumed).toBe(12);
});

it('permits a coordinator-bound writable child only in its own host-issued run', async () => {
  const calls: any[] = [];
  const runtime = createToolRuntime({ audit: new FakeAuditSink(), codingHost: { request: async (method, payload: any) => {
    calls.push({ method, payload });
    return { result: { version: 'written' } };
  } } });
  runtime.bindBudgetScope('family', { maxCalls: 20 });
  for (const traceId of ['read-only', 'writable']) runtime.attachBudgetScope(traceId, 'family');
  runtime.bindCodingChild('read-only', { chatRequestId: 'parent', editable: true });
  runtime.bindCodingChild('writable', { chatRequestId: 'parent', childRunId: 'writable', editable: true });
  expect(runtime.createAgentTools({ traceId: 'read-only', actor: 'child_agent' }).map(tool => tool.name)).not.toContain('write');
  const child = runtime.createAgentTools({ traceId: 'writable', actor: 'child_agent' });
  expect(child.map(tool => tool.name)).toEqual(expect.arrayContaining(['read', 'list_files', 'search_files', 'edit', 'write', 'bash', 'finish_coding']));
  expect(child.some(tool => ['spawn_agent', 'integrate_agent_changes', 'apply_coding_changes'].includes(tool.name))).toBe(false);
  await child.find(tool => tool.name === 'write')!.execute('write', { path: 'answer.txt', content: '42' });
  expect(calls).toEqual([{ method: 'coding.call', payload: { chatRequestId: 'parent', childRunId: 'writable', actor: 'child_agent', toolCallId: 'writable:write', command: { operation: 'write', path: 'answer.txt', text: '42', expectedVersion: null } } }]);
  const finish = child.find(tool => tool.name === 'finish_coding')!;
  await finish.execute('finish', { summary: 'Implemented and checked.' });
  runtime.releaseTrace('writable');
  await expect(finish.execute('late-finish', { summary: 'late' })).rejects.toThrow();
  expect(() => runtime.createAgentTools({ traceId: 'forged', actor: 'child_agent', coding: { chatRequestId: 'parent', editable: true, childRunId: 'writable' } })).toThrow('child_coding_binding_requires_coordinator');
});

it('invalidates parent read versions after a committed child integration', async () => {
  const writes: any[] = [];
  const runtime = createToolRuntime({ audit: new FakeAuditSink(), codingHost: { request: async (_method, payload: any) => {
    if(payload.command.operation === 'read_page') return { result: { kind: 'text', path: 'answer.txt', text: 'before integration', version: createHash('sha256').update('before integration').digest('hex'), bytes: 18, startByte: 0, endByte: 18, startLine: 1, endLine: 1, fragment: false, eof: true } };
    writes.push(payload.command);
    return { result: { status: 'error', code: 'version_conflict' } };
  } } });
  const parent = runtime.createAgentTools({ traceId: 'parent', actor: 'main_agent', coding: { chatRequestId: 'parent', editable: true } });
  await parent.find(tool => tool.name === 'read')!.execute('read', { path: 'answer.txt' });
  runtime.invalidateCodingReadVersions('parent');
  await expect(parent.find(tool => tool.name === 'write')!.execute('write', { path: 'answer.txt', content: 'after integration' })).rejects.toThrow('version_conflict');
  expect(writes[0].expectedVersion).toBe(null);
});

it('returns admitted link entries and their real targets through the audited model tool', async () => {
  const audit = new FakeAuditSink();
  const host = { request: async () => ({ result: {
    entries: [{ path: 'alias.py', kind: 'symlink', bytes: 0, target: 'src/main.py' }],
    version: 'baseline', complete: true,
  } }) } as unknown as HostClient;
  const runtime = createToolRuntime({ audit, codingHost: host });
  const tools = runtime.createAgentTools({ traceId: 'links', actor: 'main_agent', coding: { chatRequestId: 'links' } });
  const result = await tools.find(tool => tool.name === 'list_files')!.execute('list-links', { path: '.' });
  expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
    entries: [['alias.py', 'symlink', 0, 'src/main.py']], complete: true,
  });
  expect(audit.records.at(-1)).toMatchObject({ kind: 'finish', record: { status: 'completed' } });
});

it.each(['read', 'list_files', 'search_files'])('rejects conflicting %s pagination before RPC and permits corrected input', async name => {
  const { calls, audit, tool } = setup();
  const input = { path: name === 'read' ? 'src/main.ts' : '.', ...(name === 'search_files' ? { query: 'project.*' } : {}) };
  let message = '';
  try { await tool(name).execute('conflict', { ...input, cursor: 'sk-secret-cursor', offset: 1 }); }
  catch (error) { message = String(error); }
  expect(calls).toEqual([]);
  expect(message).toContain('"code":"invalid_input"');
  expect(message).toContain('Do not combine cursor with offset');
  expect(message).toContain('example');
  expect(message).not.toContain('sk-secret-cursor');
  expect(audit.records.at(-1)).toMatchObject({ kind: 'finish', record: { status: 'failed', durationMs: expect.any(Number) } });
  const result = await tool(name).execute('corrected', input);
  expect(result.content[0]).toMatchObject({ type: 'text' });
  expect(calls).toHaveLength(1);
  expect(audit.records.at(-1)).toMatchObject({ kind: 'finish', record: { status: 'completed' } });
});

it.each(['read', 'list_files', 'search_files'])('gives safe %s schema correction without echoing invalid values', async name => {
  const { calls, tool } = setup();
  const input = { path: '/host/private/sk-secret', cursor: null, offset: 'sk-secret-offset', ...(name === 'search_files' ? { query: 'term' } : {}) };
  await expect(tool(name).execute('bad-schema', input)).rejects.toThrow('example');
  await expect(tool(name).execute('bad-path', { path: input.path, ...(name === 'search_files' ? { query: 'term' } : {}) })).rejects.toThrow('relative');
  expect(calls).toEqual([]);
});

it.each(['read', 'list_files', 'search_files'])('preserves %s cursor rejection and allows a fresh request without automatic replay', async name => {
  const calls: any[] = [];
  const audit = new FakeAuditSink();
  const version = createHash('sha256').update('ok').digest('hex');
  const runtime = createToolRuntime({ audit, codingHost: { request: async (_method, payload: any) => {
    const command = payload.command;
    calls.push(command);
    if (command.cursor) return { result: { status: 'error', code: command.cursor === 'stale-secret-token' ? 'version_conflict' : 'invalid_input', message: '/host/private sk-secret-exception' } };
    if (name === 'read') return { result: { kind: 'text', path: command.path, text: 'ok', version, bytes: 2, startByte: 0, endByte: 2, startLine: 1, endLine: 1, fragment: false, eof: true } };
    if (name === 'list_files') return { result: { entries: [], version, complete: true } };
    return { result: { matches: [], scannedBytes: 0, hashedBytes: 0, scannedFiles: 0, complete: true, uncovered: [] } };
  } } });
  const tool = runtime.createAgentTools({ traceId: 'cursor-recovery', actor: 'main_agent', coding: { chatRequestId: 'cursor-recovery' } }).find(tool => tool.name === name)!;
  const input = { path: name === 'read' ? 'src/main.ts' : '.', ...(name === 'search_files' ? { query: 'term' } : {}) };
  for (const [cursor, code] of [['invented-secret-token', 'invalid_input'], ['stale-secret-token', 'version_conflict']] as const) {
    let message = '';
    try { await tool.execute(cursor, { ...input, cursor }); } catch (error) { message = String(error); }
    expect(message).toContain(`"code":"${code}"`);
    expect(message).toContain('without cursor and offset');
    expect(message).not.toContain('secret');
    expect(message).not.toContain('/host/private');
    expect(calls.at(-1).cursor).toBe(cursor);
    expect(audit.records.at(-1)).toMatchObject({ kind: 'finish', record: { status: 'failed', durationMs: expect.any(Number) } });
  }
  expect(calls).toHaveLength(2);
  await tool.execute('fresh', input);
  expect(calls).toHaveLength(3);
  expect(calls[2]).not.toHaveProperty('cursor');
  expect(audit.records.at(-1)).toMatchObject({ kind: 'finish', record: { status: 'completed' } });
});

it('continues with the exact returned list cursor without adding an offset', async () => {
  const { calls, tool } = setup();
  const first = await tool('list_files').execute('first', { path: '.' });
  const { nextCursor } = JSON.parse((first.content[0] as { text: string }).text);
  await tool('list_files').execute('next', { path: '.', cursor: nextCursor });
  expect(calls.map(call => call.payload.command)).toEqual([
    { operation: 'list_page', path: '.' }, { operation: 'list_page', path: '.', cursor: 'next-list-page' },
  ]);
});


it('uses small editable observation pages while preserving explicit ranges', async () => {
  const { runtime, calls } = setup();
  const tools = runtime.createAgentTools({ traceId: 'compact-pages', actor: 'main_agent', coding: { chatRequestId: 'compact-pages', editable: true } });
  const read = tools.find(tool => tool.name === 'read')!;
  const search = tools.find(tool => tool.name === 'search_files')!;
  await read.execute('default-read', { path: 'src/main.ts' });
  await search.execute('default-search', { path: 'src', query: 'expected' });
  await read.execute('explicit-read', { path: 'src/main.ts', offset: 2, limit: 1 });
  await search.execute('explicit-search', { path: 'src', query: 'expected', limit: 150 });
  expect(calls.map(call => call.payload.command)).toEqual([
    { operation: 'read_page', path: 'src/main.ts', limit: 120 },
    { operation: 'search_page', path: 'src', query: 'expected', limit: 20 },
    { operation: 'read_page', path: 'src/main.ts', offset: 2, limit: 1 },
    { operation: 'search_page', path: 'src', query: 'expected', limit: 150 },
  ]);
});
