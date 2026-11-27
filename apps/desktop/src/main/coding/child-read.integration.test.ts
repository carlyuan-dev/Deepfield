import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { CodingWorkspaceHost } from './workspace-host.js';
import { createToolWorkerHost } from '../tool-worker-host.js';
import { HostClient } from '../../worker/host-client.js';
import { createToolRuntime } from '../../worker/tools/tool-runtime.js';
import { Agent } from '@earendil-works/pi-agent-core';
import { createFauxCore, type FauxResponseStep } from '@earendil-works/pi-ai';
import { createPiChatAgent, type PiRuntime } from '../../worker/agent/pi-chat-agent.js';
import { assistant, request } from '../../worker/agent/pi-chat-agent-test-helpers.js';

it('binds child reads to the current parent scope, shares budget and rejects forged or revoked access', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coding-child-'));
  const source = join(root, 'source'); await mkdir(source);
  await writeFile(join(source, 'example.ts'), 'export const answer = 42;\n');
  const workspace = new CodingWorkspaceHost(join(root, 'private'), [], id => id === 'conversation');
  await workspace.initialize();
  const calls: any[] = [];
  const audit = { start: async () => {}, finish: async () => {} };
  let host!: ReturnType<typeof createToolWorkerHost>;
  const client = new HostClient({ postMessage: value => { calls.push(value); host.handleRequest(value); } });
  host = createToolWorkerHost({ audit, secrets: { get: () => undefined }, coding: workspace,
    postMessage: value => client.handleReply(value) });
  const runtime = createToolRuntime({ audit, codingHost: client });
  try {
    await workspace.choose('conversation', async () => source);
    await workspace.begin('parent', 'conversation');
    runtime.bindBudgetScope('shared', { maxCalls: 5 });
    runtime.attachBudgetScope('parent', 'shared');
    runtime.attachBudgetScope('child', 'shared');
    runtime.bindCodingChild('child', { chatRequestId: 'parent' });
    const tools = runtime.createAgentTools({ traceId: 'child', actor: 'child_agent' });
    const read = tools.find(tool => tool.name === 'read')!;
    expect(JSON.stringify(await read.execute('read-call', { path: '/workspace/example.ts' }))).toContain('answer = 42');
    expect(calls.find(call => call.method === 'coding.call').payload).toMatchObject({ chatRequestId: 'parent', actor: 'child_agent', toolCallId: 'child:read-call' });
    expect(runtime.budgetSnapshot('parent').total.consumed).toBe(1);
    const list = tools.find(tool => tool.name === 'list_files')!;
    expect(JSON.stringify(await list.execute('list-call', { path: '/workspace' }))).toContain('example.ts');
    const search = tools.find(tool => tool.name === 'search_files')!;
    expect(JSON.stringify(await search.execute('search-call', { path: '/workspace', query: 'answer' }))).toContain('answer = 42');
    for (const actor of ['child_agent', 'capability'] as const) {
      await expect(runtime.run({ requestId: 'direct', kind: 'tool.run', executionId: `write-${actor}`, traceId: 'child', actor, tool: { name: 'write', version: 1 }, input: { path: 'example.ts', content: 'denied' } }, () => {}, new AbortController().signal)).resolves.toMatchObject({ status: 'failed' });
      await expect(runtime.run({ requestId: 'direct', kind: 'tool.run', executionId: `edit-${actor}`, traceId: 'child', actor, tool: { name: 'edit', version: 1 }, input: { path: 'example.ts', edits: [{ oldText: '42', newText: '0' }] } }, () => {}, new AbortController().signal)).resolves.toMatchObject({ status: 'failed' });
      await expect(runtime.run({ requestId: 'direct', kind: 'tool.run', executionId: `exec-${actor}`, traceId: 'child', actor, tool: { name: 'bash', version: 1 }, input: { command: 'touch forbidden' } }, () => {}, new AbortController().signal)).resolves.toMatchObject({ status: 'failed' });
    }
    expect(() => runtime.createAgentTools({ traceId: 'child', actor: 'child_agent', coding: { chatRequestId: 'foreign' } })).toThrow('coding');
    expect(runtime.createAgentTools({ traceId: 'unbound', actor: 'child_agent' }).some(tool => tool.name === 'read')).toBe(false);
    await expect(runtime.run({ requestId: 'unbound', kind: 'tool.run', executionId: 'unbound-read', traceId: 'unbound', actor: 'child_agent', tool: { name: 'read', version: 1 }, input: { path: 'example.ts' } }, () => {}, new AbortController().signal)).resolves.toMatchObject({ status: 'failed' });
    await expect(client.request('coding.call', { chatRequestId: 'unbound', actor: 'child_agent', toolCallId: 'unbound-host-read', command: { operation: 'read', path: 'example.ts' } })).resolves.toMatchObject({ result: { status: 'error', code: 'scope_closed' } });
    await expect(client.request('coding.call', { chatRequestId: 'parent', actor: 'child_agent', toolCallId: 'direct-write', command: { operation: 'write', path: 'example.ts', text: 'forbidden', expectedVersion: null } })).resolves.toMatchObject({ result: { status: 'error', code: 'permission_denied' } });
    await expect(client.request('coding.call', { chatRequestId: 'parent', actor: 'child_agent', toolCallId: 'direct-exec', command: { operation: 'exec', command: 'touch forbidden', timeoutSeconds: 1 } })).resolves.toMatchObject({ result: { status: 'error', code: 'permission_denied' } });
    workspace.cancel('parent');
    await expect(read.execute('stale-read', { path: '/workspace/example.ts' })).rejects.toThrow('scope_closed');
    await workspace.end('parent');
    workspace.clear('conversation');
    await workspace.choose('conversation', async () => source);
    await workspace.begin('new-parent', 'conversation');
    await expect(read.execute('after-rebind', { path: 'example.ts' })).rejects.toThrow('scope_closed');
  } finally {
    runtime.releaseTrace('child'); runtime.releaseTrace('parent'); runtime.releaseTrace('unbound'); runtime.releaseBudgetScope('shared');
    client.dispose(); host.dispose(); await workspace.dispose(); await rm(root, { recursive: true, force: true });
  }
});

