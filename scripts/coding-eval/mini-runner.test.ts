import { chmod, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { createUsageRepository, migrate, openDatabase } from '@deepfield/persistence';
import type { LlmRuntimeSnapshot } from '@deepfield/contracts';
import { createMainUsageRuntime } from '../../apps/desktop/src/main/usage-runtime.js';
import { boundedCommand } from './bounded-command.js';
import { prepareCodingImage, type PreparedCodingImage } from './prepare-image.js';
import { createMiniModelTransport } from './mini-model.js';
import { MINI_COMMIT, runMiniEvaluation, type MiniEvaluationResult } from './mini-runner.js';

const miniRoot = process.env.CODING_MINI_ROOT ?? '';
const python = process.env.CODING_MINI_PYTHON ?? 'python3';
const host = process.env.CODING_DOCKER_HOST ?? process.env.DOCKER_HOST ?? 'unix:///var/run/docker.sock';
const profile: LlmRuntimeSnapshot = { id: 'mini-test', configRevisionId: 'mini-config-test', name: 'Synthetic Qwen', provider: 'qwen', protocol: 'openai_compatible', baseUrl: 'https://fixture.invalid/v1', modelId: 'qwen-fixture', contextWindow: 65536, apiKey: 'secret-mini-must-never-touch-disk' };
const docker = (args: string[], input?: string) => boundedCommand('docker', args, { env: { DOCKER_HOST: host }, ...(input ? { input } : {}), timeoutMs: 120000 });
function response(commands: string[], content = 'THOUGHT: inspect or repair the project') {
  return new Response(JSON.stringify({ id: profile.apiKey, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content,
    tool_calls: commands.map(command => ({ id: crypto.randomUUID(), type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } })) } }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 20 } } }), { headers: { 'content-type': 'application/json' } });
}
const repair = [
  `test "$(pwd)" = /testbed && python -c 'from pathlib import Path; p=Path("calc.py"); p.write_text(p.read_text().replace("return 1", "return 42")); Path("debug_repro.py").write_text("print(42)\\n")' && python -c 'from calc import answer; assert answer() == 42'`,
  'git diff -- calc.py > patch.txt', 'cat patch.txt', 'echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT && cat patch.txt',
];

