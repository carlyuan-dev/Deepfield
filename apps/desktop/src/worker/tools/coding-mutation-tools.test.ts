import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeAuditSink } from '@deepfield/base/tools/runtime';
import { createToolRuntime } from './tool-runtime.js';
import { CommandOutputStore } from './coding-command-output.js';
import { successfulToolOutput } from './pi-tool-adapter.js';
import type { HostClient } from '../host-client.js';
import { readTextPage } from '../../main/execution/workspace-paging.js';

function commandProjection(text: string) {
  const end = text.indexOf('\n');
  expect(end).toBeGreaterThan(0);
  return { ...JSON.parse(text.slice(0, end)), output: text.slice(end + 1) };
}

function expectBoundedCommandPreview(output: string, projected: ReturnType<typeof commandProjection>) {
  const parts = projected.output.split(/\n\[(\d+) characters omitted from model display\]\n/u);
  expect(parts).toHaveLength(3);
  expect(Array.from(projected.output)).toHaveLength(10000 + Array.from(`\n[${Array.from(output).length - 10000} characters omitted from model display]\n`).length);
  const head = Array.from(parts[0]!), tail = Array.from(parts[2]!), characters = Array.from(output);
  expect(head).toHaveLength(5000);
  expect(tail).toHaveLength(5000);
  expect(head).toEqual(characters.slice(0, head.length));
  expect(tail).toEqual(characters.slice(-tail.length));
  expect(projected.omittedCharacters).toBe(characters.length - 10000);
  expect(Number(parts[1])).toBe(projected.omittedCharacters);
}

const roots: string[] = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const original = '\uFEFFfunction answer() {\r\n  return 19;\r\n}\r\n// untouched fixture 43\r\n';

async function fixture(options: { editable?: boolean; output?: string; exitCode?: number; timedOut?: boolean; truncated?: boolean; failWrite?: boolean; beforeExec?: () => Promise<void>; commandWrites?: Record<string, string>; commandMetadata?: Record<string, unknown> } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'coding-pi-adapter-')); roots.push(root);
  await writeFile(join(root, 'answer.ts'), original);
  const versions = new Map<string, string>();
  const calls: any[] = [];
  const host = { request: async (_method: string, payload: any) => {
    calls.push(payload);
    const command = payload.command;
    if (command.operation === 'exec') {
      await options.beforeExec?.();
      for (const [path, text] of Object.entries(options.commandWrites ?? {})) await writeFile(join(root, path), text);
      return { result: { exitCode: options.exitCode ?? 0, timedOut: options.timedOut ?? false, output: options.output ?? 'verification fixture 53\n', truncated: options.truncated ?? false, ...options.commandMetadata } };
    }
    const path = join(root, command.path);
    if (command.operation === 'read' || command.operation === 'read_page') {
      try {
        const text = await readFile(path, 'utf8'); versions.set(command.path, sha(text));
        if (command.operation === 'read_page') return { result: await readTextPage({ path: command.path, bytes: Buffer.byteLength(text), async *read() { yield Buffer.from(text); } }, command) };
        return { result: { text, version: sha(text) } };
      } catch { return { result: { status: 'error', code: 'file_not_found' } }; }
    }
    if (command.operation === 'write') {
      if (options.failWrite) return { result: { status: 'error', code: 'execution_unknown' } };
      let existing: string | undefined;
      try { existing = await readFile(path, 'utf8'); } catch { /* New file. */ }
      if (existing !== undefined && (versions.get(command.path) !== sha(existing) || command.expectedVersion !== sha(existing))) return { result: { status: 'error', code: 'version_conflict' } };
      if (existing === undefined && command.expectedVersion !== null) return { result: { status: 'error', code: 'version_conflict' } };
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, command.text); versions.set(command.path, sha(command.text));
      return { result: { version: sha(command.text) } };
    }
    throw new Error('unsupported fixture operation');
  } } as unknown as HostClient;
  const audit = new FakeAuditSink();
  const runtime = createToolRuntime({ audit, codingHost: host });
  const tools = runtime.createAgentTools({ traceId: 'coding-request', actor: 'main_agent', coding: { chatRequestId: 'coding-request', editable: options.editable ?? true } });
  const tool = (name: string) => tools.find(item => item.name === name)!;
  return { root, calls, runtime, tools, audit, tool };
}

