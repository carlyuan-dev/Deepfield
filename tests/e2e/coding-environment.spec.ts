import { expect, test, type ElectronApplication } from '@playwright/test';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createElectronUserData, cleanupElectronUserData, launchElectronE2E } from './electron-launch.js';

test('packaged environment prepares, repairs damaged storage and remains reusable after restart', async () => {
  test.setTimeout(180_000);
  const data = createElectronUserData(), project = await mkdtemp(join(tmpdir(), 'coding-environment-'));
  let app: ElectronApplication | undefined;
  try {
    await writeFile(join(project, 'main.py'), 'print(42)\n');
    let running = await launchElectronE2E({userDataDir:data}); app = running.app;
    await app.evaluate(({dialog},path) => { dialog.showOpenDialog = async()=>({canceled:false,filePaths:[path]}); }, project);
    await running.page.getByRole('button',{name:'选择工作目录',exact:true}).click();
    await running.page.getByText('执行环境 · 首次执行时准备',{exact:true}).click();
    await running.page.getByRole('button',{name:'准备环境',exact:true}).click();
    await expect(running.page.getByText('执行环境 · 就绪',{exact:true})).toBeVisible({timeout:120_000});
    const statePath = join(data,'execution-runtime','python-node-typescript-v2','state.json');
    const original = JSON.parse(await readFile(statePath,'utf8'));
    await writeFile(statePath,'{}');
    await running.page.getByRole('button',{name:'修复环境',exact:true}).click();
    await expect.poll(async()=>JSON.parse(await readFile(statePath,'utf8')),{timeout:120_000}).toEqual(original);
    await expect(running.page.getByText('执行环境 · 就绪',{exact:true})).toBeVisible();
    await app.close(); app=undefined;
    running=await launchElectronE2E({userDataDir:data});app=running.app;
    expect(JSON.parse(await readFile(statePath,'utf8'))).toEqual(original);
    expect(await running.page.evaluate(()=>window.deepfield.coding!.environment())).toMatchObject({activeTasks:0});
    await expect(running.page.getByLabel('消息输入')).toBeVisible();
  } finally {
    if(app) await app.close();
    cleanupElectronUserData(data); await rm(project,{recursive:true,force:true});
  }
});
