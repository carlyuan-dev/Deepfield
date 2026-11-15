import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { FakeAuditSink } from '@deepfield/base/tools/runtime';
import type { HostClient } from '../host-client.js';
import { createPiAgentExecutor, type PiAgentExecutorOptions } from './pi-execution-policy.js';
import type { PiExecutionEvent } from './pi-execution-contract.js';
import { createExecutionHandoff } from './execution-handoff.js';
import { createToolRuntime } from '../tools/tool-runtime.js';
import { createPiChatAgent, type PiRunDiagnostic } from './pi-chat-agent.js';
import { assistant, capture, makeRecordingInstalledPiRuntime, request } from './pi-chat-agent-test-helpers.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const call = (name: string, args: object, id = name) => assistant('', { content: [{ type: 'toolCall', id, name, arguments: args }], stopReason: 'toolUse' });

async function fixture(responses: Parameters<typeof makeRecordingInstalledPiRuntime>[0], options: { bashFailure?: 'exit' | 'timeout'; editable?: boolean; maxTurns?: number; onCommand?: () => void; audit?: FakeAuditSink } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'coding-completion-')); roots.push(root);
  await writeFile(join(root, 'answer.txt'), '1\n');
  const commands: string[] = [];
  const host = { request: async (_method: string, payload: any) => {
    const command = payload.command;
    if (command.operation === 'read') {
      const text = await readFile(join(root, command.path), 'utf8');
      return { result: { text, version: createHash('sha256').update(text).digest('hex') } };
    }
    if (command.operation === 'write') {
      await writeFile(join(root, command.path), command.text);
      return { result: { version: createHash('sha256').update(command.text).digest('hex') } };
    }
    if (command.operation === 'exec') {
      commands.push(command.command);
      if (options.bashFailure) return { result: { exitCode: 1, timedOut: options.bashFailure === 'timeout', output: 'fixture check failed', truncated: false } };
      const output = await promisify(execFile)('/bin/sh', ['-c', command.command], { cwd: root });
      options.onCommand?.();
      return { result: { exitCode: 0, timedOut: false, output: output.stdout + output.stderr, truncated: false } };
    }
    throw new Error('unsupported fixture operation');
  } } as unknown as HostClient;
  const audit = options.audit ?? new FakeAuditSink();
  const sessions = createToolRuntime({ audit, codingHost: host });
  const recording = makeRecordingInstalledPiRuntime(responses);
  const diagnostics: PiRunDiagnostic[] = [];
  const input = request();
  input.context.coding = { workspaceId: 'w', generation: 'g', name: 'fixture', editable: options.editable ?? true };
  input.toolAccess.maxAgentTurns = options.maxTurns ?? 8;
  const agent = createPiChatAgent(recording.runtime, [], undefined, {}, sessions, undefined, undefined, 'main_agent', diagnostic => diagnostics.push(diagnostic));
  return { root, commands, recording, diagnostics, input, agent, audit, sessions };
}

it('ends after actual Pi edit and successful verification without reopening the completed task or spending its reserved turn', async () => {
  const f = await fixture([
    call('read', { path: 'answer.txt' }),
    call('edit', { path: 'answer.txt', edits: [{ oldText: '1', newText: '42' }] }),
    call('bash', { command: 'test "$(cat answer.txt)" = 42 && echo verified' }),
    assistant('Changed answer to 42; the targeted verification passed.'),
    call('bash', { command: 'echo unnecessary-recheck' }, 'reopened'),
    assistant('Rechecked.'),
  ], { maxTurns: 6 });
  const result = await capture(f.agent, undefined, f.input);
  expect(await readFile(join(f.root, 'answer.txt'), 'utf8')).toBe('42\n');
  expect(result.error).toBeUndefined();
  expect(result.events.at(-1)).toMatchObject({ type: 'completed', text: 'Changed answer to 42; the targeted verification passed.' });
  expect(f.recording.requests).toHaveLength(4);
  expect(f.commands).toEqual(['test "$(cat answer.txt)" = 42 && echo verified']);
});

