import { chmod, cp, lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rootCertificates } from 'node:tls';
import { createHash } from 'node:crypto';
import type { LlmRuntimeSnapshot } from '@deepfield/contracts';
import { boundedCommand } from './bounded-command.js';
import { checkPreparedPaths, prepareCodingImage, type PreparedCodingImage } from './prepare-image.js';
import { runCodingEvaluation, type CodingEvaluationResult } from './runner.js';
import { extractModelPatch } from './extract-patch.js';

const dockerHost = process.env.CODING_DOCKER_HOST ?? process.env.DOCKER_HOST ?? 'unix:///var/run/docker.sock';
const docker = (args: string[], input?: string) => boundedCommand('docker', args, { env: { DOCKER_HOST: dockerHost }, ...(input ? { input } : {}), timeoutMs: 120000 });
const profile: LlmRuntimeSnapshot = { id: 'prepare-fixture', configRevisionId: 'prepare-revision', name: 'Synthetic SSE', provider: 'openai', protocol: 'openai_compatible', baseUrl: 'https://fixture.invalid/v1', modelId: 'fixture-model', contextWindow: 128000, apiKey: 'not-a-provider-key' };
function response(command?: string) {
  const data = { id: 'synthetic', choices: [{ index: 0, delta: { role: 'assistant', content: command ? '' : 'Claimed patch: untrusted-model.patch', ...(command ? { tool_calls: [{ index: 0, id: 'synthetic-command', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command, timeout: 5 }) } }] } : {}) }, finish_reason: command ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } };
  return new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}
it('rejects unsafe portable paths, aliases, modes and complete-tree capacity before materialization', async () => {
  const file = { path: 'source.py', bytes: 1, sha256: '0'.repeat(64), mode: 0o100644 };
  for (const path of ['../outside', '/absolute', '.git/config', 'a:b', 'a\\b', 'trailing.', '.env']) await expect(checkPreparedPaths([{ ...file, path }], [])).rejects.toThrow();
  await expect(checkPreparedPaths([file, { ...file, path: 'SOURCE.py' }], [])).rejects.toThrow();
  await expect(checkPreparedPaths([{ ...file, mode: 0o120000 }], [])).rejects.toThrow();
  await expect(checkPreparedPaths([{ ...file, bytes: 1024 * 1024 + 1 }], [])).rejects.toThrow();
  await expect(checkPreparedPaths(Array.from({ length: 1001 }, (_, index) => ({ ...file, path: `f${index}` })), [])).rejects.toThrow();
  await expect(checkPreparedPaths(Array.from({ length: 9 }, (_, index) => ({ ...file, path: `f${index}`, bytes: 1024 * 1024 })), [])).rejects.toThrow();
  await expect(checkPreparedPaths([], Array.from({ length: 8193 }, (_, index) => `d${index}`))).rejects.toThrow();
});

it('validates actual public source bytes before materialization, retaining exact reviewed resources only', async () => {
  const env = Buffer.from('FIXTURE=public\n'), pem = Buffer.from(rootCertificates[0]!);
  const file = (path: string, data: Buffer) => ({ path, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), mode: 0o100644 });
  const envFile = file('fixtures/.env', env), certFile = file('cacert.pem', pem);
  const grant = { kind: 'reviewed-public-source' as const, path: envFile.path, sha256: envFile.sha256, source: { url: 'https://example.org/source', revision: '1'.repeat(40) } };
  const read = async (item: { path: string }) => item.path === envFile.path ? env : pem;
  await expect(checkPreparedPaths([envFile, certFile], ['fixtures'], { grants: [grant], read })).resolves.toBeUndefined();
  await expect(checkPreparedPaths([envFile], ['fixtures'], { read })).rejects.toThrow('source_protected');
  await expect(checkPreparedPaths([envFile], ['fixtures'], { grants: [grant], read: async () => Buffer.from('TOKEN=secret\n') })).rejects.toThrow('source_protected');
  const changed = Buffer.concat([pem, Buffer.from('\n-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----')]);
  await expect(checkPreparedPaths([file('cacert.pem', changed)], [], { read: async () => changed })).rejects.toThrow('source_protected');
  await expect(checkPreparedPaths([file('.ssh/cacert.pem', pem)], ['.ssh'], { read })).rejects.toThrow('source_path');
  await expect(checkPreparedPaths([file('other/.env', env)], ['other'], { grants: [grant], read: async () => env })).rejects.toThrow('source_protected');
});

