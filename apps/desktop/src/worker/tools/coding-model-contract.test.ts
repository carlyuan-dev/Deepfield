import { expect, it } from 'vitest';
import { PiModelGateway } from '@deepfield/base/model/runtime';
import { createUsageCollector } from '@deepfield/base/usage/runtime';
import { createCodingToolDefinitions } from './coding-tools.js';

it('keeps first-page Coding arguments optional in the actual Responses request', async () => {
  const requests: any[] = [];
  const usage = createUsageCollector({ now: () => new Date().toISOString(), createId: () => crypto.randomUUID(), getRecorder: () => ({ async recordStart() { return true; }, async recordFinish() { return true; } }) });
  const snapshot = { id: 'wire-test', name: 'wire-test', provider: 'openai' as const, protocol: 'openai_compatible' as const, baseUrl: 'https://api.openai.com/v1', modelId: 'gpt-6.1-sol', contextWindow: 128000, apiKey: 'test-key' };
  const gateway = new PiModelGateway({ usage, snapshotIdentity: () => ({}), fetch: async (_url, init) => {
    requests.push(JSON.parse(init!.body as string));
    return new Response('data: '+JSON.stringify({ type: 'response.completed', response: { id: 'fixture', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } } })+'\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  const definitions = createCodingToolDefinitions({ request: async () => { throw new Error('not executing tools'); } }, () => undefined);
  const tools = definitions.slice(0, 3).map(d => ({ name: d.identity.name, description: d.description, parameters: d.inputSchema }));
  await gateway.createStream(snapshot)(gateway.createModel(snapshot), { messages: [{ role: 'user', content: 'Inspect the project.', timestamp: 1 }], tools }, { apiKey: snapshot.apiKey }).result();
  expect(requests).toHaveLength(1);
  for (const tool of requests[0].tools) {
    expect(tool.strict).toBe(false);
    expect(tool.parameters.required).toEqual(tool.name === 'search_files' ? ['path', 'query'] : ['path']);
    expect(tool.parameters.required).not.toContain('cursor');
    expect(tool.parameters.required).not.toContain('offset');
    expect(tool.parameters.additionalProperties).toBe(false);
  }
});
