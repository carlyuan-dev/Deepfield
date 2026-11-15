import { expect, test, type ElectronApplication } from '@playwright/test';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createElectronUserData, cleanupElectronUserData, launchElectronE2E } from './electron-launch.js';
const profileRoot = process.env.DEEPFIELD_CODING_LIVE_PROFILE_ROOT;

test('application interruption ends its executing helper and restart does not replay the task', async()=>{
  test.skip(!profileRoot,'Authorized profile required.'); test.setTimeout(300_000);
  const data=createElectronUserData(),project=await mkdtemp(join(tmpdir(),'coding-interruption-'));
  let app:ElectronApplication|undefined, completed=false;
  const original='import time\nfrom pathlib import Path\nfor i in range(25):\n    Path("heartbeat.txt").write_text(str(i))\n    time.sleep(1)\nprint("long check passed")\n';
  try {
    await writeFile(join(project,'check.py'),original);
    for(const name of ['settings.json','secrets.json'])await cp(join(profileRoot!,name),join(data,name));
    let running=await launchElectronE2E({userDataDir:data,mode:'real'});app=running.app;
    await app.evaluate(({dialog},path)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});},project);
    await running.page.getByRole('button',{name:'选择工作目录',exact:true}).click();
    const conversation=await running.page.evaluate(async()=>(await window.deepfield.conversations.openInitial()).active.id);
    await running.page.getByLabel('消息输入').fill('请在隔离副本里运行这个项目的 check.py，检查它能否完整执行。不用修改代码或写回原目录，也不用联网。');
    await running.page.getByRole('button',{name:'发送',exact:true}).click();
    const confirm=running.page.getByRole('button',{name:'确认执行',exact:true});
    await expect(confirm).toBeVisible({timeout:120_000});await confirm.click();
    let execution='';
    await expect.poll(async()=>{
      let entries:string[];try{entries=await readdir(join(data,'coding-executions'));}catch{return false;}
      for(const name of entries){
        try{const receipt=JSON.parse(await readFile(join(data,'coding-executions',name,'receipt.json'),'utf8'));
          if(receipt.operations?.some((op:any)=>op.operation==='exec'&&op.status==='intent')){execution=name;return true;}
        }catch{}
      }return false;
    },{timeout:120_000,intervals:[200]}).toBe(true);
    const rows=execFileSync('/bin/ps',['-axo','pid=,command='],{encoding:'utf8'}).split('\n');
    const helper=rows.find(row=>row.includes('DeepfieldExecutionProbe')&&row.includes(join(data,'execution-runtime')));
    expect(helper).toBeTruthy();const pid=Number(helper!.trim().split(/\s+/)[0]);
    const child=app.process();const exited=new Promise<void>(resolve=>child.once('exit',()=>resolve()));
    child.kill('SIGKILL');await exited;app=undefined;
    await expect.poll(()=>{try{process.kill(pid,0);return false;}catch(e){return (e as NodeJS.ErrnoException).code==='ESRCH';}},{timeout:30000}).toBe(true);
    expect(await readFile(join(project,'check.py'),'utf8')).toBe(original);
    await expect(readFile(join(project,'heartbeat.txt'))).rejects.toMatchObject({code:'ENOENT'});
    const before=await readFile(join(data,'coding-executions',execution,'receipt.json'),'utf8');
    running=await launchElectronE2E({userDataDir:data,mode:'real'});app=running.app;
    expect(await running.page.evaluate(id=>window.deepfield.coding!.result(id),conversation)).toBeNull();
    expect(await running.page.evaluate(id=>window.deepfield.coding!.get(id),conversation)).toBeNull();
    expect(await readFile(join(data,'coding-executions',execution,'receipt.json'),'utf8')).toBe(before);
    // A fresh environment operation must be usable after the old helper has exited.
    expect(await running.page.evaluate(()=>window.deepfield.coding!.repairEnvironment())).toMatchObject({state:'ready',activeTasks:0});
    const db=new DatabaseSync(join(data,'deepfield.sqlite'),{readOnly:true});
    console.info(JSON.stringify({llmRequests:db.prepare("SELECT COUNT(*) AS count FROM usage_attempts WHERE service_kind='llm'").get(),helperExited:true,restartDidNotReplay:true}));db.close();
    completed=true;
  }finally{
    if(app)await app.close();
    if(completed){cleanupElectronUserData(data);await rm(project,{recursive:true,force:true});}
    else console.info(JSON.stringify({retainedTestData:data,retainedFixture:project}));
  }
});
