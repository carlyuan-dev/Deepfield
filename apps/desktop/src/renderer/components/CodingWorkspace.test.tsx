// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { CodingApi } from '@deepfield/contracts';
import { CodingWorkspace } from './CodingWorkspace.js';
afterEach(cleanup);
it('offers repair for an unhealthy environment and shows readiness after repair', async () => {
  const api: CodingApi = {
    get: async () => ({ workspaceId: 'id', name: 'project', files: 1, omitted: 0 }),
    result: async () => null, clear: async () => null, choose: async () => null, prepareApply: async () => null,
    environment: async () => ({state:'failed',version:'v1',activeTasks:0,lastError:{code:'bad',message:'执行环境校验失败。'}}),
    repairEnvironment: vi.fn(async () => ({state:'ready' as const,version:'v1',activeTasks:0})),
  };
  render(<CodingWorkspace api={api} conversationId="a" disabled={false} onBusy={()=>{}} />);
  await screen.findByText('执行环境 · 需要修复');
  fireEvent.click(screen.getByText('修复环境'));
  await screen.findByText('执行环境 · 就绪');
  expect(api.repairEnvironment).toHaveBeenCalledOnce();
});
it('keeps repair unavailable while a task owns the environment', async () => {
  const api = {get:async()=>({workspaceId:'x',name:'project',files:1,omitted:0}),result:async()=>null,
    environment:async()=>({state:'ready',version:'v1',activeTasks:1}),repairEnvironment:vi.fn()} as unknown as CodingApi;
  render(<CodingWorkspace api={api} conversationId="a" disabled={false} onBusy={()=>{}} />);
  await waitFor(()=>expect((screen.getByText('修复环境') as HTMLButtonElement).disabled).toBe(true));
  fireEvent.click(screen.getByText('修复环境'));
  expect(api.repairEnvironment).not.toHaveBeenCalled();
});

it('labels generated cache paths separately in the persisted candidate review',async()=>{
  const api={get:async()=>null,result:async()=>({taskId:'task',revision:'revision',changes:[{path:'src/fix.py',kind:'modified',before:'before',after:'after'}],excluded:1,excludedDetails:[{path:'.pytest_cache/v/cache/nodeids',reason:'generated_cache'}]})} as unknown as CodingApi;
  render(<CodingWorkspace api={api} conversationId="a" disabled={false} onBusy={()=>{}} />);
  fireEvent.click(await screen.findByText('查看变更 · 1 个文件'));
  expect(screen.getByText('新增运行缓存 · .pytest_cache/v/cache/nodeids')).toBeTruthy();
  expect(screen.getByText('修改 · src/fix.py')).toBeTruthy();
});
