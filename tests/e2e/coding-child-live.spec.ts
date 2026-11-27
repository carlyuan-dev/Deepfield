import { expect, test, type ElectronApplication } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createElectronUserData, cleanupElectronUserData, launchElectronE2E } from './electron-launch.js';
import { startInteractiveSession } from '../../apps/desktop/src/main/execution/interactive-session.js';
const profileRoot = process.env.DEEPFIELD_CODING_LIVE_PROFILE_ROOT;
const parallel = process.env.DEEPFIELD_CODING_PARALLEL === '1';

test('writable child repairs a project, parent reviews and integrates before applying once', async () => {
  test.skip(!profileRoot, 'Explicit opt-in with an authorized local profile is required.');
  test.setTimeout(300_000);
  const data = createElectronUserData(), fixture = await mkdtemp(join(tmpdir(),'coding-live-project-'));
  let app: ElectronApplication | undefined, db: DatabaseSync | undefined;
  let completed = false;
  let requests = 0, timer: ReturnType<typeof setInterval> | undefined;
  const original = 'def total(values):\n    return sum(values) + 1\n';
  const originalText = 'def normalize(value):\n    return value.strip()\n';
  try {
    await writeFile(join(fixture,'calc.py'),original);
    await writeFile(join(fixture,'test_calc.py'),'from calc import total\nassert total([2, 3, 5]) == 10\nassert total([]) == 0\nprint("two checks passed")\n');
    if (parallel) {
      await writeFile(join(fixture, 'text.py'), originalText);
      await writeFile(join(fixture, 'test_text.py'), 'from text import normalize\nassert normalize(" Alice  SMITH ") == "alice smith"\nassert normalize(" ") == ""\nprint("text checks passed")\n');
    }
    // Copy only encrypted configuration, never user conversation or Memory data.
    for(const file of ['settings.json','secrets.json']) await cp(join(profileRoot!,file),join(data,file));
    const started = await launchElectronE2E({ userDataDir:data,mode:'real' }); app=started.app;
    const page=started.page;
    const encoded = JSON.parse(await readFile(join(data,'secrets.json'),'utf8')) as Record<string,string>;
    const cryptoReady = await app.evaluate(({safeStorage},encoded) => {
      try { return Object.values(encoded).every(value => safeStorage.decryptString(Buffer.from(value,'base64')).length > 0); }
      catch { return false; }
    },encoded);
    expect(cryptoReady, 'The test application must be able to decrypt the authorized local profile before sending any request.').toBe(true);
    db = new DatabaseSync(join(data,'deepfield.sqlite'),{readOnly:true});
    timer=setInterval(()=>{
      requests=Number((db!.prepare("SELECT COUNT(*) AS total FROM usage_attempts WHERE service_kind='llm'").get() as {total:number}).total);
    },250);
    await app.evaluate(({dialog},directory)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[directory]});},fixture);
    await page.getByRole('button',{name:'选择工作目录',exact:true}).click();
    await expect(page.getByText(parallel ? '4 个文件' : '2 个文件',{exact:true})).toBeVisible();
    const confirm=page.getByRole('button',{name:'确认执行',exact:true});
    await page.getByLabel('消息输入').fill(parallel ? '这个小项目有两个独立问题：金额求和会多算，联系人姓名没有统一大小写和空白，现有两个测试文件分别描述了要求。请分给两个可以改代码的助手并行修复，你审查各自实际修改、合入后验证整个项目。不要改弱测试，也不要联网，暂时不要写回原目录。' : '这个小项目的求和计算有问题，现有测试没通过。请派一个可以改代码的助手负责排查和修复，你负责审查它的实际修改，合入后再运行测试确认正常。只在隔离副本里修改和验证，暂时不要写回原目录，也不用联网。');
    await page.getByRole('button',{name:'发送',exact:true}).click();
    await expect(confirm).toBeVisible({timeout:120_000});
    await confirm.click();
    await expect(page.getByRole('button',{name:/查看变更 ·/})).toBeVisible({timeout:150_000});
    await page.getByRole('button',{name:/查看变更 ·/}).click();
    await expect(page.getByRole('dialog',{name:'代码变更'})).toContainText('calc.py');
    const conversationId=await page.evaluate(async()=>(await window.deepfield.conversations.openInitial()).active.id);
    const result=await page.evaluate(id=>window.deepfield.coding!.result(id),conversationId);
    const file=result?.changes.find(change=>change.path==='calc.py');
    expect(file?.kind).toBe('modified');
    if (parallel) {
      expect(result?.changes.find(change => change.path === 'text.py')?.kind).toBe('modified');
      expect(await readFile(join(fixture, 'text.py'), 'utf8')).toBe(originalText);
    }
    expect(await readFile(join(fixture,'calc.py'),'utf8')).toBe(original);
    const executions = db.prepare("SELECT COUNT(*) AS total FROM tool_executions WHERE tool_name='bash'").get() as {total:number};
    expect(Number(executions.total)).toBeGreaterThan(0);
    const childWrites = db.prepare("SELECT COUNT(*) AS total FROM tool_executions WHERE actor='child_agent' AND tool_name IN ('write','edit') AND status='completed'").get() as {total:number};
    expect(Number(childWrites.total)).toBeGreaterThan(0);
    expect(Number((db.prepare("SELECT COUNT(*) AS total FROM tool_executions WHERE tool_name='integrate_agent_changes' AND status='completed'").get() as {total:number}).total)).toBe(parallel ? 2 : 1);
    let verifiedOutput = false;
    for (const task of await readdir(join(data,'coding-executions'))) {
      const directory = join(data,'coding-executions',task);
      for (const name of await readdir(directory)) if (name.endsWith('.output.json')) {
        const output = JSON.parse(await readFile(join(directory,name),'utf8'));
        // A later `diff` can return 1 after the test itself passed. Independently
        // verify the candidate below instead of assigning the shell's last code
        // to every command in a compound invocation.
        if (typeof output.output === 'string' && output.output.includes('two checks passed')) verifiedOutput = true;
      }
    }
    expect(verifiedOutput).toBe(true);
    const files: Record<string, string> = { 'calc.py': original };
    for (const change of result!.changes) {
      if (change.kind === 'deleted') delete files[change.path]; else files[change.path] = change.after;
    }
    files['__acceptance.py'] = 'from calc import total\nassert total([2, 3, 5]) == 10\nassert total([]) == 0\nassert total([-2, 0, 2]) == 0\nprint("independent checks passed")\n';
    if (parallel) files['__acceptance.py'] += 'from text import normalize\nassert normalize(" Alice  SMITH ") == "alice smith"\nassert normalize(" ") == ""\nassert normalize("A\\tB") == "a b"\n';
    const environment = await page.evaluate(() => window.deepfield.coding!.environment());
    const resources = join(dirname(dirname(process.env.DEEPFIELD_E2E_EXECUTABLE!)), 'Resources', 'execution');
    await mkdir(join(data, 'independent-verification'), { mode: 0o700 });
    const verification = await startInteractiveSession({ storage: join(data, 'independent-verification'),
      executable: join(resources, 'DeepfieldExecutionProbe'), kernel: join(resources, 'vmlinux'), supervisor: join(resources, 'guest-supervisor.py'),
      runtimeRoot: join(data, 'execution-runtime', environment.version),
      request: { files: Object.entries(files).map(([path, text]) => ({ path, contentBase64: Buffer.from(text).toString('base64') })) },
    });
    try {
      const checked = await verification.exec('python3 __acceptance.py', 30);
      expect(checked, checked.output).toMatchObject({ exitCode: 0, timedOut: false });
      expect(checked.output).toContain('independent checks passed');
    } finally { expect(await verification.cancel()).toMatchObject({ stop: 'stopped' }); }
    await page.getByRole('button',{name:'应用变更',exact:true}).click();
    await expect(confirm).toBeVisible();
    await confirm.click();
    await expect.poll(()=>readFile(join(fixture,'calc.py'),'utf8')).toBe(file!.after);
    await expect.poll(()=>page.evaluate(id=>window.deepfield.coding!.result(id),conversationId)).toMatchObject({applyStatus:'applied'});
    await expect(page.getByRole('button',{name:'发送',exact:true})).toBeVisible();
    if(timer){clearInterval(timer);timer=undefined;}db.close();db=undefined;
    await app.close();app=undefined;
    const traceDb = new DatabaseSync(join(data, 'trace.sqlite'), { readOnly: true });
    try {
      const events = traceDb.prepare('SELECT payload FROM trace_events').all().map(row => JSON.parse(String(row.payload)));
      const integrations = events.filter(event => event.type === 'span.end' && event.toolName === 'integrate_agent_changes');
      expect(integrations.length).toBeGreaterThan(0);
      expect(integrations.every(event => event.status === 'succeeded')).toBe(true);
      expect(events.some(event => event.type === 'span.start' && event.kind === 'task' && event.runId && event.parentSpanId)).toBe(true);
      expect(new Set(events.filter(event => event.type === 'usage.link').map(event => event.usageAttemptId)).size).toBe(requests);
    } finally { traceDb.close(); }
    const restarted=await launchElectronE2E({userDataDir:data,mode:'real'});app=restarted.app;
    const retained=await restarted.page.evaluate(id=>window.deepfield.coding!.result(id),conversationId);
    expect(retained).toMatchObject({taskId:result!.taskId,applyStatus:'applied'});
    expect(await restarted.page.evaluate(id=>window.deepfield.coding!.get(id),conversationId)).toBeNull();
    expect(await readFile(join(fixture,'calc.py'),'utf8')).toBe(file!.after);
    if (parallel) expect(await readFile(join(fixture,'text.py'),'utf8')).toBe(result!.changes.find(change => change.path === 'text.py')!.after);
    completed = true;
    console.info(JSON.stringify({llmRequests:requests,changedFiles:result?.changes.map(change=>change.path),originalUnchangedUntilConfirmation:true,restartRetained:true}));
  } finally {
    if(timer)clearInterval(timer);
    if(db) {
      requests=Number((db.prepare("SELECT COUNT(*) AS total FROM usage_attempts WHERE service_kind='llm'").get() as {total:number}).total);
      console.info(JSON.stringify({observedLlmRequests:requests, tools:db.prepare('SELECT tool_name,status,error_code FROM tool_executions ORDER BY started_at').all()}));
    }
    db?.close();
    if(!completed) console.info(JSON.stringify({retainedTestData:data,retainedFixture:fixture}));
    if(app)await app.close();
    // Frozen result directories are read-only by design. Unlock only this harness-owned data.
    async function unlock(path:string){await chmod(path,0o700);for(const item of await readdir(path,{withFileTypes:true}))if(item.isDirectory())await unlock(join(path,item.name));}
    if(completed)await unlock(data);
    if(completed) { cleanupElectronUserData(data);await rm(fixture,{recursive:true,force:true}); }

  }
});
