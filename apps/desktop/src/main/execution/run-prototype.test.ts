import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, test } from 'vitest';
import { runExecutionPrototype } from './run-prototype.js';
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

test('host cancellation closes a stalled stream and waits for its backend stop evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'execution-owner-')); roots.push(root);
  const helper = join(root, 'helper');
  await writeFile(helper, `#!${process.execPath}\nconst fs=require('node:fs');\nconst r=JSON.parse(fs.readFileSync(process.argv.at(-1),'utf8'));\nprocess.on('SIGTERM',()=>{process.stderr.write(JSON.stringify({kind:'hostStop',runId:r.runId,generation:r.generation,state:'stopped'})+'\\n',()=>process.exit(130));});\nprocess.stdout.write(JSON.stringify({kind:'ready',runId:r.runId,generation:r.generation})+'\\n');\nsetInterval(()=>{},1000);\n`);
  await chmod(helper, 0o700);
  const controller = new AbortController();
  const result = await runExecutionPrototype({ executable: helper, runtimeRoot: root, kernel: 'unused', supervisor: 'unused', storage: root,
    request: { files: [], commands: [] }, signal: controller.signal, onReady: () => controller.abort(),
  });
  expect(result).toMatchObject({ status: 'cancelled', stop: 'stopped', artifact: undefined });
  expect(JSON.parse(await readFile(join(result.storagePath, 'receipt.json'), 'utf8'))).toMatchObject({ status: 'cancelled', stop: 'stopped' });
});
