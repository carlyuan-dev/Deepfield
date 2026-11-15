/** Opt-in real VM checks. No network, LLM, app UI or user workspace writes. */
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from 'vitest';
import { runExecutionPrototype } from '../../apps/desktop/src/main/execution/run-prototype.js';
const runtime = process.env.DEEPFIELD_EXECUTION_PROBE_ROOT;
const options = () => ({ executable: join(runtime!, 'native-build/debug/DeepfieldExecutionProbe'), runtimeRoot: process.env.DEEPFIELD_EXECUTION_RUNTIME_ROOT ?? join(runtime!, 'runtime'),
  kernel: join(runtime!, 'vmlinux'), supervisor: resolve('apps/desktop/native/execution/guest-supervisor.py') });
async function cleanup(root: string) {
  // The runtime deliberately publishes read-only directories; tests own these.
  async function unlock(path: string) {
    await chmod(path, 0o700);
    for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await unlock(join(path, entry.name));
  }
  await unlock(root); await rm(root, { recursive: true, force: true });
}

test.runIf(Boolean(runtime))('real VM transforms CSV with Python, verifies with Node and freezes the exact output', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'execution-real-'));
  const csv = 'category,amount\nA,10\nB,20\nA,5\n';
  const python = 'import csv,json\nfrom pathlib import Path\ntotals={}\nfor r in csv.DictReader(open("input.csv")):\n totals[r["category"]]=totals.get(r["category"],0)+int(r["amount"])\nPath("result.json").write_text(json.dumps(totals,sort_keys=True))\n';
  try {
    const original = join(storage, 'original.csv'); await writeFile(original, csv);
    const result = await runExecutionPrototype({ ...options(), storage, request: {
      files: [{ path: 'input.csv', contentBase64: Buffer.from(csv).toString('base64') }, { path: 'sum.py', contentBase64: Buffer.from(python).toString('base64') }],
      commands: [{ command: 'python3 sum.py' }, { command: `node -e 'const v=require("./result.json");if(v.A!==15||v.B!==20)process.exit(1)'` }],
    } });
    expect(result.status, result.error).toBe('completed'); expect(result.stop).toBe('stopped');
    expect(result.artifact?.commands.map(x => x.exitCode)).toEqual([0, 0]);
    const file = result.artifact!.files.find(x => x.path === 'result.json')!;
    expect(JSON.parse(await readFile(join(result.artifact!.storagePath, file.object), 'utf8'))).toEqual({ A: 15, B: 20 });
    expect(await readFile(original, 'utf8')).toBe(csv);
  } finally { await cleanup(storage); }
}, 120_000);

test.runIf(Boolean(runtime))('real VM cancellation stops an active task and never publishes a candidate', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'execution-cancel-'));
  const controller = new AbortController();
  try {
    const result = await runExecutionPrototype({ ...options(), storage, signal: controller.signal,
      onReady: () => setTimeout(() => controller.abort(), 500),
      request: { files: [], commands: [{ command: 'setsid sh -c "while :; do echo tick; sleep .1; done" & sleep 25', timeoutSeconds: 30 }] },
    });
    expect(result).toMatchObject({ status: 'cancelled', stop: 'stopped', artifact: undefined });
    expect((await readdir(result.storagePath)).some(x => x.startsWith('candidate-'))).toBe(false);
  } finally { await cleanup(storage); }
}, 120_000);

test.runIf(Boolean(runtime))('real resource limits constrain workloads while the supervisor remains usable', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'execution-limits-'));
  const fork = 'import os,time,errno\ntry:\n for i in range(100):\n  if os.fork()==0:\n   time.sleep(20);os._exit(0)\nexcept OSError as e:\n assert e.errno==errno.EAGAIN\n print("PIDS_LIMIT_OK")\nelse:\n raise AssertionError("pids limit not enforced")\n';
  try {
    const result = await runExecutionPrototype({ ...options(), storage, request: {
      files: [{ path: 'fork.py', contentBase64: Buffer.from(fork).toString('base64') }],
      commands: [{ command: 'python3 fork.py' }, { command: 'python3 -c "x=bytearray(300*1024*1024)"' },
        { command: 'node -e "console.log(\'CONTROL_SURVIVED\')"' }, { command: 'head -c 1048576 /dev/zero' }],
    } });
    expect(result.status, result.error).toBe('completed');
    const commands = result.artifact!.commands;
    expect(commands[0]).toMatchObject({ exitCode: 0 });
    expect(commands[0]!.output).toContain('PIDS_LIMIT_OK');
    expect(commands[1]!.exitCode).not.toBe(0);
    expect(commands[2]).toMatchObject({ exitCode: 0, output: 'CONTROL_SURVIVED\n' });
    expect(commands[3]).toMatchObject({ exitCode: 0, truncated: true });
    expect(commands[3]!.output.length).toBe(65536);
  } finally { await cleanup(storage); }
}, 120_000);