it('a coordinated Pi child reads the selected project through the installed worker and host without write tools', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coding-collaboration-'));
  const source = join(root, 'source'); await mkdir(source);
  await writeFile(join(source, 'answer.ts'), 'export const answer = 73;\n');
  const workspace = new CodingWorkspaceHost(join(root, 'private'), [], () => true);
  await workspace.initialize();
  const audits: any[] = [];
  const audit = { start: async (record: unknown) => { audits.push(record); }, finish: async () => {} };
  let host!: ReturnType<typeof createToolWorkerHost>;
  const client = new HostClient({ postMessage: value => host.handleRequest(value) });
  host = createToolWorkerHost({ audit, secrets: { get: () => undefined }, coding: workspace,
    collaboration: { save: async () => {} }, memory: { call: async () => ({ status: 'ok', useEnabled: false, validRefs: [] }) },
    postMessage: value => client.handleReply(value) });
  const tools = createToolRuntime({ audit, codingHost: client });
  const scripts: FauxResponseStep[][] = [
    [assistant('', { content: [{ type: 'toolCall', id: 'spawn', name: 'spawn_agent', arguments: { title: 'Read project', maxSearchCalls: 0, instruction: 'Read answer.ts and return the value.' } }], stopReason: 'toolUse' }), assistant('Waiting for project review')],
    [context => {
      const names = (context.tools ?? []).map(tool => tool.name);
      expect(names).toEqual(expect.arrayContaining(['read', 'list_files', 'search_files']));
      expect(names.filter(name => ['edit', 'write', 'bash', 'prepare_coding_task', 'prepare_coding_apply', 'spawn_agent'].includes(name))).toEqual([]);
      return assistant('', { content: [{ type: 'toolCall', id: 'read-child', name: 'read', arguments: { path: 'answer.ts' } }], stopReason: 'toolUse' });
    }, context => {
      expect(JSON.stringify(context.messages.findLast(message => message.role === 'toolResult'))).toContain('answer = 73');
      return assistant('The selected project exports answer = 73.');
    }],
    [context => { expect(JSON.stringify(context.messages)).toContain('answer = 73'); return assistant('The child verified answer = 73.'); }],
  ];
  let index = 0;
  const runtime: PiRuntime = { createSession() {
    const faux = createFauxCore({ api: 'openai-completions', provider: 'deepfield-llm-1', tokensPerSecond: 100000 });
    faux.setResponses(scripts[index++] ?? [assistant('unexpected session')]);
    return { model: faux.getModel(), streamFn: faux.streamSimple.bind(faux) };
  }, createAgent: options => new Agent(options) };
  try {
    const input = request();
    await workspace.choose(input.context.conversationId, async () => source);
    input.context.coding = (await workspace.begin(input.requestId, input.context.conversationId))!;
    const agent = createPiChatAgent(runtime, [], undefined, {}, tools, undefined, undefined, 'main_agent', undefined, undefined, undefined, { host: client, tools });
    const events: any[] = [];
    await agent.run(input, event => events.push(event), new AbortController().signal);
    expect(events).toContainEqual(expect.objectContaining({ type: 'completed', text: 'The child verified answer = 73.' }));
    expect(audits).toContainEqual(expect.objectContaining({ tool: { name: 'read', version: 1 }, actor: 'child_agent' }));
  } finally {
    client.dispose(); host.dispose(); await workspace.dispose(); await rm(root, { recursive: true, force: true });
  }
});
