import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { CodingWorkspaceHost } from './workspace-host.js';
import { createToolWorkerHost } from '../tool-worker-host.js';
import { HostClient } from '../../worker/host-client.js';
import { createToolRuntime } from '../../worker/tools/tool-runtime.js';

it('reads actual selected content through Pi, Runner, host RPC and scoped snapshot; revocation blocks the same tool', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coding-chain-'));
  const source = join(root, 'source'); await mkdir(source);
  await writeFile(join(source, 'example.ts'), 'const total = 42;\nexport { total };\n');
  const workspace = new CodingWorkspaceHost(join(root, 'private'), [], id => id === 'conversation');
  await workspace.initialize();
  const audit = { start: async () => {}, finish: async () => {} };
  let host!: ReturnType<typeof createToolWorkerHost>;
  const calls: any[] = [];
  const client = new HostClient({ postMessage: value => { calls.push(value); host.handleRequest(value); } });
  host = createToolWorkerHost({ audit, secrets: { get: () => undefined }, coding: workspace,
    postMessage: value => client.handleReply(value as Parameters<HostClient['handleReply']>[0]) });
  const tools = createToolRuntime({ audit, codingHost: client });
  try {
    await workspace.choose('conversation', async () => source);
    await workspace.begin('request', 'conversation');
    const available = tools.createAgentTools({ traceId: 'request', actor: 'main_agent', coding: { chatRequestId: 'request' } });
    const read = available.find(tool => tool.name === 'read')!;
    const result = await read.execute('read-1', { path: '/workspace/example.ts', offset: 2, limit: 1 }, new AbortController().signal);
    expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'text', text: expect.stringContaining('export { total };') })]));
    expect(JSON.stringify(result)).not.toContain('const total = 42;');
    expect(JSON.stringify(await read.execute('read-2', { path: 'example.ts', offset: 2, limit: 1 }))).toContain('export { total };');
    expect(calls.filter(call => call.method === 'coding.call').map(call => call.payload.command.path)).toEqual(['example.ts', 'example.ts']);
    workspace.cancel('request');
    await expect(read.execute('read-3', { path: '/workspace/example.ts' }, new AbortController().signal)).rejects.toThrow();
  } finally {
    tools.releaseTrace('request'); client.dispose(); host.dispose();
    await workspace.dispose(); await rm(root, { recursive: true, force: true });
  }
});
