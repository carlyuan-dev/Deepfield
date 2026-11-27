import { expect, test, type ElectronApplication } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createElectronUserData, cleanupElectronUserData, launchElectronE2E } from './electron-launch.js';
import { startInteractiveSession } from '../../apps/desktop/src/main/execution/interactive-session.js';
const profileRoot = process.env.DEEPFIELD_CODING_LIVE_PROFILE_ROOT;

test('natural code repair verifies changes, applies once after confirmation and retains the result after restart', async () => {
  test.skip(!profileRoot, 'Explicit opt-in with an authorized local profile is required.');
  test.setTimeout(300_000);
  const data = createElectronUserData(), fixture = await mkdtemp(join(tmpdir(),'coding-live-project-'));
  let app: ElectronApplication | undefined, db: DatabaseSync | undefined;
  let completed = false;
  let requests = 0, timer: ReturnType<typeof setInterval> | undefined;
  const original = 'def total(values):\n    return sum(values) + 1\n';
  try {
    await writeFile(join(fixture,'calc.py'),original);
    await writeFile(join(fixture,'test_calc.py'),'from calc import total\nassert total([2, 3, 5]) == 10\nassert total([]) == 0\nprint("two checks passed")\n');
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
    await expect(page.getByText('2 个文件',{exact:true})).toBeVisible();
    await page.getByLabel('消息输入').fill('这个小项目的求和计算有问题，现有测试没通过。请找到原因并修复，运行现有测试确认正常。只在隔离副本里修改和验证，暂时不要写回原目录，也不用联网。');
    await page.getByRole('button',{name:'发送',exact:true}).click();
    const confirm=page.getByRole('button',{name:'确认执行',exact:true});
    await expect(confirm).toBeVisible({timeout:120_000});
    await confirm.click();
    await expect(page.getByRole('button',{name:/查看变更 ·/})).toBeVisible({timeout:150_000});
    await page.getByRole('button',{name:/查看变更 ·/}).click();
    await expect(page.getByRole('dialog',{name:'代码变更'})).toContainText('calc.py');
    const conversationId=await page.evaluate(async()=>(await window.deepfield.conversations.openInitial()).active.id);
    const result=await page.evaluate(id=>window.deepfield.coding!.result(id),conversationId);
    expect(result).not.toBeNull();
    for (const change of result!.changes) if (change.kind !== 'deleted' && change.paged) {
      let offset = 0, body = '';
      for (;;) {
        const part = await page.evaluate(({id,taskId,revision,path,offset}) =>
          window.deepfield.coding!.changePage(id,taskId,revision,path,'after',offset),
        {id:conversationId,taskId:result!.taskId,revision:result!.revision,path:change.path,offset});
        expect(part.offset).toBe(offset);
        body += part.text;
        if (part.nextOffset === undefined) break;
        expect(part.nextOffset).toBeGreaterThan(offset);
        offset = part.nextOffset;
      }
      expect(Buffer.byteLength(body)).toBe(change.afterBytes);
      change.after = body;
    }
    const file=result?.changes.find(change=>change.path==='calc.py');
    expect(file?.kind).toBe('modified');
    expect(await readFile(join(fixture,'calc.py'),'utf8')).toBe(original);
    const executions = db.prepare("SELECT COUNT(*) AS total FROM tool_executions WHERE tool_name='bash'").get() as {total:number};
    expect(Number(executions.total)).toBeGreaterThan(0);
    let verifiedOutput = false;
    const workspaceRoot = join(data,'coding-workspaces');
    for (const name of await readdir(workspaceRoot,{recursive:true})) {
      if (name.endsWith('.output.json')) {
        const output = JSON.parse(await readFile(join(workspaceRoot,name),'utf8'));
        // A later `diff` can return 1 after the test itself passed. Independently
        // verify the candidate below instead of assigning the shell's last code
        // to every command in a compound invocation.
        if (output.output.includes('two checks passed')) verifiedOutput = true;
      }
    }
    expect(verifiedOutput).toBe(true);
    const files: Record<string, string> = { 'calc.py': original };
    for (const change of result!.changes) {
      if (change.kind === 'deleted') delete files[change.path]; else files[change.path] = change.after;
    }
    files['__acceptance.py'] = 'from calc import total\nassert total([2, 3, 5]) == 10\nassert total([]) == 0\nassert total([-2, 0, 2]) == 0\nprint("independent checks passed")\n';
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
    const restarted=await launchElectronE2E({userDataDir:data,mode:'real'});app=restarted.app;
    const retained=await restarted.page.evaluate(id=>window.deepfield.coding!.result(id),conversationId);
    expect(retained).toMatchObject({taskId:result!.taskId,applyStatus:'applied'});
    expect(await restarted.page.evaluate(id=>window.deepfield.coding!.get(id),conversationId)).toBeNull();
    expect(await readFile(join(fixture,'calc.py'),'utf8')).toBe(file!.after);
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
    if(app)await unlock(data);
    if(completed) { cleanupElectronUserData(data);await rm(fixture,{recursive:true,force:true}); }

  }
});