it('still corrects a future-action response after reading but performing no execution', async () => {
  const f = await fixture([
    call('read', { path: 'answer.txt' }), assistant('接下来我会修改文件并测试。'),
    call('edit', { path: 'answer.txt', edits: [{ oldText: '1', newText: '42' }] }),
    call('bash', { command: 'test "$(cat answer.txt)" = 42' }), assistant('修改及验证完成。'),
  ]);
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(await readFile(join(f.root, 'answer.txt'), 'utf8')).toBe('42\n');
  expect(f.recording.requests).toHaveLength(5);
  expect(JSON.stringify(f.recording.requests[2]!.messages)).toContain('宿主完成性自检');
  expect(f.diagnostics[0]).toMatchObject({ codingCompletionCheck: { reason: 'no_successful_execution', turn: 2, remainingToolDecisionTurns: 5 } });
  expect(JSON.stringify(f.diagnostics)).not.toContain('answer.txt');
});

it.each(['exit', 'timeout'] as const)('does not treat a %s bash receipt as successful execution', async bashFailure => {
  const f = await fixture([call('bash', { command: 'false' }), assistant('我会继续修复。'), assistant('受阻，检查未通过。')], { bashFailure });
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(f.recording.requests).toHaveLength(3);
  expect(JSON.stringify(f.recording.requests[2]!.messages)).toContain('宿主完成性自检');
});

it('keeps successful inspection commands distinct from actual file changes', async () => {
  const f = await fixture([call('bash', { command: 'cat answer.txt' }), assistant('Read the current value; no changes made.')]);
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(f.recording.requests).toHaveLength(2);
  expect(await readFile(join(f.root, 'answer.txt'), 'utf8')).toBe('1\n');
});

it('does not add completion checks for read-only browsing or after cancellation', async () => {
  const readOnly = await fixture([assistant('项目概览。')], { editable: false });
  expect((await capture(readOnly.agent, undefined, readOnly.input)).error).toBeUndefined();
  expect(readOnly.recording.requests).toHaveLength(1);
  const controller = new AbortController();
  const cancelled = await fixture([call('bash', { command: 'true' }), assistant('已完成。')], { onCommand: () => controller.abort() });
  const result = await capture(cancelled.agent, controller.signal, cancelled.input);
  expect(result.error).toBeDefined();
  expect(cancelled.recording.requests).toHaveLength(1);
  expect(result.events.some(event => event.type === 'completed')).toBe(false);
});


it('submits actual file changes and summary through finish_coding without another model request', async () => {
  const summary = 'Changed answer to 42. No checks were requested.';
  const f = await fixture([
    call('read', { path: 'answer.txt' }),
    call('edit', { path: 'answer.txt', edits: [{ oldText: '1', newText: '42' }] }),
    call('finish_coding', { summary }), assistant('unwanted model summary'),
  ]);
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(await readFile(join(f.root, 'answer.txt'), 'utf8')).toBe('42\n');
  expect(f.recording.requests).toHaveLength(3);
  expect(result.events.at(-1)).toMatchObject({ type: 'completed', text: summary });
  expect(f.diagnostics[0]?.outputChars).toBe(summary.length);
  expect(result.events).toContainEqual(expect.objectContaining({ type: 'text_delta', delta: summary }));
  expect(f.audit.records).toContainEqual({ kind: 'finish', record: expect.objectContaining({ status: 'completed', budgetConsumed: true }) });
  expect(f.commands).toEqual([]);
});

it.each(['finish-first', 'bash-first', 'duplicate'] as const)('rejects the entire %s mixed finish batch before any side effects', async order => {
  const finish = { type: 'toolCall' as const, id: 'finish', name: 'finish_coding', arguments: { summary: 'finished' } };
  const bash = { type: 'toolCall' as const, id: 'bash', name: 'bash', arguments: { command: 'echo changed > answer.txt' } };
  const content = order === 'finish-first' ? [finish, bash] : order === 'bash-first' ? [bash, finish] : [finish, { ...finish, id: 'finish2' }];
  const f = await fixture([assistant('', { content, stopReason: 'toolUse' }), call('finish_coding', { summary: 'No changes made.' }, 'retry')]);
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(f.commands).toEqual([]);
  expect(await readFile(join(f.root, 'answer.txt'), 'utf8')).toBe('1\n');
  expect(f.recording.requests).toHaveLength(2);
  expect(result.events.at(-1)).toMatchObject({ type: 'completed', text: 'No changes made.' });
  for (const toolCall of content) {
    expect(result.events).toContainEqual(expect.objectContaining({ type: 'tool_activity', toolCallId: toolCall.id, status: 'failed' }));
    expect(f.audit.records).toContainEqual({ kind: 'synthetic', record: expect.objectContaining({ toolCallId: toolCall.id, status: 'failed', errorCode: 'invalid_input', budgetConsumed: false }) });
  }
});

