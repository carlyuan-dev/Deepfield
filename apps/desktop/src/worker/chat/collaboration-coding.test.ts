import { expect, it, vi } from 'vitest';
import { createAgentCoordinator } from '@deepfield/base/agent/collaboration/runtime';
import { FakeAuditSink } from '@deepfield/base/tools/runtime';
import type { AgentWorkerEvent } from '@deepfield/contracts';
import { request } from '../agent/pi-chat-agent-test-helpers.js';
import { createToolRuntime } from '../tools/tool-runtime.js';
import { createChatCollaborationSession, type ExecuteCollaborationTurn } from './collaboration.js';
import { createCollaborationTools, collaborationTaskProjection } from './collaboration-tools.js';
import { Agent } from '@earendil-works/pi-agent-core';
import { createFauxCore, type FauxResponseStep } from '@earendil-works/pi-ai';
import { assistant, makeRecordingInstalledPiRuntime, capture } from '../agent/pi-chat-agent-test-helpers.js';
import { CODING_COLLABORATION_PROMPT } from './coding-collaboration-input.js';
import { createPiChatAgent, type PiRuntime } from '../agent/pi-chat-agent.js';
import { configureTraceCollector, createTraceCollector, startTraceSpan, withTrace } from '@deepfield/base/trace/runtime';
import type { TraceEvent } from '@deepfield/base/trace';
import { admitModelRequest } from '../../../../../packages/base/src/model/request-admission.js';

async function fixture(options: { mode?: 'write'; editable?: boolean; child?: 'failed' | 'cancelled'; grant?: boolean; followup?: boolean; cancelFirst?:boolean; exhaustTurns?: boolean; finishStatus?: 'cancelled' | 'unknown'; integrationOutcome?: 'rolled_back' | 'unknown' } = {}) {
  const input = request();
  input.context.coding = { workspaceId: 'w', generation: 'g', name: 'project', editable: options.editable ?? true };
  const calls: Array<{ method: string; payload: any }> = [];
  const events: AgentWorkerEvent[] = [];
  const audit = new FakeAuditSink();
  const tools = createToolRuntime({ audit, codingHost: { request: async () => ({ result: { version: 'v2' } }) } });
  let parentTurns = 0;
  const childRequests: any[] = [];
  const host = { request: async (method: any, payload: any) => {
    calls.push({ method, payload });
    if (method === 'coding.child') return { result: payload.operation === 'start' ? { editable: options.grant ?? true, startingPoint: 'current_parent', previousChangesRetained: false } : payload.operation === 'integrate' ? { outcome: options.integrationOutcome ?? 'committed' } : { status: payload.operation === 'finish' ? options.finishStatus ?? 'completed' : 'completed', files: ['answer.txt'], diff: '+42' } };
    return { saved: true };
  } };
  let session!: ReturnType<typeof createChatCollaborationSession>;
  const execute: ExecuteCollaborationTurn = async (r, emit, signal, turn) => {
    if (turn.actor === 'child_agent') {
      childRequests.push(r);
      const names = tools.createAgentTools({ traceId: r.requestId, actor: 'child_agent' }).map(tool => tool.name);
      expect(names.includes('write')).toBe(options.mode === 'write' && options.editable !== false && options.grant !== false);
      expect(turn.tools.some(tool => ['spawn_agent', 'integrate_agent_changes'].includes(tool.name))).toBe(false);
      expect(turn.hasRequestCollaborationTasks).toBeUndefined();
      if (options.child === 'failed') throw new Error('child failed');
      if(options.mode==='write')expect(r.prompt).toContain('previousChangesRetained');
      if(options.exhaustTurns)for(let index=0;index<32;index++)await turn.onMessage?.(assistant('working'), []);
      if (options.child === 'cancelled'||options.cancelFirst&&childRequests.length===1) await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
      emit({ requestId: r.requestId, type: 'completed', text: 'Implemented answer' });
      return [];
    }
    parentTurns++;
    if (parentTurns > 1) expect(turn.hasRequestCollaborationTasks?.()).toBe(true);
    const tool = (name: string) => turn.tools.find(tool => tool.name === name)!;
    if (parentTurns === 1) {
      expect(turn.hasRequestCollaborationTasks?.()).toBe(false);
      const spawn = tool('spawn_agent').execute('spawn', { title: 'Implement answer', instruction: 'Write answer.txt', maxSearchCalls: 0, ...(options.mode ? { codingMode: options.mode } : {}) });
      if(options.mode === 'write' && options.editable === false) await expect(spawn).rejects.toThrow('permission_denied');
      else { await spawn; expect(turn.hasRequestCollaborationTasks?.()).toBe(true); }
      if (options.child === 'cancelled'||options.cancelFirst) {
        while (!childRequests.length) await new Promise(resolve => setTimeout(resolve, 0));
        await tool('cancel_agent').execute('cancel', { taskId: session.coordinator.list()[0]!.taskId });
      }
    } else if(options.cancelFirst&&parentTurns===2){
      expect(turn.hasRequestCollaborationTasks?.()).toBe(true);
      await tool('followup_agent').execute('followup-cancelled',{taskId:session.coordinator.list()[0]!.taskId,instruction:'Retry from the parent workspace'});
    } else if (options.mode === 'write' && !options.child && options.editable !== false && options.grant !== false && !options.exhaustTurns && !options.finishStatus) {
      expect(turn.hasRequestCollaborationTasks?.()).toBe(true);
      const task = session.coordinator.list()[0]!;
      const run = task.runs.at(-1)!;
      const result = await tool('read_agent_result').execute('result', { taskId: task.taskId, runId: run.runId });
      expect(JSON.stringify(result)).toContain('+42');
      if (options.followup && parentTurns === 2) await tool('followup_agent').execute('followup', { taskId: task.taskId, instruction: 'Revise the answer' });
      else {
        const integrated = tool('integrate_agent_changes').execute('integrate', { childRunId: run.runId });
        if(options.integrationOutcome)await expect(integrated).rejects.toThrow(options.integrationOutcome==='unknown'?'execution_unknown':'executor_failed');
        else expect(JSON.stringify(await integrated)).toContain('committed');
      }
    }
    emit({ requestId: r.requestId, type: 'completed', text: 'Parent reviewed result' });
    tools.releaseTrace(r.requestId);
    return [];
  };
  session = createChatCollaborationSession(input, event => events.push(event), new AbortController().signal, { host, tools }, execute);
  await session.run();
  return { calls: calls.filter(call => call.method === 'coding.child').map(call => call.payload), childRequests, events, session, audit };
}

