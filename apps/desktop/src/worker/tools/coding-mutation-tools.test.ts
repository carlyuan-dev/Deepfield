import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeAuditSink } from '@deepfield/base/tools/runtime';
import { createToolRuntime } from './tool-runtime.js';
import { successfulToolOutput } from './pi-tool-adapter.js';
import type { HostClient } from '../host-client.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const original = '\uFEFFfunction answer() {\r\n  return 19;\r\n}\r\n// untouched fixture 43\r\n';

async function fixture(options: { editable?: boolean; output?: string; exitCode?: number; timedOut?: boolean; truncated?: boolean; failWrite?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'coding-pi-adapter-')); roots.push(root);
  await writeFile(join(root, 'answer.ts'), original);
  const versions = new Map<string, string>();
  const calls: any[] = [];
  const host = { request: async (_method: string, payload: any) => {
    calls.push(payload);
    const command = payload.command;
    if (command.operation === 'exec') {
      versions.clear();
      return { result: { exitCode: options.exitCode ?? 0, timedOut: options.timedOut ?? false, output: options.output ?? 'verification fixture 53\n', truncated: options.truncated ?? false } };
    }
    const path = join(root, command.path);
    if (command.operation === 'read') {
      try {
        const text = await readFile(path, 'utf8'); versions.set(command.path, sha(text));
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

  it('rejects a stale whole-file overwrite and requires another read after command execution', async () => {
    const { root, tool } = await fixture();
    await tool('read').execute('initial-read', { path: 'answer.ts' });
    await writeFile(join(root, 'answer.ts'), 'external version 67');
    await expect(tool('write').execute('stale-write', { path: 'answer.ts', content: 'stale replacement' })).rejects.toThrow(/version_conflict/u);
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe('external version 67');
    await tool('read').execute('refresh-read', { path: 'answer.ts' });
    await tool('bash').execute('invalidate-read', { command: 'verification fixture', timeout: 1 });
    await expect(tool('write').execute('write-after-command', { path: 'answer.ts', content: 'unverified replacement' })).rejects.toThrow(/version_conflict/u);
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe('external version 67');
  });

  it.each([{ exitCode: 7, timedOut: false }, { exitCode: -9, timedOut: true }])('preserves command failure facts and output: %j', async receipt => {
    const { calls, runtime, tool } = await fixture({ ...receipt, output: 'assertion failed: expected 23, got 19\n' });
    const result = await tool('bash').execute('bash-call', { command: 'run project checks', timeout: 3 });
    expect(result.details).toMatchObject({ codingExecutionSucceeded: false });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ ...receipt, output: 'assertion failed: expected 23, got 19\n', truncated: false, status: 'failed' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ chatRequestId: 'coding-request', toolCallId: 'bash-call', command: { operation: 'exec', command: 'run project checks', timeoutSeconds: 3 } });
    const definition = runtime.registry.list().find(definition => definition.identity.name === 'bash')!;
    expect(definition.effect).toBe('project.execute');
    expect(definition.timeoutMs).toBeGreaterThanOrEqual(50_000);
  });

  it('keeps host-truncated command output without depending on a real temporary log or shell', async () => {
    const output = 'output fixture\n'.repeat(4000);
    const { root, tool } = await fixture({ output, truncated: true });
    const result = await tool('bash').execute('large-output', { command: 'produce output', timeout: 1 });
    expect(result.details).toMatchObject({ codingExecutionSucceeded: true });
    const projected = JSON.parse((result.content[0] as { text: string }).text);
    expect(projected).toMatchObject({ truncated: true, status: 'completed', modelTruncated: true, omittedCharacters: output.length - 10000 });
    expect(projected.output.startsWith(output.slice(0, 5000))).toBe(true);
    expect(projected.output.endsWith(output.slice(-5000))).toBe(true);
    expect(projected.output.length).toBeLessThan(10200);
    expect(projected.output).toContain(`${output.length - 10000} characters omitted`);
    expect(projected.notice).toMatch(/execution.*truncated/u);
    expect(projected.notice).toMatch(/read.*offset.*limit/u);
    expect(successfulToolOutput(result)).toEqual({ output, exitCode: 0, timedOut: false, truncated: true, status: 'completed' });
    expect((result.content[0] as { text: string }).text).not.toContain('/tool-output/');
    expect(await readFile(join(root, 'answer.ts'), 'utf8')).toBe(original);
  });

  it('bounds long failed command feedback while retaining the complete execution receipt', async () => {
    const output = 'command start\n' + 'middle content\n'.repeat(3000) + '\nassertion failed at the end';
    const { tool } = await fixture({ output, exitCode: 7 });
    const result = await tool('bash').execute('long-failure', { command: 'run checks' });
    const receipt = { output, exitCode: 7, timedOut: false, truncated: false, status: 'failed' };
    const projected = JSON.parse((result.content[0] as { text: string }).text);
    expect(projected).toMatchObject({ exitCode: 7, timedOut: false, status: 'failed', truncated: false, modelTruncated: true, omittedCharacters: output.length - 10000 });
    expect(projected.output.startsWith(output.slice(0, 5000))).toBe(true);
    expect(projected.output.endsWith(output.slice(-5000))).toBe(true);
    expect(projected.output.length).toBeLessThan(10200);
    expect(successfulToolOutput(result)).toEqual(receipt);
  });

  it.each([9999, 10000])('preserves command output at %i characters without model truncation', async length => {
    const output = 'x'.repeat(length);
    const { tool } = await fixture({ output });
    const result = await tool('bash').execute('boundary-output', { command: 'inspect source' });
    const receipt = { output, exitCode: 0, timedOut: false, truncated: false, status: 'completed' };
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(receipt);
    expect(successfulToolOutput(result)).toEqual(receipt);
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
      expect(tools.filter(item => ['edit', 'write', 'bash'].includes(item.name))).toEqual([]);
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
    expect(calls.filter(call => call.command.operation === 'read').map(call => call.toolCallId)).toEqual(['child:read-call', 'read-call', 'child:reread-call']);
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
