import { expect, it, vi } from 'vitest';
import { withRuntimeLease } from './runtime-lease.js';
it('retains a lease through execution and releases only with terminal stop evidence', async () => {
  const release = vi.fn();
  const task = { terminal: undefined as undefined | { stop: 'stopped' | 'unknown' }, async close() { this.terminal = { stop: 'stopped' }; }, async cancel() { this.terminal = { stop: 'unknown' }; } };
  const execution = await withRuntimeLease({ runtime: {}, release }, async () => task);
  expect(release).not.toHaveBeenCalled();
  await execution.close();
  expect(execution.terminal).toEqual({ stop: 'stopped' });
  expect(release).toHaveBeenCalledWith('stopped');
});
it('blocks reuse when opening or cleanup fails without stop evidence', async () => {
  const release = vi.fn();
  await expect(withRuntimeLease({ runtime: {}, release }, async () => { throw new Error('startup'); })).rejects.toThrow('startup');
  expect(release).toHaveBeenCalledWith('unknown');
  release.mockClear();
  const task = await withRuntimeLease({ runtime: {}, release }, async () => ({ terminal: undefined, async close() { throw new Error('shutdown'); }, async cancel() {} }));
  await expect(task.close()).rejects.toThrow('shutdown');
  expect(release).toHaveBeenCalledWith('unknown');
});

it('allows another task after startup failure with trusted stopped receipt', async () => {
  const release = vi.fn();
  await expect(withRuntimeLease({ runtime: {}, release }, async () => { throw Object.assign(new Error('cancelled'), { receipt: { stop: 'stopped' } }); })).rejects.toThrow('cancelled');
  expect(release).toHaveBeenCalledWith('stopped');
});
