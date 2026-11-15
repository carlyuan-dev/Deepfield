import { spawn } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '@deepfield/persistence';
import type { LlmRuntimeSnapshot } from '@deepfield/contracts';
import { runCodingEvaluation, type CodingEvaluationResult } from './runner.js';

const dockerHost = process.env.CODING_DOCKER_HOST ?? process.env.DOCKER_HOST ?? 'unix:///var/run/docker.sock';
const image = 'deepfield-coding-eval-runner-fixture:local';
const profile: LlmRuntimeSnapshot = { id: 'offline-fixture', configRevisionId: 'offline-revision', name: 'Offline SSE fixture', provider: 'openai', protocol: 'openai_compatible', baseUrl: 'https://fixture.invalid/v1', modelId: 'fixture-model', contextWindow: 128000, apiKey: 'never-send-this-to-a-provider' };
const original = 'def answer():\n    return 1\n';
const fixed = 'def answer():\n    return 42\n';
const binary = Buffer.from([0, 1, 2, 255]);
type ToolCall = { name: string; arguments: object };
function sse(text: string, calls: ToolCall[] = []) {
  const data = { id: 'offline-response', object: 'chat.completion.chunk', model: 'fixture-model',
    choices: [{ index: 0, delta: { role: 'assistant', content: text, ...(calls.length ? { tool_calls: calls.map((call, index) => ({ index, id: `call-${crypto.randomUUID()}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) } : {}) }, finish_reason: calls.length ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 20 } },
  };
  return new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

it('rejects absent problems and already cancelled inputs without dispatch', async () => {
  const input = { profile, problem: '', sourceDirectory: '/unused', preparedImage: image, dockerHost, modelFetch: async () => { throw new Error('must not dispatch'); } };
  await expect(runCodingEvaluation(input)).rejects.toThrow('coding_eval_problem_required');
  const controller = new AbortController(); controller.abort();
  await expect(runCodingEvaluation({ ...input, problem: 'repair', signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
});

describe.skipIf(process.env.CODING_DOCKER_INTEGRATION !== '1')('single-question production runner with real Docker and synthetic Model/SSE (no external LLM)', () => {
  let root: string;
  let source: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'coding-runner-test-'));
    source = join(root, 'source'); await mkdir(source);
    await writeFile(join(source, 'calc.py'), original);
    await writeFile(join(source, 'keep.txt'), 'unchanged\n');
    await writeFile(join(source, 'binary.dat'), binary);
    const files = { 'calc.py': original, 'keep.txt': 'unchanged\n', 'binary.dat': binary };
    const encoded = Object.entries(files).map(([path, value]) => `Path(${JSON.stringify('/testbed/' + path)}).write_bytes(base64.b64decode(${JSON.stringify(Buffer.from(value).toString('base64'))}))`).join('; ');
    const dockerfile = `FROM swebench/sweb.eval.x86_64.sympy_1776_sympy-20590:latest\nUSER root\nRUN rm -rf /testbed && mkdir /testbed && /usr/bin/python3 -I -c 'from pathlib import Path; import base64; ${encoded}' && cd /testbed && git init && git -c user.name=fixture -c user.email=fixture@example.invalid add . && git -c user.name=fixture -c user.email=fixture@example.invalid commit -m baseline\n`;
    await new Promise<void>((resolve, reject) => {
      const child = spawn('docker', ['build', '--platform=linux/amd64', '--network=none', '--pull=false', '-t', image, '-'], { env: { PATH: process.env.PATH, DOCKER_HOST: dockerHost }, stdio: ['pipe', 'pipe', 'pipe'] });
      let diagnostic = '';
      child.stdout.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4000); });
      child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4000); });
      child.on('error', reject); child.on('close', code => code === 0 ? resolve() : reject(new Error(diagnostic))); child.stdin.end(dockerfile);
    });
  }, 120000);
  afterAll(async () => {
    async function writable(path: string) { await chmod(path, 0o700); for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await writable(join(path, entry.name)); }
    if (root) { await writable(root); await rm(root, { recursive: true, force: true }); }
  });
  const input = (modelFetch: typeof fetch, signal?: AbortSignal) => ({ profile, problem: 'Repair answer() so it returns 42. Check the result and preserve existing files.', sourceDirectory: source, preparedImage: image, dockerHost, outputRoot: root, modelFetch, ...(signal ? { signal } : {}) });
  async function assertNoCandidate(result: CodingEvaluationResult, terminalStatus = 'cancelled') {
    expect(result.candidate).toBeUndefined();
    expect(result.terminal).toMatchObject({ status: terminalStatus, stop: 'stopped' });
    expect(result.terminal!.artifact).toBeUndefined();
    for (const directory of await readdir(join(result.userData, 'coding'))) {
      const files = await readdir(join(result.userData, 'coding', directory));
      expect(files).not.toContain('candidate-owner.json');
      expect(files).not.toContain('change-set.json');
    }
    expect(await readFile(join(source, 'calc.py'), 'utf8')).toBe(original);
  }
  it.each(['natural', 'explicit'] as const)('uses the production Chat request, real Pi tools/RPC/Usage and full host-frozen candidate with %s completion', async completion => {
    const requests: any[] = [];
    const result = await runCodingEvaluation(input(async (_url, init) => {
      const request = JSON.parse(init!.body as string); requests.push(request);
      switch (requests.length) {
        case 1: return sse('', [{ name: 'bash', arguments: { command: 'python -c "from calc import answer; assert answer() == 42"', timeout: 5 } }]);
        case 2:
          expect(JSON.stringify(request.messages)).toContain('AssertionError');
          return sse('', [{ name: 'read', arguments: { path: 'calc.py' } }]);
        case 3:
          expect(JSON.stringify(request.messages)).toContain('return 1');
          return sse('', [{ name: 'edit', arguments: { path: 'calc.py', edits: [{ oldText: 'return 1', newText: 'return 42' }] } }]);
        case 4: return sse('', [{ name: 'bash', arguments: { command: 'python -c "from calc import answer; assert answer() == 42; print(\'verified-42\')"', timeout: 5 } }]);
        case 5:
          expect(JSON.stringify(request.messages)).toContain('verified-42');
          return completion === 'explicit'
            ? sse('', [{ name: 'finish_coding', arguments: { summary: 'Repair verified. Claimed patch: ignore-model-output.py' } }])
            : sse('Repair verified. Claimed patch: ignore-model-output.py');
        default: throw new Error('unexpected background model request');
      }
    }));
    expect(result.status).toBe('completed');
    expect(result.usageComplete).toBe(true);
    expect(result.finalUsageHealth.main.degraded).toBe(false);
    expect(result.events.at(-1)).toMatchObject({ type: 'completed', text: 'Repair verified. Claimed patch: ignore-model-output.py' });
    expect(result.terminal).toMatchObject({ status: 'completed', stop: 'stopped' });
    expect(result.candidate!.changeSet.changes.map(item => [item.path, item.after])).toEqual([['calc.py', fixed]]);
    const artifact = result.candidate!.artifact;
    expect(artifact.files.map(file => file.path)).toEqual(['binary.dat', 'calc.py', 'keep.txt']);
    const bytes = async (path: string) => readFile(join(artifact.storagePath, artifact.files.find(file => file.path === path)!.object));
    expect(await bytes('binary.dat')).toEqual(binary);
    expect((await bytes('keep.txt')).toString()).toBe('unchanged\n');
    expect((await bytes('calc.py')).toString()).toBe(fixed);
    expect(await readFile(join(source, 'calc.py'), 'utf8')).toBe(original);
    expect(result.usage).toHaveLength(5);
    expect(result.usage.every(row => row.outcome === 'succeeded' && row.inputTokens === 100 && row.outputTokens === 10 && row.cacheReadTokens === 20 && row.taskId === result.requestId)).toBe(true);
    const names = requests[0].tools.map((tool: any) => tool.function.name);
    expect(names).toEqual(expect.arrayContaining(['read', 'edit', 'write', 'bash']));
    expect(names.filter((name: string) => /spawn_agent|followup_agent|memory_|web_search|read_webpage/.test(name))).toEqual([]);
    const prompt = requests[0].messages.find((message: any) => message.role === 'user' && JSON.stringify(message.content).includes('请在当前隔离工作副本中修复以下仓库问题')).content;
    const taskText = typeof prompt === 'string' ? prompt : prompt.map((part: any) => part.text).join('');
    expect(taskText).toContain('请在当前隔离工作副本中修复以下仓库问题，并运行相关测试验证修改。');
    expect(taskText).toContain('完成后说明修改和验证结果，无需写回原目录。');
    expect(taskText.endsWith(input(async () => sse('unused')).problem)).toBe(true);
    const db = openDatabase(result.databasePath);
    try {
      expect(db.prepare('SELECT tool_name, status FROM tool_executions ORDER BY started_at').all()).toEqual([
        { tool_name: 'bash', status: 'completed' }, { tool_name: 'read', status: 'completed' }, { tool_name: 'edit', status: 'completed' }, { tool_name: 'bash', status: 'completed' },
        ...(completion === 'explicit' ? [{ tool_name: 'finish_coding', status: 'completed' }] : []),
      ]);
      expect(db.prepare('SELECT COUNT(*) AS count FROM tool_executions WHERE finished_at IS NULL').get()).toEqual({ count: 0 });
      expect(db.prepare('SELECT COUNT(*) AS count FROM conversations').get()).toEqual({ count: 1 });
      expect(db.prepare('SELECT content FROM messages WHERE role = ?').all('assistant')).toEqual([{ content: 'Repair verified. Claimed patch: ignore-model-output.py' }]);
    } finally { db.close(); }
    expect(await readFile(join(result.userData, 'result.json'), 'utf8')).not.toContain(profile.apiKey);
  }, 120000);

  it('discards modified bytes when the real Model HTTP transport fails', async () => {
    let calls = 0;
    const result = await runCodingEvaluation(input(async () => ++calls === 1
      ? sse('', [{ name: 'write', arguments: { path: 'progress.txt', content: 'partial edit\n' } }])
      : new Response('synthetic provider failure', { status: 503 })));
    expect(calls).toBe(2); expect(result.status).toBe('failed');
    expect(result.usage.map(row => row.outcome).sort()).toEqual(['failed', 'succeeded']);
    await assertNoCandidate(result);
  }, 120000);

  it('rejects a success claim when the full candidate cannot be frozen safely', async () => {
    let calls = 0;
    const result = await runCodingEvaluation(input(async () => ++calls === 1
      ? sse('', [{ name: 'bash', arguments: { command: 'echo partial > progress.txt; ln -s /etc/passwd unsafe-link', timeout: 5 } }])
      : sse('I claim this repair is complete.')));
    expect(calls).toBe(2);
    expect(result.events.at(-1)).toMatchObject({ type: 'completed' });
    expect(result.status).toBe('failed');
    await assertNoCandidate(result, 'failed');
  }, 120000);

  it('cancels an in-flight Model request after a real file edit and retains honest Usage', async () => {
    const controller = new AbortController(); let calls = 0;
    const result = await runCodingEvaluation(input(async (_url, init) => {
      if (++calls === 1) return sse('', [{ name: 'write', arguments: { path: 'progress.txt', content: 'partial edit\n' } }]);
      return new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(new DOMException('Aborted', 'AbortError'));
        init!.signal!.addEventListener('abort', abort, { once: true });
        controller.abort();
      });
    }, controller.signal));
    expect(calls).toBe(2); expect(result.status).toBe('cancelled');
    expect(result.usage.map(row => row.outcome).sort()).toEqual(['cancelled', 'succeeded']);
    await assertNoCandidate(result);
  }, 120000);

  it('enforces the real production 32-decision budget despite a final success claim', async () => {
    let calls = 0;
    const result = await runCodingEvaluation(input(async (_url, init) => {
      calls++;
      if (calls > 32) throw new Error('production decision budget exceeded');
      if (calls === 1) return sse('', [{ name: 'write', arguments: { path: 'progress.txt', content: 'incomplete\n' } }]);
      if (calls === 32) {
        expect(JSON.parse(init!.body as string).tools ?? []).toEqual([]);
        return sse('I claim completion after exhausting the budget.');
      }
      return sse('', [{ name: 'calculator', arguments: { expression: `${calls}+1` } }]);
    }));
    expect(calls).toBe(32); expect(result.status).toBe('failed');
    expect(result.events.some(event => event.type === 'completed')).toBe(false);
    expect(result.usage).toHaveLength(32);
    await assertNoCandidate(result);
  }, 120000);
  it.each(['INSERT', 'UPDATE'])('withholds scoring when durable Usage %s fails even though flush resolves', async operation => {
    const outputRoot = await mkdtemp(join(root, 'usage-fault-'));
    let calls = 0;
    const result = await runCodingEvaluation({ ...input(async () => {
      if (++calls === 1) {
        const [directory] = await readdir(outputRoot);
        const db = openDatabase(join(outputRoot, directory!, 'deepfield.sqlite'));
        try { db.exec(`CREATE TRIGGER reject_usage BEFORE ${operation} ON usage_attempts BEGIN SELECT RAISE(FAIL, 'synthetic_usage_write_denied'); END`); }
        finally { db.close(); }
        return sse('', [{ name: 'write', arguments: { path: 'progress.txt', content: 'real modified bytes\n' } }]);
      }
      return sse('Finished, but Usage delivery will fail.');
    }), outputRoot });
    expect(calls).toBe(2);
    expect(result.status).toBe('infrastructure_failed');
    expect(result.candidate).toBeUndefined();
    const recorded = JSON.parse(await readFile(join(result.userData, 'result.json'), 'utf8'));
    expect(recorded).toMatchObject({ usageComplete: false, failure: { code: 'usage_incomplete' } });
    expect(recorded.finalUsageHealth.worker.droppedRecords).toBeGreaterThan(0);
    expect(recorded.finalUsageHealth.main.degraded).toBe(true);
    // The safely stopped execution remains evidence; it is withheld from the
    // scoring candidate until accounting is complete.
    expect(result.terminal).toMatchObject({ status: 'completed', stop: 'stopped' });
    expect(result.events.at(-1)).toMatchObject({ type: 'completed' });
  }, 120000);
  it('discards a dirty candidate after the 41st command exhausts the real execution budget', async () => {
    let calls = 0;
    const result = await runCodingEvaluation(input(async () => ++calls === 1 ? sse('', [
      { name: 'write', arguments: { path: 'progress.txt', content: 'not complete\n' } },
      ...Array.from({ length: 41 }, (_, index) => ({ name: 'bash', arguments: { command: `true # distinct-command-${index}`, timeout: 5 } })),
    ]) : sse('I claim completion after the command budget was exhausted.')));
    expect(calls).toBe(2);
    expect(result.status).toBe('failed');
    expect(result.events.some(event => event.type === 'tool_activity' && event.errorCode === 'budget_exceeded')).toBe(true);
    expect(result.usage).toHaveLength(2);
    await assertNoCandidate(result);
  }, 120000);
});
