import { expect, test, type ElectronApplication } from '@playwright/test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createElectronUserData, cleanupElectronUserData, launchElectronE2E } from './electron-launch.js';

test('selects a read-only project, separates conversations, and keeps Chat available after Coding storage failure', async () => {
  const userDataDir = createElectronUserData();
  const fixture = await mkdtemp(join(tmpdir(), 'coding-e2e-project-'));
  let app: ElectronApplication | undefined;
  try {
    await mkdir(join(fixture, 'src'));
    await writeFile(join(fixture, 'src/main.ts'), 'export const total = 42;\n');
    await writeFile(join(fixture, '.env'), 'EXCLUDED_FIXTURE_KEY');
    let running = await launchElectronE2E({ userDataDir }); app = running.app;
    let page = running.page;
    await expect(page.getByLabel('消息输入')).toBeVisible();
    // Substitute only the OS picker response so the background test cannot steal focus.
    // Renderer, preload, IPC, snapshot import and conversation binding are production code.
    await app.evaluate(({ dialog }, directory) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] }); }, fixture);
    await page.getByRole('button', { name: '选择工作目录', exact: true }).click();
    await expect(page.getByText('1 个文件 · 已排除 1 项', { exact: true })).toBeVisible();
    const firstId = await page.evaluate(async () => (await window.deepfield.conversations.openInitial()).active.id);
    await page.getByLabel('消息输入').fill('/help');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('.message.assistant .assistant-content').last()).toContainText('读取项目文件');
    await page.getByRole('button', { name: /新对话/ }).click();
    await expect(page.getByRole('button', { name: '选择工作目录', exact: true })).toBeVisible();
    expect(await page.evaluate(id => window.deepfield.coding!.get(id), firstId)).not.toBeNull();
    await app.close(); app = undefined;
    await rm(join(userDataDir, 'coding-workspaces'), { recursive: true, force: true });
    await writeFile(join(userDataDir, 'coding-workspaces'), 'simulate unavailable Coding storage');
    running = await launchElectronE2E({ userDataDir }); app = running.app; page = running.page;
    await expect(page.getByLabel('消息输入')).toBeVisible();
    expect(await page.evaluate(id => window.deepfield.coding!.get(id), firstId)).toBeNull();
    await page.evaluate(async () => {
      const view = await window.deepfield.settings.saveLlmProfile({ name: 'Local test', provider: 'deepseek', protocol: 'openai_compatible', baseUrl: 'https://api.deepseek.com', modelId: 'deepseek-flash', contextWindow: 128000, apiKey: 'sk-e2e-unused-coding-fixture' });
      await window.deepfield.settings.activateLlmProfile(view.llm.profiles.find(profile => profile.name === 'Local test')!.id);
    });
    await page.getByLabel('消息输入').fill('回复收到即可。');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('.message.assistant .assistant-content').last()).toContainText('测试回复', { timeout: 30000 });
  } finally {
    if (app) await app.close();
    cleanupElectronUserData(userDataDir);
    await rm(fixture, { recursive: true, force: true });
  }
});
