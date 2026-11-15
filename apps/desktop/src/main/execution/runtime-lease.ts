type OwnedTask = { readonly terminal: { stop: 'stopped' | 'unknown' } | undefined; close(): Promise<unknown>; cancel(): Promise<unknown> };
/** Keep runtime repair and subsequent tasks out until the owner has stop evidence. */
export async function withRuntimeLease<R, T extends OwnedTask>(lease: { runtime: R; release(stop: 'stopped' | 'unknown'): void }, open: (runtime: R) => Promise<T>): Promise<T> {
  let task: T;
  try { task = await open(lease.runtime); }
  catch (error) {
    const receipt = error instanceof Error ? (error as Error & { receipt?: { stop?: string } }).receipt : undefined;
    lease.release(receipt?.stop === 'stopped' ? 'stopped' : 'unknown');
    throw error;
  }
  const finish = (method: 'close' | 'cancel') => async () => {
    try { return await task[method](); }
    finally { lease.release(task.terminal?.stop ?? 'unknown'); }
  };
  return { ...task, get terminal() { return task.terminal; }, close: finish('close'), cancel: finish('cancel') } as T;
}