it('defaults to read-only child bindings despite an editable parent', async () => {
  const x = await fixture();
  expect(x.calls).toEqual([]);
  expect(x.childRequests[0].context.coding.editable).toBe(false);
});

it.each(['completed', 'failed', 'cancelled'] as const)('keeps restored %s tasks visible to the request lifecycle getter', async status => {
  const input = request(); input.context.coding = { workspaceId: 'w', generation: 'g', name: 'project', editable: true };
  const previous = createAgentCoordinator({ scopeId: 'restored-tasks', owner: { kind: 'chat', id: input.context.conversationId }, limits: { deadline: Date.now() + 600_000 }, execute: async (_run, controls) => {
    if (status === 'failed') throw new Error('fixture failure');
    if (status === 'cancelled') await new Promise<void>((_resolve, reject) => controls.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    return { result: { summary: 'done', text: 'saved result' } };
  } });
  const task = await previous.spawn({ title: 'Previous work', text: 'Bounded task', configurationId: 'parent' }, 'previous-spawn');
  if (status === 'cancelled') await previous.cancel(task.taskId);
  await vi.waitFor(() => expect(previous.get(task.taskId).runs[0]!.status).toBe(status));
  const snapshot = previous.snapshot(); await previous.close();
  input.context.collaboration = { version: 1, scopeId: snapshot.scopeId, rootRequestId: input.requestId, revision: 1, status: 'waiting_user', snapshot: JSON.stringify(snapshot), modelCalls: 1, remainingMs: 600_000, searchConsumed: 0, fetchConsumed: 0, resultCursor: snapshot.cursor, tasks: previous.list().map(collaborationTaskProjection), deliveredRunIds: [], memoryDependencies: {} };
  const tools = createToolRuntime({ audit: new FakeAuditSink() });
  let checked = false;
  const session = createChatCollaborationSession(input, () => {}, new AbortController().signal, { host: { request: async () => ({ saved: true }) }, tools }, async (request, emit, _signal, turn) => {
    expect(turn.actor).toBe('main_agent');
    expect(turn.hasRequestCollaborationTasks?.()).toBe(true);
    checked = true;
    emit({ requestId: request.requestId, type: 'completed', text: 'Reviewed saved work' });
    return [];
  });
  await session.run(); expect(checked).toBe(true);
  const recorded = makeRecordingInstalledPiRuntime([assistant('', { content: [{ type: 'toolCall', id: 'finish', name: 'finish_coding', arguments: { summary: 'Reviewed saved work.' } }], stopReason: 'toolUse' })]);
  const actualHost = { request: async (method: string) => method === 'memory.call' ? { result: { status: 'ok', useEnabled: false, validRefs: [] } } : { saved: true } };
  const actualTools = createToolRuntime({ audit: new FakeAuditSink(), codingHost: actualHost });
  const agent = createPiChatAgent(recorded.runtime, [], undefined, {}, actualTools, undefined, undefined, 'main_agent', undefined, undefined, undefined, { host: actualHost, tools: actualTools });
  expect((await capture(agent, undefined, input)).error).toBeUndefined();
  expect(recorded.requests[0]!.systemPrompt).toContain(CODING_COLLABORATION_PROMPT);
  expect(recorded.requests[0]!.tools.map(tool => tool.name)).toContain('integrate_agent_changes');
});

it('starts a host-authorized writable child, freezes its result and lets the parent inspect and integrate', async () => {
  const x = await fixture({ mode: 'write' });
  expect(x.calls.map(call => call.operation)).toEqual(['start', 'finish', 'result', 'integrate']);
  expect(x.calls[1]).toMatchObject({ successful: true });
  expect(x.childRequests[0].toolAccess.maxAgentTurns).toBe(32);
  expect(x.childRequests[0].context.coding).toMatchObject({ workspaceId: 'w', editable: true });
});

it.each(['failed', 'cancelled'] as const)('cancels child environment after a %s execution without freezing success', async child => {
  const x = await fixture({ mode: 'write', child });
  expect(x.calls.map(call => call.operation)).toEqual(['start', 'cancel']);
  expect(x.session.coordinator.list()[0]!.runs[0]!.status).not.toBe('completed');
});

it('rejects write intent from a read-only parent before starting an environment', async () => {
  const x = await fixture({ mode: 'write', editable: false });
  expect(x.calls).toEqual([]);
  expect(x.childRequests).toEqual([]);
});

it('does not run a writable child when the host withholds its grant', async () => {
  const x = await fixture({ mode: 'write', grant: false });
  expect(x.childRequests).toEqual([]);
  expect(x.calls.map(call => call.operation)).toEqual(['start', 'cancel']);
});

it('preserves write intent and passes the preceding run to host follow-up admission', async () => {
  const x = await fixture({ mode: 'write', followup: true });
  const starts = x.calls.filter(call => call.operation === 'start');
  expect(starts).toHaveLength(2);
  expect(starts[1].previousRunId).toBe(starts[0].runId);
  expect(starts[1].previousSuccessful).toBe(true);
  expect(starts[1].runId).not.toBe(starts[0].runId);
});

it('does not mark a cancelled preceding run as successful when following up', async () => {
  const x = await fixture({mode:'write',cancelFirst:true});
  const starts=x.calls.filter(call=>call.operation==='start');
  expect(starts).toHaveLength(2);
  expect(starts[1]).toMatchObject({previousRunId:starts[0].runId,previousSuccessful:false});
  expect(x.session.coordinator.list()[0]!.runs.map(run=>run.status)).toEqual(['cancelled','completed']);
});

it('does not freeze the text produced after a writable child exhausts its turns', async () => {
  const x = await fixture({ mode: 'write', exhaustTurns: true });
  expect(x.calls.map(call => call.operation)).toEqual(['start', 'cancel']);
  expect(x.session.coordinator.list()[0]!.runs[0]!.status).toBe('failed');
});

it.each(['cancelled', 'unknown'] as const)('requires a completed host freeze rather than a %s receipt', async finishStatus => {
  const x = await fixture({ mode: 'write', finishStatus });
  expect(x.calls.map(call => call.operation)).toEqual(['start', 'finish', 'cancel']);
  expect(x.session.coordinator.list()[0]!.runs[0]!.status).toBe('failed');
});

it.each(['rolled_back', 'unknown'] as const)('audits %s integration as a failed parent tool', async integrationOutcome => {
  const x = await fixture({ mode: 'write', integrationOutcome });
  const start = x.audit.records.find(item => item.kind === 'start' && item.record.tool.name === 'integrate_agent_changes')!;
  expect(x.audit.records).toContainEqual({ kind: 'finish', record: expect.objectContaining({ executionId: start.record.executionId, status: 'failed', failure: expect.objectContaining({ code: integrationOutcome === 'unknown' ? 'execution_unknown' : 'executor_failed' }) }) });
});

it.each(['start', 'command', 'finish'] as const)('sends host cancel immediately during %s and waits for its stop receipt', async phase => {
  const input = request(); input.context.coding = { workspaceId: 'w', generation: 'g', name: 'project', editable: true };
  const operations: string[] = [];
  let releaseStart!: () => void;
  let releaseStop!: () => void;
  const startGate = new Promise<void>(resolve => { releaseStart = resolve; });
  const stopGate = new Promise<void>(resolve => { releaseStop = resolve; });
  let childEntered = false;
  let childCancelled = false;
  const tools = createToolRuntime({ audit: new FakeAuditSink(), codingHost: { request: async () => ({ result: {} }) } });
  const host = { request: async (method: any, payload: any) => {
    if (method === 'coding.call') { childEntered = true; await new Promise<void>(() => {}); }
    if (method !== 'coding.child') return { saved: true };
    operations.push(payload.operation);
    if (payload.operation === 'start') { if (phase === 'start') await startGate; return { result: { editable: true } }; }
    if (payload.operation === 'finish') { await startGate; return { result: { status: 'completed' } }; }
    if (payload.operation === 'cancel') { await stopGate; childCancelled = true; return { result: { status: 'cancelled' } }; }
    throw new Error('unexpected child operation');
  } };
  let session!: ReturnType<typeof createChatCollaborationSession>;
  let parentTurns = 0;
  const execute: ExecuteCollaborationTurn = async (r, emit, _signal, turn) => {
    if (turn.actor === 'child_agent') {
      if(phase==='finish'){emit({requestId:r.requestId,type:'completed',text:'Implementation complete'});return [];}
      // Represents an inflight model/command request that does not settle on
      // local abort. Host cancellation must not wait for this promise.
      await host.request('coding.call', { actor: 'child_agent', childRunId: r.requestId, command: { operation: 'exec', command: 'long-running-check' } });
      return [];
    }
    if (parentTurns++ === 0) {
      await turn.tools.find(tool => tool.name === 'spawn_agent')!.execute('spawn', { title: 'Implement', instruction: 'Implement answer', maxSearchCalls: 0, codingMode: 'write' });
      await vi.waitFor(() => expect(phase === 'start' ? operations.includes('start') : phase === 'finish' ? operations.includes('finish') : childEntered).toBe(true));
      const taskId = session.coordinator.list()[0]!.taskId;
      const cancellation = session.coordinator.cancel(taskId);
      await vi.waitFor(() => expect(operations).toEqual(phase==='finish'?['start','finish','cancel']:['start', 'cancel']));
      expect(childCancelled).toBe(false);
      expect(session.coordinator.get(taskId).runs[0]!.status).toBe('cancelling');
      expect(session.coordinator.snapshot().limits.cancellationGraceMs).toBeGreaterThanOrEqual(20_000);
      // A late successful freeze cannot bypass the inflight stop receipt.
      if(phase==='finish'){releaseStart();await new Promise(resolve=>setTimeout(resolve,0));expect(session.coordinator.get(taskId).runs[0]!.status).toBe('cancelling');}
      releaseStop();
      await cancellation;
      expect(childCancelled).toBe(true);
      if (phase === 'start') { releaseStart(); await Promise.resolve(); expect(childEntered).toBe(false); }
    }
    emit({ requestId: r.requestId, type: 'completed', text: 'Cancelled child' });
    tools.releaseTrace(r.requestId);
    return [];
  };
  session = createChatCollaborationSession(input, () => {}, new AbortController().signal, { host, tools }, execute);
  await session.run();
  expect(operations).toEqual(phase==='finish'?['start','finish','cancel']:['start', 'cancel']);
  expect(session.coordinator.list()[0]!.runs[0]).toMatchObject({ status: 'cancelled' });
  expect(session.coordinator.list()[0]!.runs[0]!.errorCode).not.toBe('execution_unsettled');
});

it('integrates completed writable results only while their task has no running revision', async () => {
  const pending: Array<() => void> = [];
  const coordinator = createAgentCoordinator({ scopeId: 'scope', owner: { kind: 'chat', id: 'chat' }, limits: { deadline: Date.now() + 60_000 }, execute: async () => {
    await new Promise<void>(resolve => pending.push(resolve));
    return { result: { text: 'actual implementation', summary: 'done' } };
  } });
  const integrations: string[] = [];
  const options = { requestId: 'parent', coordinator, audit: new FakeAuditSink(), admitNewWork() {}, codingEditable: true, codingChild: async (_operation: string, _taskId: string, runId: string) => { integrations.push(runId); return { outcome: 'committed' }; } };
  expect(createCollaborationTools({ ...options, codingEditable: false }).some(tool => tool.name === 'integrate_agent_changes')).toBe(false);
  const integrate = createCollaborationTools(options).find(tool => tool.name === 'integrate_agent_changes')!;
  const task = await coordinator.spawn({ title: 'Implement', text: 'Implementation', configurationId: 'parent', context: { codingMode: 'write' } }, 'spawn');
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  const firstRun = coordinator.get(task.taskId).runs[0]!;
  await expect(integrate.execute('running', { childRunId: firstRun.runId })).rejects.toThrow('permission_denied');
  await expect(integrate.execute('missing', { childRunId: 'invented' })).rejects.toThrow('permission_denied');
  expect(integrations).toEqual([]);
  pending[0]!();
  await vi.waitFor(() => expect(coordinator.get(task.taskId).runs[0]!.status).toBe('completed'));
  await integrate.execute('completed', { childRunId: firstRun.runId });
  expect(integrations).toEqual([firstRun.runId]);
  await coordinator.followUp(task.taskId, { text: 'Revise' }, 'followup');
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  await expect(integrate.execute('busy', { childRunId: firstRun.runId })).rejects.toThrow('permission_denied');
  expect(integrations).toEqual([firstRun.runId]);
  pending[1]!();
  await vi.waitFor(() => expect(coordinator.get(task.taskId).runs[1]!.status).toBe('completed'));
  await coordinator.close();
});

it('pages trusted changes independently from the child answer text', async () => {
  const coordinator = createAgentCoordinator({ scopeId: 'scope', owner: { kind: 'chat', id: 'chat' }, limits: { deadline: Date.now() + 60_000 }, execute: async () => ({ result: { text: 'child answer', summary: 'done' } }) });
  const task = await coordinator.spawn({ title: 'Implement', text: 'Implementation', configurationId: 'parent', context: { codingMode: 'write' } }, 'spawn');
  await vi.waitFor(() => expect(coordinator.get(task.taskId).runs[0]!.status).toBe('completed'));
  const runId = coordinator.get(task.taskId).runs[0]!.runId;
  const pages: Array<{offset?:number;limit?:number}> = [];
  const tools = createCollaborationTools({ requestId: 'parent', coordinator, audit: new FakeAuditSink(), admitNewWork() {}, codingEditable: true, codingChild: async (_operation, _taskId, _runId, _callId, options = {}) => {
    pages.push(options);
    const offset = options.offset ?? 0, limit = options.limit ?? 16000;
    return { diff: '0123456789'.slice(offset, offset + limit), offset, nextOffset: offset + limit, totalLength: 10 };
  } });
  const read = tools.find(tool => tool.name === 'read_agent_result')!;
  const page = await read.execute('page', { taskId: task.taskId, runId, offset: 4, changeOffset: 5, limit: 3 });
  const parsed = JSON.parse((page.content[0] as {text:string}).text);
  expect(parsed.text).toBe('d a');
  expect(parsed.coding).toMatchObject({ diff: '567', offset: 5, nextOffset: 8 });
  await read.execute('first-changes', { taskId: task.taskId, runId, offset: 4, limit: 3 });
  expect(pages).toEqual([{offset:5,limit:3},{offset:0,limit:3}]);
  await expect(read.execute('bad-page', { taskId: task.taskId, runId, changeOffset: -1 })).rejects.toThrow('invalid_input');
  await coordinator.close();
});

it.each([{ integrationOutcome: 'committed', native: false }, { integrationOutcome: 'rolled_back', native: false }, { integrationOutcome: 'committed', native: true }] as const)('runs writable child tools through installed Pi and traces $integrationOutcome integration accurately (native=$native)', async ({ integrationOutcome, native }) => {
  const toolCall = (name: string, args: any) => assistant('', { content: [{ type: 'toolCall', id: name, name, arguments: args }], stopReason: 'toolUse' });
  const states: any[] = [];
  const operations: string[] = [];
  let childFile = '';
  let parentFile = '';
  let sessions = 0;
  const childToolNames: string[][] = [];
  const modelInputs: Array<{ session: number; systemPrompt: string; messages: import('@earendil-works/pi-ai').Message[] }> = [];
  const parentToolNames: string[][] = [];
  const management = ['send_agent_message', 'followup_agent', 'wait_agents', 'read_agent_result', 'cancel_agent', 'integrate_agent_changes'];
  const scripts: FauxResponseStep[][] = [
    [native ? assistant('', { content: [{ type: 'thinking', thinking: 'private-handoff-reasoning', thinkingSignature: 'original-reasoning-signature' }, { type: 'toolCall', id: 'discover_coding_tools', name: 'discover_coding_tools', arguments: { group: 'collaboration' } }], stopReason: 'toolUse' }) : toolCall('discover_coding_tools', { group: 'collaboration' }), assistant('', { content: [
      { type: 'toolCall', id: 'spawn_agent', name: 'spawn_agent', arguments: { title: 'Implement', instruction: 'Write and verify answer.txt', maxSearchCalls: 0, codingMode: 'write' } },
      { type: 'toolCall', id: 'guessed-management', name: 'read_agent_result', arguments: { taskId: 'guessed-task', runId: 'guessed-run' } },
    ], stopReason: 'toolUse' }),
      async context => {
        const rejected = context.messages.find(message => message.role === 'toolResult' && message.toolCallId === 'guessed-management');
        expect(rejected).toMatchObject({ isError: true });
        expect(JSON.stringify(rejected)).toContain('Tool read_agent_result not found');
        await vi.waitFor(() => expect(states.some(state => state.tasks[0]?.status === 'completed')).toBe(true));
        return toolCall('finish_coding', { summary: 'Dispatched the child; parent still awaits the saved result.' });
      }],
    [toolCall('discover_coding_tools', { group: 'files' }), toolCall('write', { path: 'answer.txt', content: '42' }), toolCall('bash', { command: 'check answer.txt' }), toolCall('finish_coding', { summary: 'Wrote and verified answer.txt' })],
    [() => { const task = states.at(-1).tasks[0]; return toolCall('read_agent_result', { taskId: task.taskId, runId: task.runId }); },
      context => { expect(JSON.stringify(context.messages)).toContain('+42'); return toolCall('integrate_agent_changes', { childRunId: states.at(-1).tasks[0].runId }); },
      ...(integrationOutcome==='committed'?[toolCall('bash', { command: 'check answer.txt' })]:[]), toolCall('finish_coding', { summary: 'Reviewed integration result' })],
  ];
  const runtime: PiRuntime = { createSession() {
    const index = sessions++;
    const faux = createFauxCore({ api: 'openai-completions', provider: 'deepfield-llm-1', tokensPerSecond: 100000 });
    faux.setResponses(scripts[index] ?? [assistant('unexpected extra model request')]);
    return { model: faux.getModel(), streamFn: (model, context, options) => {
      modelInputs.push({ session: index, systemPrompt: context.systemPrompt ?? '', messages: structuredClone(context.messages) });
      if (index !== 1) parentToolNames.push((context.tools ?? []).map(tool => tool.name));
      if (index === 1) {
        childToolNames.push((context.tools ?? []).map(tool => tool.name));
        expect(context.systemPrompt).toContain('当前修改和测试无需重复准备业务表单');
        for (const text of ['Coding 子 Agent', '独立副本', '父 Agent 审查', '没有再次派工权限']) expect(context.systemPrompt).toContain(text);
        expect(context.systemPrompt).not.toContain('只要求一条官方来源');
        expect(context.systemPrompt).not.toContain('Capability 返回 status=completed');
      }
      return faux.streamSimple(model, context, options);
    } };
  }, createAgent: options => new Agent(options) };
  const host = { request: async (method: any, payload: any) => {
    if (method === 'chat.collaboration') { states.push(structuredClone(payload.state)); return { saved: true }; }
    if (method === 'memory.call') return { result: { useEnabled: false, validRefs: [] } };
    if (method === 'coding.child') {
      operations.push(payload.operation);
      if (payload.operation === 'start') return { result: { editable: true } };
      if (payload.operation === 'finish') { expect(payload.successful).toBe(true); expect(parentFile).toBe(''); }
      if (payload.operation === 'integrate') { if(integrationOutcome==='committed')parentFile = childFile; return { result: { outcome: integrationOutcome } }; }
      return { result: { status: 'completed', diff: `+${childFile}`, files: ['answer.txt'] } };
    }
    if (method === 'coding.call') {
      const child = payload.actor === 'child_agent';
      if (child) expect(payload.childRunId).toBe(states.at(-1).tasks[0].runId);
      if (payload.command.operation === 'write') { expect(child).toBe(true); childFile = payload.command.text; return { result: { version: 'v2' } }; }
      if (payload.command.operation === 'exec') { expect(child ? childFile : parentFile).toBe('42'); return { result: { exitCode: 0, timedOut: false, output: 'answer verified', truncated: false } }; }
    }
    throw new Error('unexpected host operation');
  } };
  const tools = createToolRuntime({ audit: new FakeAuditSink(), codingHost: host });
  const input = request(); input.context.coding = { workspaceId: 'w', generation: 'g', name: 'project', editable: true };
  if (native) input.llm = { ...input.llm, provider: 'openai', baseUrl: 'https://api.openai.com/v1', modelId: 'gpt-6.1-sol' };
  const events: AgentWorkerEvent[] = [];
  const traceEvents: TraceEvent[] = [];
  const collector=createTraceCollector(event=>{traceEvents.push(event);});
  configureTraceCollector(collector);
  try{
    const root=startTraceSpan('request',input.requestId,{},null);
    await withTrace(root.context,()=>createPiChatAgent(runtime, [], undefined, {}, tools, undefined, undefined, 'main_agent', undefined, undefined, undefined, { host, tools }).run(input, event => events.push(event), new AbortController().signal));
  }finally{await collector.close();configureTraceCollector(undefined);}
  const integrationSpans=traceEvents.filter(event=>event.type==='span.end'&&event.kind==='tool'&&event.toolName==='integrate_agent_changes');
  expect(integrationSpans).toHaveLength(2);
  expect(integrationSpans.every(event=>event.type==='span.end'&&event.status===(integrationOutcome==='committed'?'succeeded':'failed'))).toBe(true);
  expect(parentFile).toBe(integrationOutcome==='committed'?'42':'');
  expect(operations).toEqual(['start', 'finish', 'result', 'integrate']);
  expect(childToolNames).toHaveLength(4);
  expect(parentToolNames[0]).toContain('discover_coding_tools');
  expect(parentToolNames[0]).not.toContain('spawn_agent');
  expect(parentToolNames[1]).toContain('spawn_agent');
  expect(parentToolNames[1]).toContain('list_agents');
  expect(parentToolNames[1]!.some(name => management.includes(name))).toBe(false);
  expect(parentToolNames[2]!.filter(name => !management.includes(name))).toEqual(parentToolNames[1]);
  for (const names of parentToolNames.slice(2)) for (const name of management) expect(names).toContain(name);
  expect(childToolNames.every(names => names.includes('finish_coding') && !names.includes('spawn_agent') && !names.includes('integrate_agent_changes'))).toBe(true);
  expect(events.at(-1)).toMatchObject({ type: 'completed', text: 'Reviewed integration result' });
  if (native) {
    for (const session of [0, 1, 2]) {
      const inputs = modelInputs.filter(input => input.session === session);
      expect(inputs.length).toBeGreaterThan(1);
      for (const [index, sent] of inputs.entries()) {
        expect(sent.systemPrompt).not.toContain('代码任务预算');
        const notices = sent.messages.filter(message => JSON.stringify(message.content).includes('宿主预算规则'));
        expect(notices).toHaveLength(session === 2 ? 2 : 1);
        if (index) expect(sent.messages.slice(0, inputs[index - 1]!.messages.length)).toEqual(inputs[index - 1]!.messages);
      }
    }
    const beforeHandoff = modelInputs.filter(input => input.session === 0).at(-1)!.messages;
    const resumed = modelInputs.find(input => input.session === 2)!.messages;
    expect(resumed.slice(0, beforeHandoff.length)).toEqual(beforeHandoff);
    expect(JSON.stringify(resumed)).toContain('private-handoff-reasoning');
    expect(JSON.stringify(resumed)).toContain('original-reasoning-signature');
    expect(events.filter(event => event.type === 'transcript_checkpoint').some(event => JSON.stringify(event).includes('宿主预算规则'))).toBe(false);
  }

});

it.each([undefined,1,3])('limits Coding to two running children and queues the third with restored concurrency %s', async restoredConcurrency => {
  const input=request();input.context.coding={workspaceId:'w',generation:'g',name:'project',editable:true};
  if(restoredConcurrency!==undefined){
    const previous=createAgentCoordinator({scopeId:'restored',owner:{kind:'chat',id:input.context.conversationId},limits:{deadline:Date.now()+600_000,concurrency:restoredConcurrency},execute:async()=>({result:{summary:'unused',text:'unused'}})});
    const snapshot=previous.snapshot();await previous.close();
    input.context.collaboration={version:1,scopeId:'restored',rootRequestId:input.requestId,revision:1,status:'running',snapshot:JSON.stringify(snapshot),modelCalls:7,remainingMs:600_000,searchConsumed:0,fetchConsumed:0,resultCursor:0,tasks:[],deliveredRunIds:[],memoryDependencies:{}};
  }
  const states:any[]=[];const started:string[]=[];const releases=new Map<string,()=>void>();let cleanup=false;
  const tools=createToolRuntime({audit:new FakeAuditSink(),codingHost:{request:async()=>({result:{}})}});
  const host={request:async(method:any,payload:any)=>{
    if(method==='chat.collaboration'){states.push(structuredClone(payload.state));return {saved:true};}
    if(payload.operation==='start'){started.push(payload.runId);return {result:{editable:true}};}
    return {result:{status:payload.operation==='cancel'?'cancelled':'completed'}};
  }};
  let turns=0;let session!:ReturnType<typeof createChatCollaborationSession>;
  const execute:ExecuteCollaborationTurn=async(r,emit,signal,turn)=>{
    if(turn.actor==='child_agent'){
      if(!cleanup)await new Promise<void>((resolve,reject)=>{releases.set(r.requestId,resolve);signal.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true});});
    }else if(turns++===0){
      try{
      for(const title of ['a','b','c'])await turn.tools.find(tool=>tool.name==='spawn_agent')!.execute(`spawn-${title}`,{title,instruction:`Implement ${title}`,maxSearchCalls:0,codingMode:'write'});
      await vi.waitFor(()=>expect(releases.size).toBeGreaterThanOrEqual(2));
      await new Promise(resolve=>setTimeout(resolve,0));
      expect(started).toHaveLength(2);
      expect(session.coordinator.snapshot().limits.concurrency).toBe(2);
      expect(session.coordinator.list()[2]!.runs[0]!.status).toBe('queued');
      releases.get(started[0]!)!();
      await vi.waitFor(()=>expect(releases.size).toBe(3));
      releases.get(started[1]!)!();releases.get(started[2]!)!();
      }finally{cleanup=true;for(const release of releases.values())release();tools.releaseTrace(r.requestId);}
    }else tools.releaseTrace(r.requestId);
    emit({requestId:r.requestId,type:'completed',text:'Done'});return [];
  };
  session=createChatCollaborationSession(input,()=>{},new AbortController().signal,{host,tools},execute);
  await session.run();
  expect(session.coordinator.list().map(task=>task.runs[0]!.status)).toEqual(['completed','completed','completed']);
  expect(states.at(-1).modelCalls).toBe(restoredConcurrency===undefined?0:7);
  if(restoredConcurrency!==undefined)expect(states.at(-1).remainingMs).toBeLessThanOrEqual(600_000);
});