it('does not expose finish_coding to read-only requests or accept it on the reserved final turn', async () => {
  const readOnly = await fixture([assistant('Overview.')], { editable: false });
  await capture(readOnly.agent, undefined, readOnly.input);
  expect(readOnly.recording.requests[0]!.tools?.map(tool => tool.name)).not.toContain('finish_coding');
  const final = await fixture([call('finish_coding', { summary: 'forged final' })], { maxTurns: 1 });
  const result = await capture(final.agent, undefined, final.input);
  expect(result.error).toBeDefined();
  expect(result.events.some(event => event.type === 'completed')).toBe(false);
});


it('rejects a failed finish audit instead of accepting the summary', async () => {
  const audit = new FakeAuditSink({ failFinishOnce: true });
  const f = await fixture([call('finish_coding', { summary: 'must not deliver' }), assistant('', { stopReason: 'error' })], { audit });
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeDefined();
  expect(f.recording.requests).toHaveLength(2);
  expect(result.events.some(event => event.type === 'completed')).toBe(false);
  expect(audit.records).toContainEqual({ kind: 'finish', record: expect.objectContaining({ status: 'failed', failure: expect.objectContaining({ code: 'audit_failed' }) }) });
});

it('does not deliver a finish summary after cancellation during audit persistence', async () => {
  const audit = new FakeAuditSink({ deferFinish: true });
  const f = await fixture([call('finish_coding', { summary: 'must not deliver' })], { audit });
  const controller = new AbortController();
  const running = capture(f.agent, controller.signal, f.input);
  await audit.finishSeen();
  controller.abort();
  audit.releaseFinish();
  const result = await running;
  expect(result.error).toBeDefined();
  expect(result.events.some(event => event.type === 'completed')).toBe(false);
  expect(f.recording.requests).toHaveLength(1);
});

async function direct(f: Awaited<ReturnType<typeof fixture>>, options: PiAgentExecutorOptions, signal = new AbortController().signal) {
  const events: PiExecutionEvent[] = [];
  const executor = createPiAgentExecutor({ runtime: f.recording.runtime, getApiKey: async () => 'fixture', createSearchProvider: () => { throw new Error('no network'); } }, {
    coding: true,
    toolSessions: { ...f.sessions, createAgentTools: context => f.sessions.createAgentTools({ ...context, coding: { chatRequestId: f.input.requestId, editable: true } }) },
    ...options,
  });
  let error: unknown;
  try {
    await executor.run({ ...f.input, systemPrompt: f.input.context.systemPrompt, contextMessages: [] },
      () => ({ messages: [], basePromptParts: [], finalizationPromptParts: [], sessionId: 'fixture' }), event => events.push(event), signal);
  } catch (caught) { error = caught; }
  return { events, error };
}

it.each(['pending-before', 'pending-during', 'handoff-before', 'handoff-during'] as const)('keeps %s from becoming a completed finish', async mode => {
  const during = mode.endsWith('during');
  const audit = new FakeAuditSink(during ? { deferFinish: true } : {});
  const f = await fixture([call('finish_coding', { summary: 'must not deliver' }), assistant('', { stopReason: 'error' })], { audit });
  const handoff = createExecutionHandoff();
  let pending = mode === 'pending-before';
  if (mode === 'handoff-before') handoff.request();
  const running = direct(f, { hasPendingMessages: () => pending, handoff });
  if (during) {
    await audit.finishSeen();
    if (mode === 'handoff-during') handoff.request();
    else pending = true;
    audit.releaseFinish();
  }
  const result = await running;
  expect(result.events.some(event => event.type === 'completed')).toBe(false);
  expect(f.recording.requests).toHaveLength(mode.startsWith('handoff') ? 1 : 2);
  if (mode.startsWith('handoff')) expect(result.events.at(-1)).toMatchObject({ type: 'handed_off' });
  else expect(result.error).toBeDefined();
});