describe('Pi Coding mutation adapters through the narrow host port', () => {
  it.each([120, 300, Number.MAX_SAFE_INTEGER])('caps a positive requested timeout %s without a corrective model turn', async timeout => {
    const { tool, calls, runtime } = await fixture();
    const result = await tool('bash').execute('bounded-command', { command: 'check', timeout });
    expect(calls).toHaveLength(1);
    expect(calls[0].toolCallId).toBe('bounded-command');
    expect(calls[0].command).toMatchObject({ operation: 'exec', command: 'check', timeoutSeconds: 30 });
    expect(successfulToolOutput(result)).toMatchObject({ status: 'completed', exitCode: 0, timedOut: false, effectiveTimeoutSeconds: 30 });
    expect(commandProjection((result.content[0] as { text: string }).text)).toMatchObject({ effectiveTimeoutSeconds: 30 });
    expect(runtime.budgetSnapshot('coding-request').total.consumed).toBe(1);
  });

  it.each([0, -1, 0.00001, NaN, Infinity, -Infinity])('refuses invalid timeout %s before dispatch', async timeout => {
    const { tool, calls } = await fixture();
    await expect(tool('bash').execute('invalid-time', { command: 'check', timeout })).rejects.toThrow('invalid_input');
    expect(calls).toHaveLength(0);
  });

  it('keeps a capped command timeout failure and its recorded output truthful', async () => {
    const { tool, calls } = await fixture({ output: 'diagnostic'.repeat(1000), exitCode: 124, timedOut: true });
    const result = await tool('bash').execute('timed-out', { command: 'check', timeout: 120 });
    const displayed = commandProjection((result.content[0] as { text: string }).text);
    expect(displayed).toMatchObject({ status: 'failed', exitCode: 124, timedOut: true, effectiveTimeoutSeconds: 30 });
    const reread = await tool('read_command_output').execute('timeout-output', { outputId: displayed.outputId, limit: 1 });
    expect(commandProjection((reread.content[0] as { text: string }).text)).toMatchObject({ status: 'failed', exitCode: 124, timedOut: true, effectiveTimeoutSeconds: 30 });
    expect(calls).toHaveLength(1);
  });

  it('caps baseline requests while preserving workspace and execution identity', async () => {
    const { tool, calls } = await fixture({ commandMetadata: {
      workspace: 'baseline', baselineDigest: sha(original), environmentId: sha('environment'), commandDigest: sha('check'), executionId: 'auxiliary', executionGeneration: 'g', stop: 'stopped', elapsedMs: 1, preparationMs: 0, commandMs: 1, cleanupMs: 0,
    } });
    const result = await tool('bash').execute('bounded-baseline', { command: 'check', workspace: 'baseline', timeout: 300 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ toolCallId: 'bounded-baseline', command: { workspace: 'baseline', timeoutSeconds: 30 } });
    expect(successfulToolOutput(result)).toMatchObject({ workspace: 'baseline', effectiveTimeoutSeconds: 30, executionId: 'auxiliary', executionGeneration: 'g', stop: 'stopped' });
  });

  it('shares canonical CAS keys across workspace aliases and relative paths and refuses stale overwrite', async () => {
    const { root, tool, calls } = await fixture({ commandWrites: { 'answer.ts': 'external update\n' } });
    await tool('read').execute('alias-read', { path: '/workspace/answer.ts' });
    await tool('write').execute('relative-write', { path: 'answer.ts', content: 'first update\n' });
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe('first update\n');
    expect(calls.find(call => call.command.operation === 'write').command.expectedVersion).toBe(sha(original));
    await tool('read').execute('relative-read', { path: 'answer.ts' });
    await tool('write').execute('alias-write', { path: '/workspace/answer.ts', content: 'second update\n' });
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe('second update\n');
    await tool('bash').execute('external-change', { command: 'fixture changes current file' });
    await expect(tool('write').execute('stale-alias', { path: '/workspace/answer.ts', content: 'unsafe' })).rejects.toThrow('version_conflict');
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe('external update\n');
    await tool('read').execute('refresh-alias', { path: '/workspace/answer.ts' });
    await tool('write').execute('recovered', { path: 'answer.ts', content: 'recovered\n' });
    await tool('edit').execute('alias-edit', { path: '/workspace/answer.ts', edits: [{ oldText: 'recovered', newText: 'edited' }] });
    await tool('write').execute('alias-create', { path: '/workspace/new.txt', content: 'created\n' });
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe('edited\n');
    expect(await readFile(join(root, 'new.txt'), 'utf8')).toBe('created\n');
    expect(calls.filter(call => call.command.path).every(call => !call.command.path.startsWith('/'))).toBe(true);
  });

  it.each(['read', 'list_files', 'search_files', 'edit', 'write'])('rejects forged workspace aliases before host dispatch for %s', async name => {
    const { tool, calls } = await fixture();
    const extra = name === 'search_files' ? { query: 'needle' } : name === 'edit' ? { edits: [{ oldText: 'x', newText: 'y' }] } : name === 'write' ? { content: 'x' } : {};
    for (const path of ['/workspaceX/a', '//workspace/a', '/workspace/../a', '/workspace/a/../../outside', '/workspace/a\\b', '/workspace/a\0b', '/workspace//a', '/workspace/', '/testbed/a', '/etc/passwd', '../a']) {
      await expect(tool(name).execute('invalid-path', { path, ...extra })).rejects.toThrow('invalid_input');
    }
    expect(calls).toEqual([]);
  });

  it.each(['read', 'edit', 'write'])('refuses workspace root as a file before host dispatch for %s', async name => {
    const { tool, calls } = await fixture();
    const extra = name === 'edit' ? { edits: [{ oldText: 'x', newText: 'y' }] } : name === 'write' ? { content: 'x' } : {};
    for (const path of ['/workspace', '.']) await expect(tool(name).execute('root', { path, ...extra })).rejects.toThrow('invalid_input');
    expect(calls).toEqual([]);
  });

  it('reports an occupied auxiliary slot without running a command or granting read authority', async () => {
    const calls: unknown[] = [];
    const runtime = createToolRuntime({ audit: new FakeAuditSink(), codingHost: { request: async (_method, payload) => { calls.push(payload); return { result: { status: 'error', code: 'execution_busy' } }; } } });
    const tools = runtime.createAgentTools({ traceId: 'busy', actor: 'main_agent', coding: { chatRequestId: 'busy', editable: true } });
    await expect(tools.find(tool => tool.name === 'bash')!.execute('busy-check', { command: 'check', workspace: 'baseline' })).rejects.toThrow('This check did not start');
    expect(calls).toHaveLength(1);
    expect(runtime.budgetSnapshot('busy').total.consumed).toBe(1);
  });
  it('allows baseline preparation beyond fifty seconds while retaining the thirty-second command maximum', async () => {
    const { tool, calls } = await fixture({ beforeExec: () => new Promise(resolve => setTimeout(resolve, 51000)), commandMetadata: {
      workspace: 'baseline', baselineDigest: sha(original), environmentId: sha('environment'), commandDigest: sha('check'), executionId: 'auxiliary', executionGeneration: 'g', stop: 'stopped', elapsedMs: 51000, preparationMs: 51000, commandMs: 0, cleanupMs: 0,
    } });
    vi.useFakeTimers();
    const work = tool('bash').execute('prepare', { command: 'check', workspace: 'baseline', timeout: 30 });
    work.catch(() => {});
    await vi.advanceTimersByTimeAsync(51001);
    expect(successfulToolOutput(await work)).toMatchObject({ workspace: 'baseline', exitCode: 0 });
    await expect(tool('bash').execute('invalid-timeout', { command: 'check', workspace: 'baseline', timeout: 0 })).rejects.toThrow('invalid_input');
    expect(calls.filter(call => call.command.operation === 'exec')).toHaveLength(1);
  });
  it('passes baseline target, retains its output identity, and grants no working-file write authority', async () => {
    const metadata = { workspacePaths: { workingDirectory: '/workspace', sameCopyPaths: ['/workspace', '/fixture-alias'] }, workspace: 'baseline', baselineDigest: sha(original), environmentId: sha('fixed environment'), commandDigest: sha('cat answer.ts'),
      executionId: 'auxiliary', executionGeneration: 'generation', stop: 'stopped', elapsedMs: 12, preparationMs: 3, commandMs: 5, cleanupMs: 4 };
    const { root, tool, calls } = await fixture({ output: 'x'.repeat(11000) + 'baseline diagnostic', commandMetadata: metadata });
    const result = await tool('bash').execute('baseline-check', { command: 'cat answer.ts', workspace: 'baseline', timeout: 1 });
    expect(calls[0].command).toEqual({ operation: 'exec', command: 'cat answer.ts', timeoutSeconds: 1, workspace: 'baseline' });
    const preview = commandProjection((result.content[0] as { text: string }).text);
    expect(preview).toMatchObject({ workspace: 'baseline', workspacePaths: metadata.workspacePaths, startupEnvironment: expect.stringMatching(/^env:/) });
    expect(successfulToolOutput(result)).toMatchObject(metadata);
    for (const key of ['environmentId', 'baselineDigest', 'commandDigest', 'executionId', 'executionGeneration']) expect(preview).not.toHaveProperty(key);
    expect(preview.environmentNotice).toMatch(/startup configuration/);
    expect(preview.environmentNotice).toMatch(/files.*dependencies.*change/);
    const reread = await tool('read_command_output').execute('output', { outputId: preview.outputId, query: 'baseline diagnostic' });
    expect(commandProjection((reread.content[0] as { text: string }).text)).toMatchObject({ workspace: 'baseline', workspacePaths: metadata.workspacePaths, startupEnvironment: preview.startupEnvironment, output: 'baseline diagnostic' });
    expect((successfulToolOutput(reread) as { text: string }).text).toContain(metadata.commandDigest);
    await expect(tool('write').execute('blind-overwrite', { path: 'answer.ts', content: 'unsafe' })).rejects.toThrow('version_conflict');
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe(original);
    expect(calls.filter(call => call.command.operation === 'exec')).toHaveLength(1);
  });

  it('preserves backend workspace facts for working commands and recorded output without inventing absent facts', async () => {
    const workspacePaths = { workingDirectory: '/workspace', sameCopyPaths: ['/workspace', '/fixture-alias'] };
    const { tool, calls } = await fixture({ output: 'x'.repeat(11000), commandMetadata: { workspacePaths, environmentId: sha('startup') } });
    const result = await tool('bash').execute('working-facts', { command: 'check' });
    const preview = commandProjection((result.content[0] as { text: string }).text);
    expect(preview).toMatchObject({ workspace: 'working', workspacePaths });
    const reread = await tool('read_command_output').execute('facts', { outputId: preview.outputId, limit: 1 });
    expect(commandProjection((reread.content[0] as { text: string }).text)).toMatchObject({ workspace: 'working', workspacePaths });
    expect(commandProjection((reread.content[0] as { text: string }).text).environmentNotice).toMatch(/startup configuration/);
    expect(calls.filter(call => call.command.operation === 'exec')).toHaveLength(1);
    const unknown = await fixture();
    expect(successfulToolOutput(await unknown.tool('bash').execute('unknown', { command: 'check' }))).not.toHaveProperty('workspacePaths');
  });

  it.each([
    { workingDirectory: '/workspace', sameCopyPaths: ['/workspace'], instructions: 'uncontrolled backend text' },
    { workingDirectory: '/workspace', sameCopyPaths: ['/workspace', '/a', '/b', '/c', '/d'] },
    { workingDirectory: '/workspace', sameCopyPaths: ['/workspace', '/' + 'x'.repeat(4096)] },
    { workingDirectory: '/workspace', sameCopyPaths: ['/workspace', '../outside'] },
    { workingDirectory: '/workspace', sameCopyPaths: ['/other'] },
  ])('rejects malformed or unbounded backend path facts as invalid output: %j', async workspacePaths => {
    const { tool } = await fixture({ commandMetadata: { workspacePaths } });
    await expect(tool('bash').execute('invalid-facts', { command: 'check' })).rejects.toThrow('invalid_output');
  });

  it('edits actual content with Pi replacement semantics while preserving BOM, line endings and unrelated text', async () => {
    const { root, calls, audit, runtime, tool } = await fixture();
    const result = await tool('edit').execute('edit-call', { path: 'answer.ts', edits: [{ oldText: '  return 19;', newText: '  return 29;' }] });
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe('\uFEFFfunction answer() {\r\n  return 29;\r\n}\r\n// untouched fixture 43\r\n');
    expect(result.content[0]).toEqual(expect.objectContaining({ type: 'text', text: expect.stringContaining('Successfully replaced 1 block') }));
    expect(result.details).toMatchObject({ codingExecutionSucceeded: true });
    expect(calls.map(call => call.command.operation)).toEqual(['read', 'write']);
    expect(calls.every(call => call.chatRequestId === 'coding-request' && call.toolCallId === 'edit-call')).toBe(true);
    expect(audit.records).toEqual([
      { kind: 'start', record: expect.objectContaining({ tool: { name: 'edit', version: 1 }, toolCallId: 'edit-call' }) },
      { kind: 'finish', record: expect.objectContaining({ status: 'completed', budgetConsumed: true, attempts: 1 }) },
    ]);
    expect(runtime.registry.list().find(definition => definition.identity.name === 'edit')?.effect).toBe('project.write');
  });

  it('keeps failed Pi matches diagnostic and leaves actual bytes unchanged', async () => {
    const { root, calls, tool } = await fixture();
    await expect(tool('edit').execute('missing-match', { path: 'answer.ts', edits: [{ oldText: 'return 19;', newText: 'return 29;' }, { oldText: 'return 999;', newText: 'return 53;' }] })).rejects.toThrow(/edit_not_found/u);
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe(original);
    expect(calls.map(call => call.command.operation)).toEqual(['read']);
  });

  it('preserves unique-match and overlap diagnostics without applying any partial edits', async () => {
    const { root, calls, tool } = await fixture();
    const content = 'repeat\nrepeat\nabc def\n';
    await writeFile(join(root, 'answer.ts'), content);
    await expect(tool('edit').execute('ambiguous', { path: 'answer.ts', edits: [{ oldText: 'repeat', newText: 'replacement' }] })).rejects.toThrow(/edit_ambiguous/u);
    await expect(tool('edit').execute('overlap', { path: 'answer.ts', edits: [{ oldText: 'abc def', newText: 'replacement' }, { oldText: 'def', newText: 'other' }] })).rejects.toThrow(/edit_overlap/u);
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe(content);
    expect(calls.filter(call => call.command.operation === 'write')).toEqual([]);
  });

  it('serializes complete parallel edit calls so both independent changes survive', async () => {
    const { root, tool } = await fixture();
    await Promise.all([
      tool('edit').execute('edit-answer', { path: 'answer.ts', edits: [{ oldText: 'return 19;', newText: 'return 29;' }] }),
      tool('edit').execute('edit-comment', { path: 'answer.ts', edits: [{ oldText: 'fixture 43', newText: 'fixture 53' }] }),
    ]);
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe('\uFEFFfunction answer() {\r\n  return 29;\r\n}\r\n// untouched fixture 53\r\n');
  });

  it('binds parallel whole-file writes to their original read version and preserves the first write', async () => {
    const { root, calls, tool } = await fixture();
    await tool('read').execute('read-version-one', { path: 'answer.ts' });
    const results = await Promise.allSettled([
      tool('write').execute('write-a', { path: 'answer.ts', content: 'candidate A from original version\n' }),
      tool('write').execute('write-b', { path: 'answer.ts', content: 'candidate B from original version\n' }),
    ]);
    expect(results[0]?.status).toBe('fulfilled');
    expect(results[1]).toEqual({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('version_conflict') }) });
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe('candidate A from original version\n');
    expect(calls.filter(call => call.command.operation === 'write').map(call => call.command.expectedVersion)).toEqual([sha(original), sha(original)]);
    await tool('read').execute('read-version-two', { path: 'answer.ts' });
    await tool('write').execute('write-after-fresh-read', { path: 'answer.ts', content: 'candidate C from fresh version\n' });
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe('candidate C from fresh version\n');
  });

  it('requires prior reading before whole-file overwrite, then supports overwrite and new nested files', async () => {
    const { root, tool } = await fixture();
    await expect(tool('write').execute('blind-write', { path: 'answer.ts', content: 'unsafe overwrite' })).rejects.toThrow(/version_conflict/u);
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe(original);
    await tool('read').execute('read-before-write', { path: 'answer.ts' });
    const written = await tool('write').execute('write-after-read', { path: 'answer.ts', content: 'verified replacement 61\n' });
    expect(written.details).toMatchObject({ codingExecutionSucceeded: true });
    await tool('write').execute('write-new', { path: 'src/new.py', content: 'print(71)\n' });
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe('verified replacement 61\n');
    expect(await readFile(join(root, 'src/new.py'), 'utf8')).toBe('print(71)\n');
  });

  it('rejects stale content while retaining the read version across an unchanged command', async () => {
    const { root, tool } = await fixture();
    await tool('read').execute('initial-read', { path: 'answer.ts' });
    await writeFile(join(root, 'answer.ts'), 'external version 67');
    await expect(tool('write').execute('stale-write', { path: 'answer.ts', content: 'stale replacement' })).rejects.toThrow(/version_conflict/u);
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe('external version 67');
    await tool('read').execute('refresh-read', { path: 'answer.ts' });
    await tool('bash').execute('invalidate-read', { command: 'verification fixture', timeout: 1 });
    await tool('write').execute('write-after-command', { path: 'answer.ts', content: 'verified replacement' });
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe('verified replacement');
  });

  it.each([{ exitCode: 0, timedOut: false }, { exitCode: 7, timedOut: false }, { exitCode: -9, timedOut: true }])('retains a prior read after a non-mutating command: %j', async facts => {
    const { root, tool } = await fixture(facts);
    await tool('read').execute('observe', { path: 'answer.ts' });
    await tool('bash').execute('check', { command: 'non-mutating check' });
    await tool('write').execute('write', { path: 'answer.ts', content: 'verified after check' });
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe('verified after check');
  });

  it.each([{ exitCode: 7, timedOut: false }, { exitCode: -9, timedOut: true }])('preserves command failure facts and output: %j', async receipt => {
    const { calls, runtime, tool } = await fixture({ ...receipt, output: 'assertion failed: expected 23, got 19\n' });
    const result = await tool('bash').execute('bash-call', { command: 'run project checks', timeout: 3 });
    expect(result.details).toMatchObject({ codingExecutionSucceeded: false });
    expect(commandProjection((result.content[0] as { text: string }).text)).toMatchObject({ ...receipt, output: 'assertion failed: expected 23, got 19\n', truncated: false, status: 'failed' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ chatRequestId: 'coding-request', toolCallId: 'bash-call', command: { operation: 'exec', command: 'run project checks', timeoutSeconds: 3 } });
    const definition = runtime.registry.list().find(definition => definition.identity.name === 'bash')!;
    expect(definition.effect).toBe('project.execute');
    expect(definition.timeoutMs).toBeGreaterThanOrEqual(50_000);
  });

  it('shows source and diagnostic text verbatim beneath command metadata', async () => {
    const output = 'const file = "C:\\tmp\\报告";\n\tassert(value === "expected");\n';
    const { tool } = await fixture({ output, exitCode: 1 });
    const result = await tool('bash').execute('inspect-failure', { command: 'inspect result' });
    const text = (result.content[0] as { text: string }).text;
    const boundary = text.indexOf('\n');
    expect(boundary).toBeGreaterThan(0);
    expect(JSON.parse(text.slice(0, boundary))).toEqual({ workspace: 'working', status: 'failed', exitCode: 1, timedOut: false, truncated: false });
    expect(text.slice(boundary + 1)).toBe(output);
    expect(successfulToolOutput(result)).toEqual({ workspace: 'working', output, status: 'failed', exitCode: 1, timedOut: false, truncated: false });
  });

  it('keeps host-truncated command output without depending on a real temporary log or shell', async () => {
    const output = 'output fixture\n'.repeat(4000);
    const { root, tool } = await fixture({ output, truncated: true });
    const result = await tool('bash').execute('large-output', { command: 'produce output', timeout: 1 });
    expect(result.details).toMatchObject({ codingExecutionSucceeded: true });
    const projected = commandProjection((result.content[0] as { text: string }).text);
    expect(projected).toMatchObject({ truncated: true, status: 'completed', modelTruncated: true });
    expectBoundedCommandPreview(output, projected);
    expect(projected.notice).toMatch(/execution.*truncated/u);
    expect(projected.notice).toMatch(/read.*offset.*limit/u);
    expect(successfulToolOutput(result)).toEqual({ workspace: 'working', output, exitCode: 0, timedOut: false, truncated: true, status: 'completed', outputId: expect.any(String) });
    expect((result.content[0] as { text: string }).text).not.toContain('/tool-output/');
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe(original);
  });

  it('bounds long failed command feedback while retaining the complete execution receipt', async () => {
    const output = 'command start\n' + 'middle content\n'.repeat(3000) + '\nassertion failed at the end';
    const { tool } = await fixture({ output, exitCode: 7 });
    const result = await tool('bash').execute('long-failure', { command: 'run checks' });
    const receipt = { workspace: 'working', output, exitCode: 7, timedOut: false, truncated: false, status: 'failed' };
    const projected = commandProjection((result.content[0] as { text: string }).text);
    expect(projected).toMatchObject({ exitCode: 7, timedOut: false, status: 'failed', truncated: false, modelTruncated: true });
    expectBoundedCommandPreview(output, projected);
    expect(successfulToolOutput(result)).toEqual({ ...receipt, outputId: expect.any(String) });
  });

  it.each([3999, 4000])('preserves command output at %i characters without model truncation', async length => {
    const output = 'x'.repeat(length);
    const { tool } = await fixture({ output });
    const result = await tool('bash').execute('boundary-output', { command: 'inspect source' });
    const receipt = { workspace: 'working', output, exitCode: 0, timedOut: false, truncated: false, status: 'completed' };
    expect(commandProjection((result.content[0] as { text: string }).text)).toEqual(receipt);
    expect(successfulToolOutput(result)).toEqual(receipt);
  });

  it.each([{ exitCode: 7, timedOut: false }, { exitCode: -9, timedOut: true }])('recovers a hidden diagnostic without executing again or revalidating file reads: %j', async facts => {
    const output = 'x'.repeat(11000) + 'ASSERT expected 23, got 19\n' + 'y'.repeat(11000);
    const { tool, calls, audit, root } = await fixture({ output, ...facts, truncated: true, commandWrites: { 'answer.ts': 'changed by command', 'generated.ts': 'created but unread' } });
    await tool('read').execute('observe', { path: 'answer.ts' });
    const executed = await tool('bash').execute('checks', { command: 'run checks' });
    const preview = commandProjection((executed.content[0] as { text: string }).text);
    expect(preview.output).not.toContain('ASSERT');
    const result = await tool('read_command_output').execute('diagnostic', { outputId: preview.outputId, query: 'ASSERT', limit: 27 });
    expect(commandProjection((result.content[0] as { text: string }).text)).toEqual({ workspace: 'working', outputId: preview.outputId, recorded: true,
      ...facts, status: 'failed', truncated: true, startCharacter: 11000, endCharacter: 11027, totalCharacters: output.length,
      nextOffset: 11027, matched: true, output: 'ASSERT expected 23, got 19\n' });
    expect(result.details).not.toHaveProperty('codingExecutionSucceeded');
    expect(calls.filter(call => call.command.operation === 'exec')).toHaveLength(1);
    await expect(tool('write').execute('stale', { path: 'answer.ts', content: 'unsafe' })).rejects.toThrow('version_conflict');
    await expect(tool('write').execute('unread', { path: 'generated.ts', content: 'unsafe' })).rejects.toThrow('version_conflict');
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe('changed by command');
    expect(await readFile(join(root, 'generated.ts'), 'utf8')).toBe('created but unread');
    expect(audit.records.filter(item => item.kind === 'finish')).toHaveLength(5);
  });

  it('keeps parent and child outputs private, expires references on release, and audits unavailable reads', async () => {
    const { tool, runtime, calls, audit } = await fixture({ output: 'x'.repeat(8000) });
    const result = await tool('bash').execute('parent-output', { command: 'inspect' });
    const { outputId } = commandProjection((result.content[0] as { text: string }).text);
    runtime.bindBudgetScope('shared', { maxCalls: 12 });
    runtime.attachBudgetScope('child', 'shared');
    runtime.bindCodingChild('child', { chatRequestId: 'coding-request', childRunId: 'child', editable: true });
    const child = runtime.createAgentTools({ traceId: 'child', actor: 'child_agent' });
    await expect(child.find(t => t.name === 'read_command_output')!.execute('foreign', { outputId })).rejects.toThrow('content_unavailable');
    await expect(tool('read_command_output').execute('bad-offset', { outputId, offset: 8001 })).rejects.toThrow('invalid_input');
    expect(runtime.releaseTrace('coding-request')).toBe(true);
    const next = runtime.createAgentTools({ traceId: 'coding-request', actor: 'main_agent', coding: { chatRequestId: 'coding-request', editable: true } });
    await expect(next.find(t => t.name === 'read_command_output')!.execute('expired', { outputId })).rejects.toThrow('content_unavailable');
    expect(calls).toHaveLength(1);
    expect(audit.records.filter(item => item.kind === 'finish').map(item => item.record)).toEqual([
      expect.objectContaining({ status: 'completed' }), expect.objectContaining({ status: 'failed', failure: expect.objectContaining({ code: 'content_unavailable' }) }),
      expect.objectContaining({ status: 'failed', failure: expect.objectContaining({ code: 'invalid_input' }) }), expect.objectContaining({ status: 'failed', failure: expect.objectContaining({ code: 'content_unavailable' }) }),
    ]);
  });

  it('retains the executed command facts when storage fails, without publishing a dangling reference', async () => {
    const { tool, calls } = await fixture({ output: 'x'.repeat(12000), exitCode: 7 });
    vi.spyOn(CommandOutputStore.prototype, 'put').mockImplementation(() => { throw new Error('retention failed'); });
    const result = await tool('bash').execute('once', { command: 'apply and check' });
    const preview = commandProjection((result.content[0] as { text: string }).text);
    expect(preview).toMatchObject({ status: 'failed', exitCode: 7, timedOut: false, truncated: false, outputAvailable: false });
    expect(preview).not.toHaveProperty('outputId');
    expect(preview.notice).toContain('command already ran');
    expect(calls).toHaveLength(1);
  });

  it('does not publish an old in-flight command output into a rebound trace', async () => {
    let started!: () => void, settle!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const pending = new Promise<void>(resolve => { settle = resolve; });
    const { runtime, calls } = await fixture({ output: 'x'.repeat(12000), beforeExec: async () => { started(); await pending; } });
    runtime.bindBudgetScope('scope', { maxCalls: 12 });
    const bind = () => {
      runtime.attachBudgetScope('child', 'scope');
      runtime.bindCodingChild('child', { chatRequestId: 'coding-request', childRunId: 'child', editable: true });
      return runtime.createAgentTools({ traceId: 'child', actor: 'child_agent' });
    };
    const old = bind();
    const executing = old.find(t => t.name === 'bash')!.execute('late', { command: 'run once' });
    await entered;
    const queued = old.find(t => t.name === 'bash')!.execute('queued', { command: 'must not run' });
    const rejected = expect(queued).rejects.toThrow('scope_closed');
    await new Promise(resolve => setImmediate(resolve));
    expect(runtime.releaseTrace('child')).toBe(true);
    bind();
    settle();
    const result = await executing;
    await rejected;
    const preview = commandProjection((result.content[0] as { text: string }).text);
    expect(preview).toMatchObject({ status: 'completed', exitCode: 0, outputAvailable: false });
    expect(preview).not.toHaveProperty('outputId');
    expect(calls).toHaveLength(1);
  });

  it('does not retry unknown mutation results and excludes mutations for read-only or non-main bindings', async () => {
    const { calls, runtime, tool } = await fixture({ failWrite: true });
    await expect(tool('write').execute('unknown-write', { path: 'new.txt', content: 'fixture 83' })).rejects.toThrow(/execution_unknown/u);
    expect(calls).toHaveLength(1);
    for (const actor of ['main_agent', 'child_agent', 'capability', 'direct_ui'] as const) {
      if (actor === 'child_agent') {
        expect(() => runtime.createAgentTools({ traceId: actor, actor, coding: { chatRequestId: actor, editable: true } })).toThrow('child_coding_binding_requires_coordinator');
        continue;
      }
      const tools = runtime.createAgentTools({ traceId: actor, actor, coding: { chatRequestId: actor, editable: actor !== 'main_agent' } });
      expect(tools.filter(item => ['edit', 'write', 'bash', 'read_command_output'].includes(item.name))).toEqual([]);
    }
  });

  it('does not let a child read supply the parent overwrite version and reads the parent current copy', async () => {
    const { root, runtime, tool, calls } = await fixture();
    runtime.bindBudgetScope('collaboration', { maxCalls: 10 });
    runtime.attachBudgetScope('child', 'collaboration');
    runtime.bindCodingChild('child', { chatRequestId: 'coding-request' });
    const child = runtime.createAgentTools({ traceId: 'child', actor: 'child_agent' });
    const read = child.find(item => item.name === 'read')!;
    await read.execute('read-call', { path: 'answer.ts' });
    await expect(tool('write').execute('parent-unread-overwrite', { path: 'answer.ts', content: 'forbidden' })).rejects.toThrow('version_conflict');
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe(original);
    await tool('read').execute('read-call', { path: 'answer.ts' });
    await tool('write').execute('parent-write', { path: 'answer.ts', content: 'current working copy 97\n' });
    expect(JSON.stringify(await read.execute('reread-call', { path: 'answer.ts' }))).toContain('current working copy 97');
    expect(calls.filter(call => call.command.operation === 'read_page').map(call => call.toolCallId)).toEqual(['child:read-call', 'read-call', 'child:reread-call']);
  });

  it('bounds UTF-8 write bytes and revokes captured mutation tools when the request ends', async () => {
    const { calls, runtime, tool } = await fixture();
    await expect(tool('write').execute('large-write', { path: 'large.txt', content: '\u754c'.repeat(400000) })).rejects.toThrow(/response_too_large/u);
    expect(calls).toEqual([]);
    expect(runtime.releaseTrace('coding-request')).toBe(true);
    await expect(tool('write').execute('late-write', { path: 'new.txt', content: 'late data' })).rejects.toThrow(/permission_denied/u);
    expect(calls).toEqual([]);
  });
});
