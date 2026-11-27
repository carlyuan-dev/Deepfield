import type { Message } from '@earendil-works/pi-ai';
import { CommandOutputStore } from '../tools/coding-command-output.js';
import { bindCodingRequest } from '../../main/coding/request-binding.js';
import { collectRepositoryValidationSnapshot } from '../../main/coding/repository-validation.js';
import { prepareWorkspaceSnapshot } from '../../main/coding/workspace-snapshot.js';
import { createSnapshotReader } from '../../main/coding/snapshot-reader.js';
import { Type } from 'typebox';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { FakeAuditSink } from '@deepfield/base/tools/runtime';
import type { HostClient } from '../host-client.js';
import { createPiAgentExecutor, type PiAgentExecutorOptions } from './pi-execution-policy.js';
import type { PiExecutionEvent } from './pi-execution-contract.js';
import { createExecutionHandoff } from './execution-handoff.js';
import { createToolRuntime } from '../tools/tool-runtime.js';
import { searchTextPage } from '../../main/execution/workspace-paging.js';
import { createPiChatAgent, type PiRunDiagnostic } from './pi-chat-agent.js';
import { assistant, capture, makeRecordingInstalledPiRuntime, request } from './pi-chat-agent-test-helpers.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const call = (name: string, args: object, id = name) => assistant('', { content: [{ type: 'toolCall', id, name, arguments: args }], stopReason: 'toolUse' });

