import { expect, it, vi } from 'vitest';
import { CODING_CHANNELS } from '@deepfield/contracts';
import { registerCodingIpc } from './ipc.js';
it('exposes host environment status and rejects caller-supplied repair paths', async () => {
  const handlers = new Map<string, (...args: any[]) => any>();
  const state = { state: 'failed' as const, version: 'python-node-v1', activeTasks: 0, lastError: { code: 'broken', message: '环境需要修复。' } };
  const runtime = { getStatus: () => state, repair: vi.fn(async () => undefined) };
  const dispose = registerCodingIpc({ handle: (key, handler) => { handlers.set(key, handler); }, removeHandler: key => { handlers.delete(key); } }, () => undefined, async () => undefined, undefined, () => runtime);
  expect(await handlers.get(CODING_CHANNELS.environment)!(null)).toMatchObject({ ok: true, value: state });
  expect(await handlers.get(CODING_CHANNELS.repairEnvironment)!(null, '/user/project')).toMatchObject({ ok: false });
  expect(runtime.repair).not.toHaveBeenCalled();
  expect(await handlers.get(CODING_CHANNELS.repairEnvironment)!(null)).toMatchObject({ ok: true, value: state });
  expect(runtime.repair).toHaveBeenCalledOnce();
  dispose(); expect(handlers.size).toBe(0);
});
