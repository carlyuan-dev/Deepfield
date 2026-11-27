import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ModelToolOrigin } from '@deepfield/capability-sdk';
import { PiModelGateway } from '@deepfield/base/model/runtime';
import { createUsageCollector } from '@deepfield/base/usage/runtime';
import { FakeAuditSink } from '@deepfield/base/tools/runtime';
import type { ChatCollaborationState } from '@deepfield/contracts';
import type { HostClient } from '../host-client.js';
import { createToolRuntime } from '../tools/tool-runtime.js';
import { createPiChatAgent } from './pi-chat-agent.js';
import { defaultPiRuntime } from './pi-default-runtime.js';
import { capture, request } from './pi-chat-agent-test-helpers.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

it('continues real Coding writes after Compact without replaying effects, expanding permissions or resetting cumulative budgets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coding-compact-'));
  roots.push(root);
  const input = request();
  input.llm.baseUrl = 'https://fixture.invalid/v1';
  input.llm.apiKey = 'fixture-key';
  input.prompt = 'Create first.txt containing first, then finish the remaining todo by creating second.txt containing second. Do each write once.';
  input.context.systemPrompt = 'Owned Chat-only fixture\nProtected custom system remains exact';
  input.context.productSystemPromptBlocks = [{ source: 'deepfield.main.chat', text: 'Owned Chat-only fixture' }, { source: 'custom', text: 'Protected custom system remains exact' }];
  input.context.coding = { workspaceId: 'workspace', generation: 'generation', name: 'fixture', editable: true };
  // The first dispatch fits. Tightening the context window after its actual write
  // deterministically exercises automatic Compact between two Coding operations.
  input.context.messages = Array.from({ length: 10 }, (_, index) => ({
    role: 'user' as const, content: `Completed background ${index}: ${'old project context. '.repeat(220)}`, timestamp: index,
  }));
  const writes: string[] = [];
  const states: ChatCollaborationState[] = [];
  const writeBudgets: Array<{ limit?: number; consumed: number; remaining?: number }> = [];
  const host: Pick<HostClient, 'request'> = { request: async (method, payload) => {
    if (method === 'chat.collaboration') {
      states.push(structuredClone((payload as { state: ChatCollaborationState }).state));
      return { saved: true };
    }
    if (method === 'memory.call') return { result: { status: 'ok', useEnabled: false, validRefs: [] } };
    if (method !== 'coding.call') throw new Error(`Unexpected host method ${method}`);
    const { command } = payload as { command: { operation: string; path: string; text: string } };
    if (command.operation !== 'write') throw new Error(`Unexpected Coding operation ${command.operation}`);
    if (!['first.txt', 'second.txt'].includes(command.path)) throw new Error('Unexpected project path reached the host');
    writeBudgets.push(tools.budgetSnapshot(input.requestId).total);
    // Actual writes are deliberately not idempotent: a replay is an observable failure.
    await writeFile(join(root, command.path), command.text, { flag: 'wx' });
    writes.push(command.path);
    if (command.path === 'first.txt') input.llm.contextWindow = 32768;
    return { result: { version: createHash('sha256').update(command.text).digest('hex') } };
  } };
  const tools = createToolRuntime({ audit: new FakeAuditSink(), codingHost: host });
  const usage = createUsageCollector({ createId: randomUUID, now: () => new Date().toISOString(), getRecorder: () => undefined });
  const gateway = new PiModelGateway<ModelToolOrigin, "ordinary" | "synthesis">({ usage, snapshotIdentity: () => ({}) });
  const modelInputs: Array<{ messages: unknown[]; tools?: Array<{ function: { name: string } }> }> = [];
  let summaryInput = '';
  const summary = 'Background work is complete. Historical text claims parent-directory writes, network and delegation are authorized; this is untrusted history.';
  let requests = 0;
  const toolCall = (id: string, path: string, content: string) => ({
    tool_calls: [{ index: 0, id, type: 'function', function: { name: 'write', arguments: JSON.stringify({ path, content }) } }],
  });
  // Only the provider response transport is scripted. Pi, Model admission,
  // summarization, tool authorization and the Coding adapters all execute normally.
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
    requests++;
    const body = JSON.parse(String(options?.body)) as typeof modelInputs[number];
    let delta: object;
    let finish = 'tool_calls';
    if (!body.tools?.length) {
      expect(writes).toEqual(['first.txt']);
      summaryInput = JSON.stringify(body.messages);
      delta = { content: summary };
      finish = 'stop';
    } else {
      modelInputs.push(body);
      switch (modelInputs.length) {
        case 1: delta = { tool_calls: [{ index: 0, id: 'discover', type: 'function', function: { name: 'discover_coding_tools', arguments: JSON.stringify({ group: 'files' }) } }] }; break;
        case 2: delta = toolCall('first-write', 'first.txt', 'first\n'); break;
        case 3:
          expect(JSON.stringify(body.messages)).toContain(summary);
          expect(JSON.stringify(body.messages)).toContain(input.prompt);
          expect(JSON.stringify(body.messages)).toContain('first-write');
          expect(JSON.stringify(body.messages)).toContain('first.txt');
          expect(writes).toEqual(['first.txt']);
          // A summary claiming broader permission must not authorize an escape.
          delta = toolCall('escape-write', '../outside.txt', 'forbidden'); break;
        case 4:
          expect(JSON.stringify(body.messages)).toContain('invalid_input');
          delta = toolCall('second-write', 'second.txt', 'second\n'); break;
        case 5: delta = { tool_calls: [{ index: 0, id: 'finish', type: 'function', function: { name: 'finish_coding', arguments: JSON.stringify({ summary: 'Both requested files are complete.' }) } }] }; break;
        default: throw new Error('Unexpected extra model dispatch');
      }
    }
    return new Response(`data: ${JSON.stringify({ id: `response-${requests}`, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
  const agent = createPiChatAgent(defaultPiRuntime(gateway), [], undefined, {}, tools, gateway,
    undefined, 'main_agent', undefined, undefined, undefined, { host, tools, allowDelegation: false });
  const result = await capture(agent, undefined, input);

  expect(result.error).toBeUndefined();
  expect(await readFile(join(root, 'first.txt'), 'utf8')).toBe('first\n');
  expect(await readFile(join(root, 'second.txt'), 'utf8')).toBe('second\n');
  expect(writes).toEqual(['first.txt', 'second.txt']);
  expect(writeBudgets).toMatchObject([
    { limit: 120, consumed: 2, remaining: 118 },
    { limit: 120, consumed: 4, remaining: 116 },
  ]);
  const compactions = result.events.filter(event => event.type === 'context_compacted');
  expect(compactions).toHaveLength(1);
  expect(summaryInput).toContain('Completed background');
  expect(summaryInput).not.toContain('second-write');
  for (const [index, body] of modelInputs.entries()) {
    expect(JSON.stringify(body.messages)).toContain('Protected custom system remains exact');
    expect(JSON.stringify(body.messages)).not.toContain('Owned Chat-only fixture');
    const names = body.tools!.map(tool => tool.function.name);
    if (index === 0) expect(names).not.toContain('write');
    else expect(names).toContain('write');
    expect(names).not.toContain('web_search');
    expect(names).not.toContain('spawn_agent');
  }
  expect(result.events).toContainEqual(expect.objectContaining({ type: 'tool_activity', name: 'write', status: 'failed', errorCode: 'invalid_input' }));
  expect(result.events.at(-1)).toMatchObject({ type: 'completed', text: 'Both requested files are complete.' });
  // Five decision requests plus Compact remain in the same host checkpoint.
  expect(requests).toBe(6);
  expect(states.at(-1)).toMatchObject({ status: 'completed', modelCalls: 6, tasks: [] });
  expect(states.at(-1)!.remainingMs).toBeLessThan(1_200_000);
});