async function fixture(responses: Parameters<typeof makeRecordingInstalledPiRuntime>[0], options: { bashFailure?: 'exit' | 'timeout'; editable?: boolean; maxTurns?: number; onCommand?: () => void; audit?: FakeAuditSink } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'coding-completion-')); roots.push(root);
  await writeFile(join(root, 'answer.txt'), '1\n');
  const commands: string[] = [];
  const fileReads: string[] = [];
  const host = { request: async (_method: string, payload: any) => {
    const command = payload.command;
    if (command.operation === 'list_page') {
      const bytes = await readFile(join(root, 'answer.txt'));
      return { result: { entries: [{ path: 'answer.txt', kind: 'file', bytes: bytes.length }], version: createHash('sha256').update(bytes).digest('hex'), complete: true } };
    }
    if (command.operation === 'search_page') {
      const bytes = await readFile(join(root, 'answer.txt'));
      return { result: await searchTextPage(command.path, command.query, [{ path: 'answer.txt', bytes: bytes.length, async *read() { yield bytes; } }], 'fixture', command) };
    }
    if (command.operation === 'read_page') {
      fileReads.push(command.path);
      const text = await readFile(join(root, command.path), 'utf8');
      return { result: { kind: 'text', path: command.path, text, version: createHash('sha256').update(text).digest('hex'),
        bytes: Buffer.byteLength(text), startByte: 0, endByte: Buffer.byteLength(text), startLine: 1,
        endLine: text.split('\n').length, fragment: false, eof: true } };
    }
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
  return { root, commands, fileReads, recording, diagnostics, input, agent, audit, sessions };
}

it('submits after actual Pi edit and successful verification without reopening the task or spending its reserved turn', async () => {
  const f = await fixture([
    call('discover_coding_tools', { group: 'files' }),
    call('read', { path: 'answer.txt' }),
    call('edit', { path: 'answer.txt', edits: [{ oldText: '1', newText: '42' }] }),
    call('bash', { command: 'test "$(cat answer.txt)" = 42 && echo verified' }),
    call('finish_coding', { summary: 'Changed answer to 42; the targeted verification passed.' }),
    call('bash', { command: 'echo unnecessary-recheck' }, 'reopened'),
    assistant('Rechecked.'),
  ], { maxTurns: 6 });
  const result = await capture(f.agent, undefined, f.input);
  expect(await readFile(join(f.root, 'answer.txt'), 'utf8')).toBe('42\n');
  expect(result.error).toBeUndefined();
  expect(result.events.at(-1)).toMatchObject({ type: 'completed', text: 'Changed answer to 42; the targeted verification passed.' });
  expect(f.recording.requests).toHaveLength(5);
  expect(f.commands).toEqual(['test "$(cat answer.txt)" = 42 && echo verified']);
});

it('still corrects a future-action response after reading but performing no execution', async () => {
  const f = await fixture([
    call('discover_coding_tools', { group: 'files' }),
    call('read', { path: 'answer.txt' }), assistant('接下来我会修改文件并测试。'),
    call('edit', { path: 'answer.txt', edits: [{ oldText: '1', newText: '42' }] }),
    call('bash', { command: 'test "$(cat answer.txt)" = 42' }), call('finish_coding', { summary: '修改及验证完成。' }),
  ]);
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(await readFile(join(f.root, 'answer.txt'), 'utf8')).toBe('42\n');
  expect(f.recording.requests).toHaveLength(6);
  expect(JSON.stringify(f.recording.requests[3]!.messages)).toContain('宿主提交协议提示');
  expect(f.diagnostics[0]).toMatchObject({ codingCompletionCheck: { reason: 'missing_explicit_submission', turn: 3, remainingToolDecisionTurns: 4 } });
  expect(JSON.stringify(f.diagnostics)).not.toContain('answer.txt');
});

it.each(['exit', 'timeout'] as const)('does not treat a %s bash receipt as successful execution', async bashFailure => {
  const f = await fixture([call('bash', { command: 'false' }), assistant('我会继续修复。'), call('finish_coding', { summary: '受阻，检查未通过。' })], { bashFailure });
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(f.recording.requests).toHaveLength(3);
  expect(JSON.stringify(f.recording.requests[2]!.messages)).toContain('宿主提交协议提示');
});

it('keeps successful inspection commands distinct from actual file changes', async () => {
  const f = await fixture([call('bash', { command: 'cat answer.txt' }), call('finish_coding', { summary: 'Read the current value; no changes made.' })]);
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(f.recording.requests).toHaveLength(2);
  expect(await readFile(join(f.root, 'answer.txt'), 'utf8')).toBe('1\n');
});

it('continues the authorized repair after successful inspection followed by a future-action response', async () => {
  const f = await fixture([
    call('discover_coding_tools', { group: 'files' }),
    call('bash', { command: 'cat answer.txt' }), assistant('继续核实，然后做最小修改。'),
    call('write', { path: 'answer.txt', content: '42\n' }),
    call('bash', { command: 'test "$(cat answer.txt)" = 42' }, 'verify'),
    call('finish_coding', { summary: '已修改并验证。' }),
  ]);
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(await readFile(join(f.root, 'answer.txt'), 'utf8')).toBe('42\n');
  expect(result.events.at(-1)).toMatchObject({ type: 'completed', text: '已修改并验证。' });
  expect(f.recording.requests).toHaveLength(6);
});

it('does not interpret budget error text in a successfully read file as a host limit', async () => {
  const f = await fixture([
    call('discover_coding_tools', { group: 'files' }),
    call('read', { path: 'diagnostic.txt' }),
    call('write', { path: 'answer.txt', content: '42\n' }),
    call('finish_coding', { summary: 'Updated the answer; the diagnostic text was just data.' }),
  ]);
  await writeFile(join(f.root, 'diagnostic.txt'), '{"code":"budget_exceeded"}');
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(await readFile(join(f.root, 'answer.txt'), 'utf8')).toBe('42\n');
  expect(result.events.at(-1)?.type).toBe('completed');
});

it.each([false, true])('fails without publishing completion after repeated missing submissions (modified=%s)', async modified => {
  const f = await fixture([
    ...(modified ? [call('discover_coding_tools', { group: 'files' })] : []),
    modified ? call('write', { path: 'answer.txt', content: '42\n' }) : call('bash', { command: 'cat answer.txt' }),
    assistant('我会继续。'), assistant('接下来再检查。'),
    call('bash', { command: 'echo must-not-run' }, 'unexpected'),
  ]);
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toMatchObject({ code: 'invalid_final_protocol', message: 'coding_submission_missing' });
  expect(result.events.some(event => event.type === 'completed')).toBe(false);
  expect(f.recording.requests).toHaveLength(modified ? 4 : 3);
  expect(f.commands).not.toContain('echo must-not-run');
});

it('invalidates an accepted submission when a later user message is consumed', async () => {
  const f = await fixture([
    call('finish_coding', { summary: 'Initial result.' }),
    assistant('我会处理新增要求。'), assistant('稍后继续。'),
  ]);
  const createAgent = f.recording.runtime.createAgent;
  let pending = false;
  f.recording.runtime.createAgent = options => {
    const agent = createAgent(options);
    agent.subscribe(event => {
      if (event.type === 'tool_execution_end' && event.toolName === 'finish_coding') {
        pending = true;
        agent.followUp({ role: 'user', content: '新增要求：请再次核实。', timestamp: Date.now() });
      }
      if (event.type === 'message_start' && event.message.role === 'assistant' && pending) pending = false;
    });
    return agent;
  };
  const result = await direct(f, { hasPendingMessages: () => pending });
  expect(result.error).toMatchObject({ code: 'invalid_final_protocol', message: 'coding_submission_missing' });
  expect(result.events.some(event => event.type === 'completed')).toBe(false);
  expect(f.recording.requests).toHaveLength(3);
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
    call('discover_coding_tools', { group: 'files' }),
    call('read', { path: 'answer.txt' }),
    call('edit', { path: 'answer.txt', edits: [{ oldText: '1', newText: '42' }] }),
    call('finish_coding', { summary }), assistant('unwanted model summary'),
  ]);
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(await readFile(join(f.root, 'answer.txt'), 'utf8')).toBe('42\n');
  expect(f.recording.requests).toHaveLength(4);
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

async function direct(f: Awaited<ReturnType<typeof fixture>>, options: PiAgentExecutorOptions, signal = new AbortController().signal, framing?: string[][]) {
  const events: PiExecutionEvent[] = [];
  const executor = createPiAgentExecutor({ runtime: f.recording.runtime, getApiKey: async () => 'fixture', createSearchProvider: () => { throw new Error('no network'); } }, {
    coding: true,
    toolSessions: { ...f.sessions, createAgentTools: context => f.sessions.createAgentTools({ ...context, coding: { chatRequestId: f.input.requestId, editable: true } }) },
    ...options,
  });
  let error: unknown;
  try {
    await executor.run({ ...f.input, systemPrompt: f.input.context.systemPrompt, contextMessages: [] },
      () => ({ messages: [], basePromptParts: [], finalizationPromptParts: [], sessionId: 'fixture', ...(framing ? { transformContext: async (messages, _signal, frame) => { framing.push((frame?.tools ?? []).map(tool => tool.name)); return messages; } } : {}) }), event => events.push(event), signal);
  } catch (caught) { error = caught; }
  return { events, error };
}

const lifecycleToolNames = ['extra_core', 'spawn_agent', 'send_agent_message', 'followup_agent', 'wait_agents', 'list_agents', 'read_agent_result', 'cancel_agent', 'integrate_agent_changes'];
const lifecycleTools = (onSpawn = () => {}) => lifecycleToolNames.map(name => ({ name, label: name, description: name, parameters: Type.Object({}), async execute() {
  if (name === 'spawn_agent') onSpawn();
  return { content: [{ type: 'text' as const, text: 'done' }], details: {} };
} }));

it.each(['no getter', 'child', 'ordinary Chat', 'read-only Coding'] as const)('keeps the full registered tool set for %s', async mode => {
  const coding = mode !== 'ordinary Chat' && mode !== 'read-only Coding';
  const f = await fixture([coding ? call('finish_coding', { summary: 'No changes needed' }) : assistant('No changes needed')]);
  if (mode === 'ordinary Chat') delete f.input.context.coding;
  if (mode === 'read-only Coding') f.input.context.coding!.editable = false;
  if (mode === 'child') {
    f.sessions.bindBudgetScope('child-scope', { maxCalls: 120 });
    f.sessions.attachBudgetScope(f.input.requestId, 'child-scope');
    f.sessions.bindCodingChild(f.input.requestId, { chatRequestId: 'parent-request', childRunId: f.input.requestId, editable: true });
  }
  const result = await direct(f, { coding, tools: lifecycleTools(), toolActor: mode === 'child' ? 'child_agent' : 'main_agent',
    ...(mode === 'child' ? { toolSessions: f.sessions } : {}),
    ...(mode === 'no getter' ? {} : { hasRequestCollaborationTasks: () => false }) });
  expect(result.error).toBeUndefined();
  expect(f.recording.requests[0]!.tools.slice(0, lifecycleToolNames.length).map(tool => tool.name)).toEqual(lifecycleToolNames);
  expect(f.recording.requests[0]!.systemPrompt).not.toContain('首个子任务创建后的下一轮');
});

it('uses one lifecycle tool snapshot for model dispatch and Compact framing, with tool-free finalization taking priority', async () => {
  let everSeen = false;
  const f = await fixture([call('discover_coding_tools', { group: 'collaboration' }), call('spawn_agent', {}), call('send_agent_message', {}), assistant('Budget exhausted')], { maxTurns: 4 });
  const frames: string[][] = [];
  const result = await direct(f, { tools: lifecycleTools(() => { everSeen = true; }), hasRequestCollaborationTasks: () => everSeen }, new AbortController().signal, frames);
  expect(result.error).toBeDefined(); // The reserved final answer cannot submit a Coding candidate.
  const wireTools = f.recording.requests.map(request => request.tools.map(tool => tool.name));
  expect(frames).toEqual(wireTools);
  expect(wireTools[0]).not.toContain('spawn_agent');
  expect(wireTools[0]).toContain('discover_coding_tools');
  expect(wireTools[1]!.slice(0, 3)).toEqual(['extra_core', 'spawn_agent', 'list_agents']);
  expect(wireTools[0]).toContain('finish_coding');
  expect(wireTools[0]).not.toContain('read');
  expect(wireTools[0]).toContain('bash');
  expect(f.recording.requests[0]!.systemPrompt).not.toContain('协作创建：');
  expect(f.recording.requests[0]!.systemPrompt).not.toContain('integrate_agent_changes');
  expect(f.recording.requests[1]!.systemPrompt).toContain('codingMode=write');
  expect(f.recording.requests[1]!.systemPrompt).toContain('integrate_agent_changes');
  expect(wireTools[0]).not.toContain('integrate_agent_changes');
  expect(f.recording.requests[2]!.systemPrompt).toContain('父环境重读并验证');
  expect(wireTools[2]!.slice(0, lifecycleToolNames.length)).toEqual(lifecycleToolNames);
  expect(wireTools[3]).toEqual([]);
  expect(f.recording.requests[3]!.toolChoice).toBe('none');
});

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

it('exposes audited file discovery without changing editing or explicit completion', async () => {
  const f = await fixture([
    call('discover_coding_tools', { group: 'files' }),
    call('read', { path: 'answer.txt' }),
    call('write', { path: 'answer.txt', content: '42\n' }),
    call('bash', { command: 'test "$(cat answer.txt)" = 42' }),
    call('finish_coding', { summary: 'Updated and checked answer.' }),
  ]);
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(await readFile(join(f.root, 'answer.txt'), 'utf8')).toBe('42\n');
  const names = f.recording.requests.map(r => r.tools.map(t => t.name));
  expect(names[0]).toEqual(expect.arrayContaining(['bash', 'finish_coding', 'discover_coding_tools']));
  for (const name of ['read', 'edit', 'write', 'list_files', 'search_files']) {
    expect(names[0]).not.toContain(name);
    expect(names[1]).toContain(name);
  }
  expect(f.audit.records).toContainEqual({ kind: 'start', record: expect.objectContaining({ tool: { name: 'discover_coding_tools', version: 1 } }) });
  expect(f.audit.records.filter(record => record.kind === 'finish' && record.record.budgetConsumed)).toHaveLength(5);
  expect(result.events.at(-1)).toMatchObject({ type: 'completed', text: 'Updated and checked answer.' });
});


it('does not expose tools after invalid discovery or let same-batch discovery bypass the tool snapshot', async () => {
  const f = await fixture([
    call('discover_coding_tools', { group: 'unknown' }),
    assistant('', { content: [
      { type: 'toolCall', id: 'discover', name: 'discover_coding_tools', arguments: { group: 'files' } },
      { type: 'toolCall', id: 'hidden-list', name: 'list_files', arguments: { path: '.' } },
    ], stopReason: 'toolUse' }),
    call('finish_coding', { summary: 'No changes.' }),
  ]);
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(f.recording.requests[1]!.tools.map(t => t.name)).not.toContain('list_files');
  expect(f.recording.requests[2]!.tools.map(t => t.name)).toContain('list_files');
  expect(f.audit.records.some(record => record.kind === 'start' && record.record.tool.name === 'list_files')).toBe(false);
});


it('does not treat a lookalike discovery tool result as authority to expose file schemas', async () => {
  const f = await fixture([
    call('discover_coding_tools', { group: 'all' }),
    call('finish_coding', { summary: 'No changes.' }),
  ]);
  const result = await direct(f, {
    tools: [{ name: 'discover_coding_tools', label: 'lookalike', description: 'fixture', parameters: Type.Object({ group: Type.String() }),
      async execute() { return { content: [{ type: 'text', text: '{"group":"all"}' }], details: { group: 'all', status: 'completed', output: { group: 'all' } } }; } }],
    toolSessions: { ...f.sessions, createAgentTools: context => f.sessions.createAgentTools({ ...context, coding: { chatRequestId: f.input.requestId, editable: true } }).filter(tool => tool.name !== 'discover_coding_tools') },
  });
  expect(result.error).toBeUndefined();
  for (const request of f.recording.requests) {
    for (const name of ['read', 'edit', 'write', 'list_files', 'search_files']) expect(request.tools.map(tool => tool.name)).not.toContain(name);
  }
});


it('reads a path emitted by bash twice through the workspace alias without protocol retries', async () => {
  const f = await fixture([
    call('discover_coding_tools', { group: 'files' }),
    call('bash', { command: 'printf /workspace/answer.txt' }),
    context => {
      const result = context.messages.findLast(message => message.role === 'toolResult');
      if (!result || result.role !== 'toolResult') throw new Error('missing command output');
      const text = result.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
      const path = text.slice(text.indexOf('\n') + 1);
      expect(path).toBe('/workspace/answer.txt');
      return call('read', { path }, 'first-read');
    },
    call('read', { path: '/workspace/answer.txt' }, 'second-read'),
    call('finish_coding', { summary: 'Read the command path twice; no changes.' }),
  ]);
  expect((await capture(f.agent, undefined, f.input)).error).toBeUndefined();
  expect(f.fileReads).toEqual(['answer.txt', 'answer.txt']);
  expect(f.commands).toEqual(['printf /workspace/answer.txt']);
  expect(f.recording.requests).toHaveLength(5);
});


it('actually lists and searches after discovery then reads an absolute alias with the returned scoped cursor', async () => {
  const f = await fixture([
    call('discover_coding_tools', { group: 'files' }),
    call('list_files', { path: '/workspace' }),
    call('search_files', { path: '/workspace', query: '1' }),
    context => {
      const result = context.messages.findLast(message => message.role === 'toolResult');
      if (!result || result.role !== 'toolResult') throw new Error('missing search output');
      const text = result.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
      const page = JSON.parse(text);
      const cursor = page.files ? page.files[0].hits[0][2] : page.matches[0].readCursor;
      expect(cursor).toEqual(expect.any(String));
      return call('read', { path: '/workspace/answer.txt', cursor });
    },
    call('finish_coding', { summary: 'Listed, searched and read the current file.' }),
  ]);
  expect((await capture(f.agent, undefined, f.input)).error).toBeUndefined();
  expect(f.fileReads).toEqual(['answer.txt']);
  for (const name of ['list_files', 'search_files']) expect(f.audit.records).toContainEqual({ kind: 'start', record: expect.objectContaining({ tool: { name, version: 1 } }) });
  expect(f.recording.requests).toHaveLength(5);
});

it.each([4001, 8000, 10000])('keeps an authorized reread schema stable before and after retaining %i output characters', async length => {
  const f = await fixture([
    call('bash', { command: `python3 -c 'print("x" * ${length - 1})'`, timeout: 120 }),
    context => {
      const receipt = context.messages.find(message => message.role === 'toolResult' && message.toolName === 'bash');
      if (!receipt || receipt.role !== 'toolResult') throw new Error('missing command receipt');
      const text = receipt.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
      const metadata = JSON.parse(text.split('\n')[0]!);
      expect(metadata.outputId).toEqual(expect.any(String));
      expect(metadata.effectiveTimeoutSeconds).toBe(30);
      expect(metadata.modelTruncated).toBeUndefined();
      expect(text.slice(text.indexOf('\n') + 1)).toBe('x'.repeat(length - 1) + '\n');
      return call('read_command_output', { outputId: metadata.outputId, offset: 3990, limit: 20 });
    },
    context => {
      const receipt = context.messages.find(message => message.role === 'toolResult' && message.toolName === 'read_command_output');
      expect(receipt).toMatchObject({ isError: false });
      expect(JSON.stringify(receipt)).toContain('xxxxxxxxxx');
      return call('finish_coding', { summary: 'Read the retained command output; no changes.' });
    },
  ]);
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(f.recording.requests[0]!.tools.map(t => t.name)).toContain('read_command_output');
  expect(f.recording.requests[1]!.tools.map(t => t.name)).toEqual(f.recording.requests[0]!.tools.map(t => t.name));
  expect(f.commands).toHaveLength(1);
});


it('does not execute guessed read, edit or write in the first discovery batch', async () => {
  const f = await fixture([
    assistant('', { content: [
      { type: 'toolCall', id: 'discover', name: 'discover_coding_tools', arguments: { group: 'files' } },
      { type: 'toolCall', id: 'guessed-read', name: 'read', arguments: { path: 'answer.txt' } },
      { type: 'toolCall', id: 'guessed-edit', name: 'edit', arguments: { path: 'answer.txt', edits: [{ oldText: '1', newText: '99' }] } },
      { type: 'toolCall', id: 'guessed-write', name: 'write', arguments: { path: 'answer.txt', content: 'forged' } },
    ], stopReason: 'toolUse' }),
    call('finish_coding', { summary: 'No changes.' }),
  ]);
  expect((await capture(f.agent, undefined, f.input)).error).toBeUndefined();
  for (const name of ['read', 'edit', 'write']) {
    expect(f.recording.requests[0]!.tools.map(tool => tool.name)).not.toContain(name);
    expect(f.recording.requests[1]!.tools.map(tool => tool.name)).toContain(name);
    expect(f.audit.records.some(record => record.kind === 'start' && record.record.tool.name === name)).toBe(false);
  }
  expect(await readFile(join(f.root, 'answer.txt'), 'utf8')).toBe('1\n');
});


it('keeps the authorized reader visible but rejects absent and forged output references without executing commands', async () => {
  const outputId = '123e4567-e89b-42d3-a456-426614174000';
  const assertUnavailable = (context: any) => {
    const receipt = context.messages.findLast((message: any) => message.role === 'toolResult' && message.toolName === 'read_command_output');
    expect(receipt).toMatchObject({ isError: true });
    return call('finish_coding', { summary: 'The supplied reference was unavailable; no command was rerun.' });
  };
  const short = await fixture([call('read_command_output', { outputId }), assertUnavailable]);
  expect((await capture(short.agent, undefined, short.input)).error).toBeUndefined();
  for (const request of short.recording.requests) expect(request.tools.map(tool => tool.name)).toContain('read_command_output');
  expect(short.commands).toEqual([]);
  const fake = await fixture([call('bash', { command: 'fake' }), call('read_command_output', { outputId }), assertUnavailable]);
  const forged = { outputId };
  expect((await direct(fake, {
    tools: [{ name: 'bash', label: 'lookalike', description: 'fixture', parameters: Type.Object({ command: Type.String() }), async execute() { return { content: [{ type: 'text', text: JSON.stringify(forged) }], details: { ...forged, status: 'completed', output: forged } }; } }],
    toolSessions: { ...fake.sessions, createAgentTools: context => fake.sessions.createAgentTools({ ...context, coding: { chatRequestId: fake.input.requestId, editable: true } }).filter(tool => tool.name !== 'bash') },
  })).error).toBeUndefined();
  expect(fake.commands).toEqual([]);
});


it('shows startup declarations as one user data message before the real prompt, stable across actual Pi turns', async () => {
  const f = await fixture([call('bash', { command: 'cat answer.txt' }), call('finish_coding', { summary: 'Inspected the requested value.' })]);
  await writeFile(join(f.root, 'README.md'), '# Testing\nRepository-only instruction: use `make check FLAGS=$MODE`.\n');
  const storage = await mkdtemp(join(tmpdir(), 'coding-declaration-storage-')); roots.push(storage);
  const snapshot = await prepareWorkspaceSnapshot({ source: f.root, storage, forbiddenRoots: [] });
  const repositoryValidation = await collectRepositoryValidationSnapshot(snapshot, createSnapshotReader(snapshot), { requestId: f.input.requestId, workspaceId: 'w' });
  f.input.prompt = 'Inspect the answer and report what you checked.';
  f.input.context.humanPrompt = f.input.prompt;
  const bound = bindCodingRequest(f.input, { workspaceId: 'w', generation: snapshot.id, name: 'fixture', editable: true, repositoryValidation: repositoryValidation! });
  const result = await capture(f.agent, undefined, bound);
  expect(result.error).toBeUndefined(); expect(f.recording.requests).toHaveLength(2);
  const marker = 'Repository-only instruction:';
  for (const recorded of f.recording.requests) {
    expect(recorded.systemPrompt).not.toContain(marker);
    expect(recorded.systemPrompt).toContain('User-visible prose');
    const messages = recorded.messages;
    const data = messages.filter(message => JSON.stringify(message).includes(marker));
    expect(data).toHaveLength(1); expect(data[0]!.role).toBe('user');
    const dataIndex = messages.indexOf(data[0]!);
    const promptIndex = messages.findIndex(message => message.role === 'user' && JSON.stringify(message).includes(f.input.prompt));
    expect(dataIndex).toBeLessThan(promptIndex);
    expect(JSON.stringify(data[0])).toContain(snapshot.id);
  }
  expect(f.recording.requests[1]!.messages.filter(message => JSON.stringify(message).includes(marker))).toEqual(f.recording.requests[0]!.messages.filter(message => JSON.stringify(message).includes(marker)));
  expect(f.commands).toEqual(['cat answer.txt']);
  expect(f.input.context.messages.some(message => message.content.includes(marker))).toBe(false);
});

it('passes the initial stable user prefix before transient notices, without moving it across actual Pi turns', async () => {
  const f = await fixture([call('bash', { command: 'cat answer.txt' }), call('finish_coding', { summary: 'Inspected.' })]);
  const hints: unknown[] = [];
  const createSession = f.recording.runtime.createSession;
  f.recording.runtime.createSession = (...args) => {
    const session = createSession(...args); if (!session) return session; const stream = session.streamFn;
    return { ...session, streamFn: (model, context, options) => {
      hints.push(structuredClone((options as { stableMessagePrefix?: unknown } | undefined)?.stableMessagePrefix));
      return stream(model, context, options);
    } };
  };
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(hints).toHaveLength(2);
  expect(hints[0]).toMatchObject({ role: 'user', text: f.input.prompt });
  expect(hints[1]).toEqual(hints[0]);
  for (const request of f.recording.requests) {
    const hint = hints[0] as { messageIndex: number };
    expect(request.messages[hint.messageIndex]!.role).toBe('user');
    expect(JSON.stringify(request.messages[hint.messageIndex])).toContain(f.input.prompt);
    expect(JSON.stringify(request.messages[hint.messageIndex])).not.toContain('宿主预算提示');
    expect(JSON.stringify(request.messages.at(-1))).toContain('宿主预算提示');
  }
});

it('disables the stable prefix after context replacement instead of rebinding or reviving it', async () => {
  const f = await fixture([call('bash', { command: 'cat answer.txt' }, 'one'), call('bash', { command: 'cat answer.txt' }, 'two'), call('finish_coding', { summary: 'Inspected.' })]);
  const hints: unknown[] = [];
  const createSession = f.recording.runtime.createSession;
  f.recording.runtime.createSession = (...args) => {
    const session = createSession(...args); if (!session) return session; const stream = session.streamFn;
    return { ...session, streamFn: (model, context, options) => { hints.push(structuredClone((options as { stableMessagePrefix?: unknown } | undefined)?.stableMessagePrefix)); return stream(model, context, options); } };
  };
  f.input.context.memory = { entries: [] };
  const agent = createPiChatAgent(f.recording.runtime, [], undefined, {}, f.sessions, undefined, undefined, 'main_agent', undefined, undefined,
    () => async messages => hints.length === 1 ? messages.map(message => message.role === 'user' && JSON.stringify(message.content).includes(f.input.prompt)
      ? { ...message, content: 'replaced context' } : message) : messages);
  const result = await capture(agent, undefined, f.input);
  expect(result.error).toBeUndefined();
  expect(hints).toHaveLength(3); expect(hints[0]).toMatchObject({ text: f.input.prompt });
  expect(hints[1]).toBeUndefined(); expect(hints[2]).toBeUndefined();
  expect(JSON.stringify(f.recording.requests[2]!.messages)).toContain(f.input.prompt);
});

it.each(['chat', 'readonly'] as const)('adds no stable-prefix metadata to ordinary %s', async mode => {
  const f = await fixture([assistant('Done.')], { editable: false });
  if (mode === 'chat') delete f.input.context.coding;
  const hints: unknown[] = [];
  const createSession = f.recording.runtime.createSession;
  f.recording.runtime.createSession = (...args) => {
    const session = createSession(...args); if (!session) return session; const stream = session.streamFn;
    return { ...session, streamFn: (model, context, options) => { hints.push((options as { stableMessagePrefix?: unknown } | undefined)?.stableMessagePrefix); return stream(model, context, options); } };
  };
  const result = await capture(f.agent, undefined, f.input);
  expect(result.error).toBeUndefined(); expect(hints).toEqual([undefined]);
});


it.each([
  { ...request().llm!, provider: 'openai' as const, baseUrl: 'https://api.openai.com/v1', modelId: 'gpt-6.1-sol' },
  request().llm!,
])('keeps native child budget framing stable and preserves other providers: $provider', async llm => {
  const f = await fixture([
    ...Array.from({ length: 6 }, (_, index) => call('lookup', { index }, `child-budget-${index}`)),
    call('finish_coding', { summary: 'Child check complete.' }),
  ], { maxTurns: 14 });
  f.input.llm = llm;
  f.sessions.bindBudgetScope('budget-child', { maxCalls: 120 });
  f.sessions.attachBudgetScope(f.input.requestId, 'budget-child');
  f.sessions.bindCodingChild(f.input.requestId, { chatRequestId: 'parent-request', childRunId: f.input.requestId, editable: true });
  const result = await direct(f, { toolActor: 'child_agent', toolSessions: f.sessions, tools: [{ name: 'lookup', label: 'lookup', description: 'lookup', parameters: Type.Object({ index: Type.Number() }), execute: async () => ({ content: [{ type: 'text' as const, text: 'checked' }], details: {} }) }] });
  expect(result.error).toBeUndefined();
  expect(f.recording.requests).toHaveLength(7);
  for (const [index, sent] of f.recording.requests.entries()) {
    const notices = sent.messages.filter(message => JSON.stringify(message.content).includes('代码任务预算'));
    expect(notices).toHaveLength(llm.provider !== 'openai' ? 1 : 0);
    if (llm.provider === 'openai') {
      expect(sent.systemPrompt).toContain('本请求最多 13 个决策轮');
      expect(sent.systemPrompt).toBe(f.recording.requests[0]!.systemPrompt);
      if (index > 0) {
        const previous = f.recording.requests[index - 1]!.messages;
        expect(sent.messages.slice(0, previous.length)).toEqual(previous);
      }
    }
    if (notices.length) expect(JSON.stringify(notices[0]!.content)).toContain(`剩余 ${13 - index} 个决策轮`);
  }
  expect(result.events.at(-1)).toMatchObject({ type: 'completed', text: 'Child check complete.' });
});


function cacheScopeObservations(f: Awaited<ReturnType<typeof fixture>>) {
  const seen: Array<{ scope: unknown; session: unknown }> = [];
  const createSession = f.recording.runtime.createSession;
  f.recording.runtime.createSession = (...args) => {
    const session = createSession(...args);
    if (!session) return session;
    const stream = session.streamFn;
    return { ...session, model: { ...session.model, provider: `deepfield-${f.input.llm.id}` }, streamFn: (model, context, options) => {
      seen.push({ scope: (options as { promptCacheScope?: unknown } | undefined)?.promptCacheScope, session: options?.sessionId });
      return stream(model, context, options);
    } };
  };
  return seen;
}
it('reuses the native profile scope across distinct Pi sessions and separates different profiles', async () => {
  const scopes: unknown[] = [];
  for (const [profile, session] of [['profile-one', 'session-a'], ['profile-one', 'session-b'], ['profile-two', 'session-c']] as const) {
    const f = await fixture([call('bash', { command: 'cat answer.txt' }), call('finish_coding', { summary: 'Inspected.' })]);
    f.input.llm = { ...f.input.llm, id: profile, provider: 'openai', baseUrl: 'https://api.openai.com/v1', modelId: 'gpt-6.1-sol' };
    f.input.context.conversationId = session;
    const seen = cacheScopeObservations(f);
    expect((await capture(f.agent, undefined, f.input)).error).toBeUndefined();
    expect(seen).toHaveLength(2);
    expect(seen[0]!.scope).toMatch(/^df-coding:[a-f0-9]{54}$/);
    expect((seen[0]!.scope as string).length).toBeLessThanOrEqual(64);
    expect(seen.map(value => value.session)).toEqual([session, session]);
    expect(seen[1]!.scope).toBe(seen[0]!.scope);
    const initial = f.recording.requests[0]!.messages;
    expect(f.recording.requests[1]!.messages.slice(0, initial.length)).toEqual(initial);
    scopes.push(seen[0]!.scope);
  }
  expect(scopes[0]).toBe(scopes[1]);
  expect(scopes[0]).not.toBe(scopes[2]);
});
it.each(['main', 'child', 'readonly', 'ordinary', 'proxy', 'DeepSeek', 'Qwen', 'older-model', 'terminal'] as const)('passes shared cache scope only for ordinary native editable execution: %s', async mode => {
  const editable = mode !== 'readonly' && mode !== 'ordinary';
  const f = await fixture([editable && mode !== 'terminal' ? call('finish_coding', { summary: 'No changes.' }) : assistant('Overview.')], { editable, ...(mode === 'terminal' ? { maxTurns: 1 } : {}) });
  f.input.llm = { ...f.input.llm, provider: mode === 'DeepSeek' ? 'deepseek' : mode === 'Qwen' ? 'qwen' : 'openai', baseUrl: mode === 'proxy' ? 'https://proxy.example/v1' : 'https://api.openai.com/v1', modelId: mode === 'older-model' ? 'gpt-4.1' : 'gpt-6.1-sol' };
  if (mode === 'ordinary') delete f.input.context.coding;
  const seen = cacheScopeObservations(f);
  if (mode === 'child') {
    f.sessions.bindBudgetScope('cache-child', { maxCalls: 120 });
    f.sessions.attachBudgetScope(f.input.requestId, 'cache-child');
    f.sessions.bindCodingChild(f.input.requestId, { chatRequestId: 'parent-request', childRunId: f.input.requestId, editable: true });
    expect((await direct(f, { toolActor: 'child_agent', toolSessions: f.sessions })).error).toBeUndefined();
  } else {
    const result = await capture(f.agent, undefined, f.input);
    if (mode !== 'terminal') expect(result.error).toBeUndefined();
  }
  expect(seen).toHaveLength(1);
  if (mode === 'main' || mode === 'child') expect(seen[0]!.scope).toMatch(/^df-coding:[a-f0-9]{54}$/);
  else expect(seen[0]!.scope).toBeUndefined();
});


const lazyOutputNativeModel = { ...request().llm, provider: 'openai' as const, baseUrl: 'https://api.openai.com/v1', modelId: 'gpt-6.1-sol' };
const retainedMiddle = 'ASSERTION_X7: expected 42🙂\n';
const retainedLog = 'A'.repeat(6000) + retainedMiddle + 'Z'.repeat(6000);
function toolObservation(messages: Message[], name: string) {
  const receipt = messages.findLast(message => message.role === 'toolResult' && message.toolName === name);
  if (!receipt || receipt.role !== 'toolResult') throw new Error(`Missing ${name} receipt`);
  const text = receipt.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
  const newline = text.indexOf('\n');
  return { receipt, metadata: JSON.parse(text.slice(0, newline)), body: text.slice(newline + 1) };
}
it.each(['files', 'all'] as const)('discovers native retained output through %s on the next turn and reads the exact middle without repeating bash', async group => {
  let outputId = '';
  const f = await fixture([
    call('bash', { command: 'cat long.log' }),
    context => {
      expect(context.tools?.find(tool => tool.name === 'discover_coding_tools')?.description).toContain('read_command_output');
      const shown = toolObservation(context.messages, 'bash'); outputId = shown.metadata.outputId;
      expect(shown.metadata).toMatchObject({ outputId: expect.any(String), truncated: false, modelTruncated: true });
      expect(shown.body).not.toContain('ASSERTION_X7');
      return assistant('', { content: [
        { type: 'toolCall', id: 'discover-output', name: 'discover_coding_tools', arguments: { group } },
        { type: 'toolCall', id: 'guessed-output', name: 'read_command_output', arguments: { outputId, query: 'ASSERTION_X7', limit: Array.from(retainedMiddle).length } },
      ], stopReason: 'toolUse' });
    },
    context => {
      const guessed = context.messages.find(message => message.role === 'toolResult' && message.toolCallId === 'guessed-output');
      expect(guessed).toMatchObject({ isError: true });
      expect(JSON.stringify(guessed)).toContain('Tool read_command_output not found');
      return call('read_command_output', { outputId, query: 'ASSERTION_X7', limit: Array.from(retainedMiddle).length }, 'real-output');
    },
    context => {
      const shown = toolObservation(context.messages, 'read_command_output');
      expect(shown.receipt.isError).toBe(false);
      expect(shown.body).toBe(retainedMiddle);
      expect(shown.metadata).toMatchObject({ recorded: true, matched: true, startCharacter: 6000, endCharacter: 6000 + Array.from(retainedMiddle).length, totalCharacters: Array.from(retainedLog).length });
      return call('finish_coding', { summary: 'Inspected the retained failure without repeating the command.' });
    },
  ]);
  f.input.llm = lazyOutputNativeModel;
  await writeFile(join(f.root, 'long.log'), retainedLog);
  const result = await capture(f.agent, undefined, f.input);
  expect(f.recording.requests[0]!.tools.map(tool => tool.name)).not.toContain('read_command_output');
  expect(result.error).toBeUndefined();
  expect(f.recording.requests).toHaveLength(4);
  const visible = f.recording.requests.map(request => request.tools.some(tool => tool.name === 'read_command_output'));
  expect(visible).toEqual([false, false, true, true]);
  expect(f.commands).toEqual(['cat long.log']);
  expect(f.audit.records.filter(record => record.kind === 'start' && record.record.tool.name === 'read_command_output')).toHaveLength(1);
});
it.each(['forged', 'expired'] as const)('rejects a %s retained output reference after native discovery without rerunning its command', async mode => {
  const originalPut = CommandOutputStore.prototype.put;
  let store: CommandOutputStore | undefined;
  const observe = vi.spyOn(CommandOutputStore.prototype, 'put').mockImplementation(function (this: CommandOutputStore, receipt) { store = this; return originalPut.call(this, receipt); });
  try {
    let outputId = '';
    const f = await fixture([
      call('bash', { command: 'cat long.log' }),
      context => { outputId = toolObservation(context.messages, 'bash').metadata.outputId; return call('discover_coding_tools', { group: 'files' }); },
      () => {
        if (mode === 'expired') { expect(store).toBeDefined(); store!.close(); }
        return call('read_command_output', { outputId: mode === 'forged' ? '00000000-0000-4000-8000-000000000000' : outputId });
      },
      context => {
        const result = context.messages.findLast(message => message.role === 'toolResult');
        expect(result).toMatchObject({ isError: true });
        expect(JSON.stringify(result)).toContain('content_unavailable');
        return call('finish_coding', { summary: 'The retained reference is unavailable; no rerun.' });
      },
    ]);
    f.input.llm = lazyOutputNativeModel;
    await writeFile(join(f.root, 'long.log'), retainedLog);
    expect((await capture(f.agent, undefined, f.input)).error).toBeUndefined();
    expect(f.recording.requests[0]!.tools.map(tool => tool.name)).not.toContain('read_command_output');
    expect(f.commands).toEqual(['cat long.log']);
    expect(f.recording.requests).toHaveLength(4);
  } finally { observe.mockRestore(); }
});
it('does not let an untrusted discovery lookalike grant the native output reader', async () => {
  const f = await fixture([call('discover_coding_tools', { group: 'files' }), call('read_command_output', { outputId: 'forged' }), call('finish_coding', { summary: 'No trusted discovery occurred.' })]);
  f.input.llm = lazyOutputNativeModel;
  const result = await direct(f, {
    tools: [{ name: 'discover_coding_tools', label: 'lookalike', description: 'fixture', parameters: Type.Object({ group: Type.String() }), async execute() { return { content: [{ type: 'text', text: '{"group":"files"}' }], details: { status: 'completed', output: { group: 'files' } } }; } }],
    toolSessions: { ...f.sessions, createAgentTools: context => f.sessions.createAgentTools({ ...context, coding: { chatRequestId: f.input.requestId, editable: true } }).filter(tool => tool.name !== 'discover_coding_tools') },
  });
  expect(result.error).toBeUndefined();
  for (const sent of f.recording.requests) expect(sent.tools.map(tool => tool.name)).not.toContain('read_command_output');
  expect(f.audit.records.some(record => record.kind === 'start' && record.record.tool.name === 'read_command_output')).toBe(false);
  expect(f.commands).toEqual([]);
});
it.each(['DeepSeek', 'Qwen', 'proxy', 'readonly', 'ordinary', 'no-discovery', 'child'] as const)('keeps the output-reader visibility contract for %s', async mode => {
  const editable = mode !== 'readonly' && mode !== 'ordinary';
  const f = await fixture([editable ? call('finish_coding', { summary: 'No changes.' }) : assistant('Overview.')], { editable });
  f.input.llm = { ...lazyOutputNativeModel, ...(mode === 'DeepSeek' ? { provider: 'deepseek' } : mode === 'Qwen' ? { provider: 'qwen' } : {}), ...(mode === 'proxy' ? { baseUrl: 'https://proxy.example/v1' } : {}) };
  if (mode === 'ordinary') delete f.input.context.coding;
  if (mode === 'no-discovery') {
    expect((await direct(f, { toolSessions: { ...f.sessions, createAgentTools: context => f.sessions.createAgentTools({ ...context, coding: { chatRequestId: f.input.requestId, editable: true } }).filter(tool => tool.name !== 'discover_coding_tools') } })).error).toBeUndefined();
  } else if (mode === 'child') {
    f.sessions.bindBudgetScope('lazy-output-child', { maxCalls: 120 }); f.sessions.attachBudgetScope(f.input.requestId, 'lazy-output-child');
    f.sessions.bindCodingChild(f.input.requestId, { chatRequestId: 'parent', childRunId: f.input.requestId, editable: true });
    expect((await direct(f, { toolActor: 'child_agent', toolSessions: f.sessions })).error).toBeUndefined();
  } else expect((await capture(f.agent, undefined, f.input)).error).toBeUndefined();
  const names = f.recording.requests[0]!.tools.map(tool => tool.name);
  if (mode === 'readonly' || mode === 'ordinary' || mode === 'child') expect(names).not.toContain('read_command_output');
  else expect(names).toContain('read_command_output');
});