it('enforces the real 40-HTTP-attempt admission before dispatch and records provider tokens/cache/errors', async () => {
  const db = new DatabaseSync(':memory:'); migrate(db);
  const repository = createUsageRepository(db), usage = createMainUsageRuntime(repository); let fetched = 0;
  const transport = createMiniModelTransport({ profile, requestId: 'http-budget-test', signal: new AbortController().signal, recorder: usage.recorder,
    fetcher: async (_url, init) => { fetched++; expect((init!.headers as any).authorization).toBe(`Bearer ${profile.apiKey}`); return fetched === 1 ? new Response(profile.apiKey, { status: 503 }) : response(['true']); } });
  try {
    await expect(transport.query([], [])).rejects.toMatchObject({ code: 'model_http_503', retryable: true });
    for (let index = 1; index < 40; index++) await transport.query([], []);
    await expect(transport.query([], [])).rejects.toMatchObject({ code: 'request_budget_exhausted' });
    expect(fetched).toBe(40); expect(transport.attempts).toBe(40);
    await usage.recorder.flush();
    const rows = repository.readRange({ serviceKind: 'llm', from: '1970-01-01T00:00:00.000Z', to: '9999-12-31T23:59:59.999Z', timeZone: 'UTC' });
    expect(rows).toHaveLength(40); expect(rows.filter(row => row.outcome === 'failed')).toHaveLength(1);
    expect(rows.filter(row => row.outcome === 'succeeded').every(row => row.inputTokens === 100 && row.outputTokens === 10 && row.cacheReadTokens === 20)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(profile.apiKey);
  } finally { await usage.shutdown(); db.close(); }
});

describe.skipIf(process.env.CODING_DOCKER_INTEGRATION !== '1')('fixed upstream mini loop + synthetic HTTP + trusted Docker', () => {
  let root: string, image: string, prepared: PreparedCodingImage;
  beforeAll(async () => {
    if (!miniRoot) throw new Error("Set CODING_MINI_ROOT to the pinned mini-swe-agent checkout before Docker integration tests.");
    root = await mkdtemp(join(tmpdir(), 'mini-compare-test-')); image = `deepfield-mini-fixture:${crypto.randomUUID()}`;
    const code = `from pathlib import Path; import shutil; shutil.rmtree('/testbed'); p=Path('/testbed'); p.mkdir(); (p/'calc.py').write_text('def answer():\\n    return 1\\n'); (p/'keep.txt').write_text('unchanged\\n'); (p/'fixtures').mkdir(); (p/'fixtures/.env').write_text('FIXTURE=public\\n')`;
    await docker(['build', '--platform=linux/amd64', '--network=none', '--pull=false', '-t', image, '-'], `FROM swebench/sweb.eval.x86_64.sympy_1776_sympy-20590:latest\nUSER root\nRUN ${JSON.stringify(['/usr/bin/python3', '-I', '-S', '-c', code])}\nRUN cd /testbed && git init && git add . && git -c user.name=fixture -c user.email=fixture@example.invalid commit -m baseline\n`);
    const commit = (await docker(['run', '--rm', '--network', 'none', '--entrypoint', '/usr/bin/git', image, '-C', '/testbed', 'rev-parse', 'HEAD'])).toString().trim();
    prepared = await prepareCodingImage({ officialImage: image, baseCommit: commit, dockerHost: host, storage: root, publicResourceGrants: [{ kind: 'reviewed-public-source', path: 'fixtures/.env', sha256: 'e092ba084a72779debe5da5a752ddfdd19f352e1a20b1576e7a20b30ec63cd89', source: { url: 'https://example.org/fixture', revision: '1'.repeat(40) } }] });
  }, 120000);
  afterAll(async () => {
    if (prepared) await docker(['image', 'rm', prepared.agentImageTag]);
    if (image) await docker(['image', 'rm', image]);
    async function writable(path: string) { await chmod(path, 0o700); for (const item of await readdir(path, { withFileTypes: true })) if (item.isDirectory()) await writable(join(path, item.name)); }
    if (root) { await writable(root); await rm(root, { recursive: true, force: true }); }
  });
  const run = (modelFetch: typeof fetch, signal?: AbortSignal, outputRoot = root) => runMiniEvaluation({ miniRoot, python, profile, problem: 'Repair answer() so it returns 42; verify the fix.', prepared, dockerHost: host, outputRoot, modelFetch, sharedResources:process.env.CODING_CGROUP_INTEGRATION === '1', ...(signal ? { signal } : {}) });
  async function noCandidate(result: MiniEvaluationResult) {
    expect(result.candidate).toBeUndefined(); expect(result.fullSnapshot).toBeUndefined();
    expect(result.terminal).toMatchObject({ status: 'cancelled', stop: 'stopped' }); expect(result.terminal!.artifact).toBeUndefined();
    await expect(readFile(join(result.userData, 'model.patch'))).rejects.toMatchObject({ code: 'ENOENT' });
  }
  it('preserves native templates, bash schema and Submitted selection while freezing helper files only as evidence', async () => {
    const bodies: any[] = [];
    const result = await run(async (_url, init) => { bodies.push(JSON.parse(init!.body as string)); return response([repair[bodies.length - 1]!], `THOUGHT: ${profile.apiKey}`); });
    expect(result.status).toBe('completed'); expect(result.exitReason).toBe('Submitted');
    if (process.env.CODING_CGROUP_INTEGRATION === '1') expect(result.resources).toMatchObject({version:1,final:{cleaned:true,children:[]},limits:{memoryBytes:3.5*1024**3,cpuQuotaMicros:400000,pids:256}});
    expect(result.provenance).toMatchObject({ commit: MINI_COMMIT, miniVersion: '2.4.6' });
    expect(result.provenance.templateHash).toHaveLength(64); expect(result.provenance.renderedPromptHash).toHaveLength(64);
    expect(bodies[0]).toMatchObject({ max_tokens: 8192, enable_thinking: true, reasoning_effort: 'low', parallel_tool_calls: true, stream: false });
    expect(bodies[0]).not.toHaveProperty('temperature');
    expect(bodies[0].tools[0].function.parameters.properties).toEqual({ command: { type: 'string', description: 'The bash command to execute' } });
    expect(bodies[0].messages[1].content).toContain('Repair answer() so it returns 42; verify the fix.');
    expect(bodies[0].messages[1].content).toContain('echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT && cat patch.txt');
    expect(result.requests).toBe(4); expect(result.decisions).toBe(4); expect(result.commands).toBe(4);
    expect(result.usageComplete).toBe(true); expect(result.usage).toHaveLength(4);
    expect(result.measurement).toMatchObject({ sentRequests: 4, uniqueUsageAttempts: 4, requestsReconciled: true });
    expect(result.measurement!.preparationMs).toBeGreaterThan(0);
    expect(result.measurement!.taskWallMs).toBeGreaterThan(0);
    expect(result.fullSnapshot!.changeSet.changes.map(item => item.path)).toEqual(['calc.py', 'debug_repro.py', 'patch.txt']);
    const patch = await readFile(result.candidate!.path, 'utf8');
    expect(await readFile(join(result.userData, 'submitted.patch'), 'utf8')).toBe(patch);
    expect(result.submissionValidation).toMatchObject({status:'accepted',changedPaths:['calc.py']});
    expect(patch).toContain('+    return 42'); expect(patch).not.toContain('debug_repro.py'); expect(patch).not.toContain('diff --git a/patch.txt');
    expect(await readFile(join(prepared.sourceDirectory, 'calc.py'), 'utf8')).toContain('return 1');
    async function scan(path: string) { for (const entry of await readdir(path, { withFileTypes: true })) { const full = join(path, entry.name); if (entry.isDirectory()) await scan(full); else expect((await readFile(full)).includes(Buffer.from(profile.apiKey)), full).toBe(false); } }
    await scan(result.userData);
    expect(JSON.parse(await readFile(join(result.userData, 'mini.trajectory.json'), 'utf8')).info.model_stats).toMatchObject({ pricing: 'unpriced', api_calls: 4 });
  }, 120000);
  it('rejects a synthesized original submission that changes a protected public resource while retaining original bytes and usage', async () => {
    const patch = 'diff --git a/fixtures/.env b/fixtures/.env\n--- a/fixtures/.env\n+++ b/fixtures/.env\n@@ -1 +1 @@\n-FIXTURE=public\n+TOKEN=private\n';
    const encoded = Buffer.from(patch).toString('base64');
    const result = await run(async () => response([`echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT && python -c 'import base64; print(base64.b64decode("${encoded}").decode(), end="")'`]));
    expect(result.status).toBe('failed'); expect(result.exitReason).toBe('mini_patch_rejected');
    expect(result.submissionValidation).toMatchObject({ status: 'rejected', error: 'mini_patch_protected' });
    expect(result.usageComplete).toBe(true); expect(result.usage).toHaveLength(1);
    expect(await readFile(join(result.userData, 'submitted.patch'), 'utf8')).toBe(patch);
    await noCandidate(result);
  }, 120000);
  it('uses upstream retry flow while separately charging the failed HTTP attempt', async () => {
    let calls = 0;
    const result = await run(async () => ++calls === 1 ? new Response(profile.apiKey, { status: 503 }) : response([repair[calls - 2]!]));
    expect(result.status).toBe('completed'); expect(calls).toBe(5); expect(result.decisions).toBe(4); expect(result.requests).toBe(5);
    expect(result.usage.filter(row => row.outcome === 'failed')).toHaveLength(1);
    expect(result.usage.filter(row => row.outcome === 'succeeded')).toHaveLength(4);
    expect(result.measurement).toMatchObject({ sentRequests: 5, uniqueUsageAttempts: 5, requestsReconciled: true });
  }, 120000);
  it('rejects a 32nd-decision submission before executing its command', async () => {
    let calls = 0;
    const result = await run(async () => response([++calls === 32 ? 'echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT && echo final-patch' : `true # decision-${calls}`]));
    expect(calls).toBe(32); expect(result.decisions).toBe(32); expect(result.commands).toBe(31);
    expect(result.status).toBe('failed'); expect(result.exitReason).toBe('decision_budget_exhausted'); await noCandidate(result);
  }, 120000);
  it('rejects a 41st command in a native multi-action response with no salvage', async () => {
    const result = await run(async () => response(Array.from({ length: 41 }, (_, index) => `true # command-${index}`)));
    expect(result.requests).toBe(1); expect(result.commands).toBe(40); expect(result.status).toBe('failed'); expect(result.exitReason).toBe('command_budget_exhausted'); await noCandidate(result);
  }, 120000);
  it('cancels an in-flight model request and records its real started attempt', async () => {
    const controller = new AbortController(); let calls = 0;
    const result = await run(async (_url, init) => {
      if (++calls === 1) return response(['echo partial > progress.txt']);
      return new Promise<Response>((_resolve, reject) => { init!.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }); controller.abort(); });
    }, controller.signal);
    expect(result.status).toBe('cancelled'); expect(result.requests).toBe(2); expect(result.usage.map(row => row.outcome).sort()).toEqual(['cancelled', 'succeeded']); await noCandidate(result);
    expect(result.measurement).toMatchObject({ sentRequests: 2, uniqueUsageAttempts: 2, requestsReconciled: true });
  }, 120000);
  it.each(['', '   '])('rejects truncated native submission output with marker suffix %j', async (suffix) => {
    const result = await run(async () => response([`python -c 'print("COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT${suffix}"); print("x" * 100000)'`]));
    expect(result.status).toBe('failed'); expect(result.exitReason).toBe('submission_truncated'); await noCandidate(result);
  }, 120000);
  it('classifies durable ledger loss as infrastructure failure and withholds a normal Submitted candidate', async () => {
    const output = await mkdtemp(join(root, 'usage-fault-')); let calls = 0;
    const result = await run(async () => {
      if (++calls === 1) {
        const [directory] = await readdir(output); const db = openDatabase(join(output, directory!, 'usage.sqlite'));
        try { db.exec("CREATE TRIGGER reject_usage BEFORE INSERT ON usage_attempts BEGIN SELECT RAISE(FAIL, 'usage_denied'); END"); } finally { db.close(); }
      }
      return response([repair[calls - 1]!]);
    }, undefined, output);
    expect(result.status).toBe('infrastructure_failed'); expect(result.exitReason).toBe('usage_incomplete'); expect(result.requests).toBe(4); expect(result.usageComplete).toBe(false); await noCandidate(result);
    // The first start is stored before the HTTP fixture installs the INSERT
    // failure; later deliveries are lost. A partial ledger cannot reconcile.
    expect(result.measurement).toMatchObject({ sentRequests: 4, uniqueUsageAttempts: 1, requestsReconciled: false });
  }, 120000);
});
