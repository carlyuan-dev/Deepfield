// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { CodingApi } from '@deepfield/contracts';
import { CodingWorkspace } from './CodingWorkspace.js';
afterEach(cleanup);
it('offers repair for an unhealthy environment and shows readiness after repair', async () => {
  const api: CodingApi = {
    changePage: async () => { throw new Error('unexpected page read'); },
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

it('loads a selected change on demand and replaces its bounded page when continuing', async () => {
  const changePage = vi.fn(async (_conversation: string, _task: string, _revision: string, _path: string, _side: string, offset: number) =>
    offset === 0 ? { text: 'FIRST_PAGE', offset, bytes: 90000, nextOffset: 50000 } : { text: 'LAST_PAGE', offset, bytes: 90000 });
  const api = { get: async () => null, changePage, result: async () => ({ taskId: 'task', revision: 'revision', excluded: 0,
    changes: [{ path: 'large.txt', kind: 'added', before: '', after: '', paged: true }] }) } as unknown as CodingApi;
  render(<CodingWorkspace api={api} conversationId="a" disabled={false} onBusy={() => {}} />);
  fireEvent.click(await screen.findByText('查看变更 · 1 个文件'));
  expect(changePage).not.toHaveBeenCalled();
  const detail = screen.getByText('新增 · large.txt').closest('details')!;
  detail.open = true; fireEvent(detail, new Event('toggle'));
  await screen.findByText('FIRST_PAGE');
  fireEvent.click(screen.getByText('下一页'));
  await screen.findByText('LAST_PAGE');
  expect(screen.queryByText('FIRST_PAGE')).toBeNull();
  expect(changePage).toHaveBeenLastCalledWith('a', 'task', 'revision', 'large.txt', 'after', 50000);
});

it('shows new symbolic links as unsupported delivery instead of claiming they are caches', async () => {
  const api = { get: async () => null, result: async () => ({ taskId: 'task', revision: 'revision', changes: [{ path: 'fix.py', kind: 'modified', before: 'before', after: 'after' }], excluded: 1,
    excludedDetails: [{ path: 'output-link', reason: 'unsupported_symlink' }] }) } as unknown as CodingApi;
  render(<CodingWorkspace api={api} conversationId="a" disabled={false} onBusy={() => {}} />);
  fireEvent.click(await screen.findByText('查看变更 · 1 个文件'));
  expect(screen.getByText('新增符号链接，不支持交付 · output-link')).toBeTruthy();
});

it('shows a link-only candidate as having no source to apply', async () => {
  const api = { get: async () => null, result: async () => ({ taskId: 'task', revision: 'revision', changes: [], excluded: 1,
    excludedDetails: [{ path: 'output-link', reason: 'unsupported_symlink' }] }) } as unknown as CodingApi;
  render(<CodingWorkspace api={api} conversationId="a" disabled={false} onBusy={() => {}} />);
  fireEvent.click(await screen.findByText('查看变更 · 0 个文件'));
  expect(screen.getByText('仅有未交付项，没有可写回的源码变更。')).toBeTruthy();
  expect(screen.getByText('新增符号链接，不支持交付 · output-link')).toBeTruthy();
  expect(screen.queryByText('应用变更')).toBeNull();
});