describe.skipIf(process.env.CODING_DOCKER_INTEGRATION !== '1')('trusted image/source preparation and scored patch roundtrip (real Docker, synthetic SSE)', () => {
  let root: string, image: string, prepared: PreparedCodingImage, baseCommit: string, futureCommit: string;
  const ownedImages: string[] = [];
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'coding-prepare-patch-'));
    image = `deepfield-prepare-fixture:${crypto.randomUUID()}`; ownedImages.push(image);
    const program = `from pathlib import Path; import shutil; shutil.rmtree('/testbed'); p=Path('/testbed'); p.mkdir(); (p/'tests').mkdir(); (p/'calc.py').write_text('def answer():\\n    return 1\\n'); (p/'old.txt').write_text('delete me\\n'); (p/'keep.bin').write_bytes(bytes([0,1,255])); (p/'tests/test_existing.py').write_text('from calc import answer\\ndef test_old(): assert answer() == 1\\n'); (p/'run.sh').write_text('#!/bin/sh\\necho ready\\n'); (p/'run.sh').chmod(0o755); (p/'.gitattributes').write_text('* -diff\\n')`;
    const dockerfile = `FROM swebench/sweb.eval.x86_64.sympy_1776_sympy-20590:latest\nUSER root\nRUN ${JSON.stringify(['/usr/bin/python3', '-I', '-S', '-c', program])}\nRUN cd /testbed && git init -b baseline && git -c user.name=fixture -c user.email=fixture@example.invalid add . && git -c user.name=fixture -c user.email=fixture@example.invalid commit -m base && git tag task-base && git checkout -b future-answer && echo secret-future-answer > future-only.txt && git add future-only.txt && git -c user.name=fixture -c user.email=fixture@example.invalid commit -m future && git checkout baseline && git remote add origin https://credential:fake-secret@example.invalid/answer && git config credential.helper store && chmod -R 777 /testbed && git -c user.name=fixture -c user.email=fixture@example.invalid commit --allow-empty -am SWE-bench\nWORKDIR /testbed\n`;
    await docker(['build', '--platform=linux/amd64', '--network=none', '--pull=false', '-t', image, '-'], dockerfile);
    baseCommit = (await docker(['run', '--rm', '--network', 'none', '--entrypoint', '/usr/bin/git', image, '-C', '/testbed', 'rev-parse', 'task-base'])).toString().trim();
    futureCommit = (await docker(['run', '--rm', '--network', 'none', '--entrypoint', '/usr/bin/git', image, '-C', '/testbed', 'rev-parse', 'future-answer'])).toString().trim();
    prepared = await prepareCodingImage({ officialImage: image, baseCommit, storage: root, dockerHost }); ownedImages.push(prepared.agentImageTag);
  }, 120000);
  afterAll(async () => {
    for (const tag of ownedImages.reverse()) await docker(['image', 'rm', tag]);
    async function writable(path: string) { await chmod(path, 0o700); for (const item of await readdir(path, { withFileTypes: true })) if (item.isDirectory()) await writable(join(path, item.name)); }
    if (root) { await writable(root); await rm(root, { recursive: true, force: true }); }
  });
  async function evaluate(command: string, environment = prepared): Promise<CodingEvaluationResult> {
    let calls = 0;
    const result = await runCodingEvaluation({ profile, problem: 'Repair the project and preserve existing behavior.', sourceDirectory: environment.sourceDirectory, preparedImage: environment.agentImageId, dockerHost, outputRoot: root,
      modelFetch: async () => ++calls === 1 ? response(command) : response() });
    expect(calls).toBe(2); return result;
  }
  it('preserves complete source and original Git modes, and exposes one clean baseline with read-only dependencies', async () => {
    expect(prepared.files.map(file => file.path)).toEqual(['.gitattributes', 'calc.py', 'keep.bin', 'old.txt', 'run.sh', 'tests/test_existing.py']);
    expect(await readFile(join(prepared.sourceDirectory, 'keep.bin'))).toEqual(Buffer.from([0, 1, 255]));
    expect((await lstat(join(prepared.sourceDirectory, 'calc.py'))).mode & 0o111).toBe(0);
    expect((await lstat(join(prepared.sourceDirectory, 'run.sh'))).mode & 0o111).not.toBe(0);
    const command = `test "$(git rev-list --all --count)" = 1 && test -z "$(git remote)" && ! git cat-file -e ${futureCommit} && ! git config --local --get credential.helper && git ls-tree HEAD calc.py run.sh && test -f tests/test_existing.py && ! touch /opt/miniconda3/envs/testbed/forbidden && echo sanitized-baseline-ok`;
    const result = await evaluate(command);
    expect(result.status).toBe('completed');
    const output = result.candidate!.artifact.commands[0]!.output;
    expect(output).toContain('sanitized-baseline-ok'); expect(output).toContain('100644 blob'); expect(output).toContain('100755 blob');
    await expect(extractModelPatch(result, prepared)).rejects.toThrow('coding_eval_patch_empty');
  }, 120000);
  it('extracts added/modified/deleted text from the full frozen candidate and applies it exactly to another base', async () => {
    const command = `python -c 'from pathlib import Path; p=Path("calc.py"); p.write_text(p.read_text().replace("return 1", "return 42")); Path("notes data.txt").write_text("new notes\\n"); Path("old.txt").unlink()' && python -c 'from calc import answer; assert answer() == 42'`;
    const result = await evaluate(command);
    expect(result.status).toBe('completed');
    const patch = (await extractModelPatch(result, prepared))!;
    expect(patch.changedPaths).toEqual(['calc.py', 'notes data.txt', 'old.txt']);
    const text = await readFile(patch.path, 'utf8');
    expect(text).toContain('new file mode 100644'); expect(text).toContain('deleted file mode 100644'); expect(text).toContain('+    return 42');
    expect(text).not.toContain('GIT binary patch'); expect(text).not.toContain('untrusted-model.patch');
    const replay = join(root, 'independent-replay'); await cp(prepared.sourceDirectory, replay, { recursive: true, verbatimSymlinks: true });
    const env = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    await boundedCommand('git', ['-C', replay, 'init', '--template=/dev/null'], { env });
    await boundedCommand('git', ['-C', replay, 'apply', '--check', patch.path], { env });
    await boundedCommand('git', ['-C', replay, 'apply', patch.path], { env });
    expect(await readFile(join(replay, 'calc.py'), 'utf8')).toBe('def answer():\n    return 42\n');
    expect(await readFile(join(replay, 'notes data.txt'), 'utf8')).toBe('new notes\n');
    await expect(lstat(join(replay, 'old.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(replay, 'keep.bin'))).toEqual(Buffer.from([0, 1, 255]));
    expect((await lstat(join(replay, 'run.sh'))).mode & 0o111).not.toBe(0);
    expect(await readFile(join(prepared.sourceDirectory, 'calc.py'), 'utf8')).toBe('def answer():\n    return 1\n');
    for (const status of ['failed', 'cancelled', 'infrastructure_failed'] as const) expect(await extractModelPatch({ ...result, status, userData: '/must-not-inspect' }, prepared)).toBeUndefined();
    expect(await extractModelPatch({ ...result, usageComplete: false, userData: '/must-not-inspect' }, prepared)).toBeUndefined();
    const forged = structuredClone(result); forged.candidate!.artifact.files[0]!.path = '../outside';
    await expect(extractModelPatch(forged, prepared)).rejects.toThrow();
    const saved = await readFile(join(result.userData, 'result.json'));
    await writeFile(join(result.userData, 'result.json'), JSON.stringify({ ...JSON.parse(saved.toString()), usageComplete: false }));
    try { await expect(extractModelPatch(result, prepared)).rejects.toThrow('coding_eval_candidate_not_eligible'); }
    finally { await writeFile(join(result.userData, 'result.json'), saved); }
  }, 120000);
  it('rejects binary changes instead of silently dropping them from a scored patch', async () => {
    const result = await evaluate(`python -c 'from pathlib import Path; Path("keep.bin").write_bytes(bytes([0,2,255]))'`);
    expect(result.status).toBe('completed');
    await expect(extractModelPatch(result, prepared)).rejects.toThrow('coding_eval_candidate_unsupported');
  }, 120000);
  it('treats a directory replaced by a regular text file as add/delete changes, not an executable mode change', async () => {
    const result = await evaluate('rm tests/test_existing.py && rmdir tests && printf "replacement text\\n" > tests');
    expect(result.status).toBe('completed');
    const patch = (await extractModelPatch(result, prepared))!;
    expect(patch.changedPaths).toEqual(['tests', 'tests/test_existing.py']);
  }, 120000);
  it('rejects a patch whose ordinary scorer-style reapplication changes candidate line endings', async () => {
    const tag = `deepfield-prepare-eol:${crypto.randomUUID()}`; ownedImages.push(tag);
    const code = `from pathlib import Path; Path('/testbed/.gitattributes').write_text('* -diff\\n*.txt text eol=crlf\\n')`;
    await docker(['build', '--platform=linux/amd64', '--network=none', '--pull=false', '-t', tag, '-'], `FROM ${prepared.agentImageTag}\nRUN ${JSON.stringify(['/usr/bin/python3', '-I', '-S', '-c', code])}\nRUN cd /testbed && git -c user.name=fixture -c user.email=fixture@example.invalid commit -am attributes\n`);
    const commit = (await docker(['run', '--rm', '--network', 'none', '--entrypoint', '/usr/bin/git', tag, '-C', '/testbed', 'rev-parse', 'HEAD'])).toString().trim();
    const incompatible = await prepareCodingImage({ officialImage: tag, baseCommit: commit, storage: root, dockerHost }); ownedImages.push(incompatible.agentImageTag);
    const result = await evaluate('printf "candidate LF\\n" > added.txt', incompatible);
    expect(result.status).toBe('completed');
    await expect(extractModelPatch(result, incompatible)).rejects.toThrow('coding_eval_patch_roundtrip_mismatch');
  }, 120000);
  it.each(['chmod +x calc.py', 'echo executable > new-script; chmod +x new-script', 'ln -s /etc/passwd unsafe-link'])('withholds unsupported candidate before patch extraction: %s', async command => {
    const result = await evaluate(command);
    expect(result.status).toBe('failed'); expect(result.candidate).toBeUndefined();
    expect(result.terminal).toMatchObject({ status: 'failed', stop: 'stopped' });
    expect(await extractModelPatch(result, prepared)).toBeUndefined();
  }, 120000);
  it.each([
    ['symbolic-link', 'ln -s /etc/passwd /testbed/source-link', 'coding_eval_source_entry_unsupported'],
    ['hard-link', 'ln /testbed/calc.py /testbed/hard-link', 'coding_eval_source_entry_unsupported'],
    ['oversized-file', '/usr/bin/python3 -c "from pathlib import Path; Path(\'/testbed/large\').write_bytes(b\'x\' * (1024*1024+1))"', 'coding_eval_source_capacity'],
    ['scorer-assets', 'echo scorer-patch > /tmp/patch.diff', 'coding_eval_scoring_material_present'],
  ])('rejects unsafe image preparation without trimming source: %s', async (_name, command, reason) => {
    const tag = `deepfield-prepare-unsafe:${crypto.randomUUID()}`; ownedImages.push(tag);
    await docker(['build', '--platform=linux/amd64', '--network=none', '--pull=false', '-t', tag, '-'], `FROM ${image}\nRUN ${command}\n`);
    await expect(prepareCodingImage({ officialImage: tag, baseCommit, storage: root, dockerHost })).rejects.toThrow(reason);
  }, 120000);
  it('rejects the complete official Sympy image above production capacity without selecting a subtree', async () => {
    await expect(prepareCodingImage({ officialImage: 'swebench/sweb.eval.x86_64.sympy_1776_sympy-20590:latest', baseCommit: 'cffd4e0f86fefd4802349a9f9b19ed70934ea354', storage: root, dockerHost })).rejects.toThrow('coding_eval_source_capacity');
  }, 120000);
});
