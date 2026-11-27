import { expect, it } from 'vitest';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { FakeAuditSink } from '@deepfield/base/tools/runtime';
import { createToolRuntime } from './tool-runtime.js';
import { createCollaborationTools } from '../chat/collaboration-tools.js';
import { createPiChatInteractionTools } from './pi-chat-interaction-tools.js';
import { createExecutionHandoff } from '../agent/execution-handoff.js';
import { request } from '../agent/pi-chat-agent-test-helpers.js';
import { projectCodingTools } from './coding-input-projection.js';

function withoutDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDescriptions);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'description').map(([key, item]) => [key, withoutDescriptions(item)]));
}
function tools() {
  const sessions = createToolRuntime({ audit: new FakeAuditSink(), codingHost: { request: async () => ({ result: {} }) } as never });
  const collaboration = createCollaborationTools({ requestId: 'scope', coordinator: {} as never, audit: new FakeAuditSink(), admitNewWork() {}, codingEditable: true, codingChild: async () => ({}) });
  const question = createPiChatInteractionTools(request(), { request: async () => ({ result: {} }) } as never, createExecutionHandoff())[0]!;
  return { sessions, all: [...collaboration, question, ...sessions.createAgentTools({ traceId: 'scope', actor: 'main_agent', coding: { chatRequestId: 'scope', editable: true } })] };
}

it('copies the actual 18 tool descriptions without changing executable capabilities, order or any schema constraint', () => {
  const { sessions, all } = tools();
  try {
    expect(all).toHaveLength(18);
    const before = JSON.stringify(all);
    const projected = projectCodingTools(all);
    expect(projected.map(tool => tool.name)).toEqual(all.map(tool => tool.name));
    expect(JSON.stringify(projected)).not.toBe(before);
    for (let index = 0; index < all.length; index++) {
      expect(projected[index]!.execute).toBe(all[index]!.execute);
      expect(projected[index]!.label).toBe(all[index]!.label);
      expect(withoutDescriptions(projected[index]!.parameters)).toEqual(withoutDescriptions(all[index]!.parameters));
      expect(projected[index]).not.toBe(all[index]);
    }
    expect(JSON.stringify(all)).toBe(before);
    expect(projectCodingTools(all).map(tool => tool.description)).toEqual(projected.map(tool => tool.description));
    const write = projected.find(tool => tool.name === 'write')!;
    expect(write.parameters).not.toBe(all.find(tool => tool.name === 'write')!.parameters);
    expect(Value.Check(write.parameters, { path: 'src/x.py', content: 'value' })).toBe(true);
    expect(Value.Check(write.parameters, { path: 'src/x.py', content: 'value', unexpected: true })).toBe(false);
    expect(Value.Check(write.parameters, { path: 'src/x.py', content: 'value', version: 'a'.repeat(64) })).toBe(false);
    expect(Value.Check(projected.find(tool => tool.name === 'read')!.parameters, { path: 'src/x.py', version: 'a'.repeat(64) })).toBe(false);
    expect(Value.Check(projected.find(tool => tool.name === 'bash')!.parameters, { command: 'true', timeout: 31 })).toBe(true);
    expect(Value.Check(projected.find(tool => tool.name === 'bash')!.parameters, { command: 'true', timeout: 0 })).toBe(false);
    expect(Value.Check(projected.find(tool => tool.name === 'read')!.parameters, { path: '.', cursor: '' })).toBe(false);
  } finally { sessions.releaseTrace('scope'); }
});

it('preserves explicit operation protocols and leaves new and child utility tools unchanged', () => {
  const { sessions, all } = tools();
  try {
    const projected = projectCodingTools(all);
    const prose = (name: string) => { const tool = projected.find(item => item.name === name)!; return tool.description + JSON.stringify(tool.parameters); };
    expect(prose('write')).toMatch(/read.*version/iu);
    expect(prose('write')).toMatch(/bash.*(?:not|no)|(?:not|no).*bash/iu);
    for (const name of ['read', 'list_files', 'search_files']) {
      expect(prose(name)).toContain('nextCursor');
      expect(prose(name)).toContain('offset');
    }
    expect(prose('search_files')).toContain('readCursor');
    expect(prose('search_files')).toContain('complete=false');
    expect(prose('search_files')).toContain('uncovered');
    expect(prose('search_files')).toContain('hashedBytes');
    expect(prose('bash')).toContain('pipefail');
    expect(prose('bash')).toContain('SIGPIPE');
    expect(prose('read_command_output')).toMatch(/(?:not|no).*rerun|rerun.*(?:not|no)/iu);
    expect(prose('finish_coding')).toContain('alone');
    expect(prose('finish_coding')).toContain('plain text');
    expect(prose('send_agent_message')).toContain('queued');
    expect(prose('send_agent_message')).toContain('delivered');
    expect(prose('read_agent_result')).toContain('changeOffset');
    expect(prose('integrate_agent_changes')).toContain('parent');
    expect(prose('request_user_input')).toMatch(/(?:not|no|never).*approv/iu);
    const utility = { name: 'future_utility', label: 'utility', description: 'New utility instructions', parameters: Type.Object({ value: Type.String({ minLength: 1, description: 'Keep this rule.' }) }), execute: async () => ({ content: [], details: {} }) };
    expect(projectCodingTools([utility])[0]).toBe(utility);
  } finally { sessions.releaseTrace('scope'); }
});