it('reviews two concurrent writable Pi children and integrates both before parent verification',async()=>{
  const call=(name:string,args:any,id=name)=>assistant('',{content:[{type:'toolCall',id,name,arguments:args}],stopReason:'toolUse'});
  const states:any[]=[];const children=new Map<string,Map<string,string>>();const parent=new Map<string,string>();
  const active=new Set<string>();let maxActive=0;let modelRequests=0;let sessions=0;
  const order:string[]=[];const diffs:string[]=[];
  const scripts:FauxResponseStep[][]=[
    [call('discover_coding_tools',{group:'collaboration'}),assistant('',{content:['alpha','beta'].map(title=>({type:'toolCall' as const,id:`spawn-${title}`,name:'spawn_agent',arguments:{title,instruction:`Implement ${title}`,maxSearchCalls:0,codingMode:'write'}})),stopReason:'toolUse'}),async()=>{await vi.waitFor(()=>expect(states.at(-1).tasks.filter((task:any)=>task.status==='completed')).toHaveLength(2));return call('finish_coding',{summary:'Children dispatched; their changes still need parent review.'});}],
    [call('discover_coding_tools',{group:'files'}),call('write',{path:'a.txt',content:'A'}),call('bash',{command:'verify child'}),call('finish_coding',{summary:'Implemented a.txt'})],
    [call('discover_coding_tools',{group:'files'}),call('write',{path:'b.txt',content:'B'}),call('bash',{command:'verify child'}),call('finish_coding',{summary:'Implemented b.txt'})],
    [()=>call('read_agent_result',{taskId:states.at(-1).tasks[0].taskId,runId:states.at(-1).tasks[0].runId},'read-a'),()=>call('read_agent_result',{taskId:states.at(-1).tasks[1].taskId,runId:states.at(-1).tasks[1].runId},'read-b'),()=>call('integrate_agent_changes',{childRunId:states.at(-1).tasks[0].runId},'integrate-a'),()=>call('integrate_agent_changes',{childRunId:states.at(-1).tasks[1].runId},'integrate-b'),call('bash',{command:'verify combined parent'}),call('finish_coding',{summary:'Reviewed and verified both changes'})],
  ];
  const runtime:PiRuntime={createSession(){const index=sessions++;const faux=createFauxCore({api:'openai-completions',provider:'deepfield-llm-1',tokensPerSecond:100000});faux.setResponses(scripts[index]??[assistant('unexpected extra request')]);return {model:faux.getModel(),streamFn:(model,context,options)=>{admitModelRequest();modelRequests++;return faux.streamSimple(model,context,options);}};},createAgent:options=>new Agent(options)};
  const host={request:async(method:any,payload:any)=>{
    if(method==='chat.collaboration'){states.push(structuredClone(payload.state));return {saved:true};}
    if(method==='memory.call')return {result:{useEnabled:false,validRefs:[]}};
    if(method==='coding.child'){
      if(payload.operation==='start'){children.set(payload.runId,new Map());active.add(payload.runId);maxActive=Math.max(maxActive,active.size);await vi.waitFor(()=>expect(children.size).toBe(2));return {result:{editable:true}};}
      if(payload.operation==='finish'){active.delete(payload.runId);return {result:{status:'completed'}};}
      if(payload.operation==='result'){const diff=[...children.get(payload.runId)!].map(([path,text])=>`${path}\n+${text}`).join('\n');diffs.push(diff);order.push('review');return {result:{status:'completed',diff,files:[...children.get(payload.runId)!.keys()]}};}
      if(payload.operation==='integrate'){expect(diffs).toHaveLength(2);for(const [path,text] of children.get(payload.runId)!)parent.set(path,text);order.push('integrate');return {result:{outcome:'committed'}};}
    }
    if(method==='coding.call'){
      if(payload.actor==='child_agent'){
        const files=children.get(payload.childRunId)!;
        if(payload.command.operation==='write'){files.set(payload.command.path,payload.command.text);return {result:{version:'v2'}};}
        expect([...files.values()]).toHaveLength(1);
      }else{expect(Object.fromEntries(parent)).toEqual({'a.txt':'A','b.txt':'B'});order.push('verify');}
      return {result:{exitCode:0,timedOut:false,output:'verified',truncated:false}};
    }
    throw new Error('unexpected operation');
  }};
  const tools=createToolRuntime({audit:new FakeAuditSink(),codingHost:host});const input=request();input.context.coding={workspaceId:'w',generation:'g',name:'project',editable:true};
  const events:AgentWorkerEvent[]=[];
  await createPiChatAgent(runtime,[],undefined,{},tools,undefined,undefined,'main_agent',undefined,undefined,undefined,{host,tools}).run(input,event=>events.push(event),new AbortController().signal);
  expect(maxActive).toBe(2);expect(diffs.join('\n')).toContain('a.txt\n+A');expect(diffs.join('\n')).toContain('b.txt\n+B');
  expect(order).toEqual(['review','review','integrate','integrate','verify']);
  expect(states.at(-1).modelCalls).toBe(modelRequests);expect(modelRequests).toBeLessThanOrEqual(40);
  expect(events.filter(event=>event.type==='completed')).toEqual([expect.objectContaining({type:'completed',text:'Reviewed and verified both changes'})]);
});
