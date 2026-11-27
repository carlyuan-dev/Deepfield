import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { CodingChildExecutionGroup } from './child-execution-group.js';
import { workspaceDigest, type WorkspaceCheckpoint } from '../execution/workspace-checkpoint.js';
import type { openCodingExecution } from './execution-task.js';

function tree(text: string): WorkspaceCheckpoint {
  const entries = [{ path: 'answer.txt', kind: 'file' as const, mode: 0o644, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex'), contentBase64: Buffer.from(text).toString('base64') }];
  return { revision: 0, digest: workspaceDigest(entries), entries };
}
function fixture(beforeClose?: () => Promise<void>, beforeOpen?: (index: number) => Promise<void>, originalPaths: ReadonlySet<string> = new Set()) {
  let current = tree('parent'), merges = 0, revoked = false;
  const children: { current: WorkspaceCheckpoint; terminal: { status: string; stop: string } | undefined; cancelCount: number }[] = [];
  const parent = {
    waitBaseline: async () => {},
    execBaseline: async (_id: string, _command: string, _timeout: number, branch: { tree: WorkspaceCheckpoint }) => ({ output: Buffer.from(branch.tree.entries[0]!.contentBase64!, 'base64').toString(), workspace: 'baseline' }),
    checkpoint: async () => structuredClone(current),
    integrate: async (_id: string, _expected: WorkspaceCheckpoint, desired: WorkspaceCheckpoint) => {
      merges++; current = structuredClone(desired); return { outcome: 'committed', revision: ++current.revision, digest: current.digest };
    },
    openChild: async (start: WorkspaceCheckpoint) => {
      const state = { current: structuredClone(start), cancelCount: 0, terminal: undefined as { status: string; stop: string } | undefined }; children.push(state);
      await beforeOpen?.(children.length);
      return { taskId: `child-${children.length}`, generation: `generation-${children.length}`, checkpoint: async () => structuredClone(state.current),
        read: async () => ({ text: Buffer.from(state.current.entries[0]!.contentBase64!, 'base64').toString(), version: state.current.digest }),
        write: async (_id: string, _path: string, text: string) => { state.current = tree(text); return { version: state.current.digest }; },
        close: async () => { state.terminal = { status: 'completed', stop: 'stopped' }; await beforeClose?.(); },
        cancel: async () => { state.cancelCount++; state.terminal = { status: 'cancelled', stop: 'stopped' }; },
        get terminal() { return state.terminal; },
      };
    },
  } as unknown as Awaited<ReturnType<typeof openCodingExecution>>;
  const group = new CodingChildExecutionGroup(parent, () => { if (revoked) throw new Error('workspace_scope_revoked'); }, originalPaths);
  const command = (operation: 'start' | 'finish' | 'cancel' | 'result' | 'integrate', runId: string, extra = {}) => group.command({ taskId: 'task', runId, operation, toolCallId: operation + runId, ...extra });
  return { group, command, children, current: () => current, merges: () => merges, changeParent: (text: string) => { current = tree(text); }, revoke: () => { revoked = true; } };
}

test('child grant is scoped, parent is unchanged until reviewed integration, duplicate merge is not repeated', async () => {
  const f = fixture(); await f.command('start', 'one');
  await expect(f.group.call('forged', { operation: 'write', path: 'answer.txt', text: 'bad', expectedVersion: null }, 'write')).rejects.toThrow('coding_permission_denied');
  await f.group.call('one', { operation: 'write', path: 'answer.txt', text: 'child', expectedVersion: null }, 'write');
  expect(f.current().digest).toBe(tree('parent').digest);
  await expect(f.command('integrate', 'one')).rejects.toThrow('coding_child_busy');
  await f.command('finish', 'one', { successful: true });
  expect(await f.command('result', 'one')).toMatchObject({ status: 'completed', files: [{ path: 'answer.txt', change: 'modified' }], diff: expect.stringContaining('child') });
  expect(await f.command('integrate', 'one')).toMatchObject({ outcome: 'committed' });
  await f.command('integrate', 'one'); expect(f.merges()).toBe(1);
  expect(f.current().digest).toBe(tree('child').digest);
  await f.group.close();
});

test('followup retains unintegrated changes and original merge base, then starts from parent after integration', async () => {
  const f = fixture(); await f.command('start', 'one'); f.children[0]!.current = tree('first');
  await f.command('finish', 'one', { successful: true });
  expect(await f.command('start', 'two', { previousRunId: 'one', previousSuccessful: true })).toMatchObject({ previousChangesRetained: true });
  expect(f.children[1]!.current.digest).toBe(tree('first').digest);
  expect(await f.group.call('two', { operation: 'exec', workspace: 'baseline', command: 'check', timeoutSeconds: 1 }, 'baseline-two')).toEqual({ workspace: 'baseline', output: 'parent' });
  f.children[1]!.current = tree('second'); await f.command('finish', 'two', { successful: true });
  await f.command('result', 'two'); await f.command('integrate', 'two'); expect(f.current().digest).toBe(tree('second').digest);
  f.changeParent('new parent');
  expect(await f.command('start', 'three', { previousRunId: 'two', previousSuccessful: true })).toMatchObject({ previousChangesRetained: false });
  expect(f.children[2]!.current.digest).toBe(tree('new parent').digest);
  expect(await f.group.call('three', { operation: 'exec', workspace: 'baseline', command: 'check', timeoutSeconds: 1 }, 'baseline-three')).toEqual({ workspace: 'baseline', output: 'new parent' });
  await f.group.close(); expect(f.children[2]!.cancelCount).toBe(1);
});

test('cancelled child content cannot be integrated or inherited; stale lineage is rejected', async () => {
  const f = fixture(); await f.command('start', 'one'); f.children[0]!.current = tree('partial'); await f.command('cancel', 'one');
  await expect(f.command('integrate', 'one')).rejects.toThrow('coding_child_result_unavailable');
  await expect(f.command('start', 'bad', { previousRunId: 'forged' })).rejects.toThrow('coding_child_lineage_mismatch');
  await f.command('start', 'two', { previousRunId: 'one', previousSuccessful: true }); expect(f.children[1]!.current.digest).toBe(tree('parent').digest);
  f.revoke(); await expect(f.group.call('two', { operation: 'read', path: 'answer.txt' }, 'read')).rejects.toThrow('workspace_scope_revoked');
  await f.group.close();
});

test('parent edits conflict with a child result and remain unchanged', async () => {
  const f = fixture(); await f.command('start', 'one'); f.children[0]!.current = tree('child'); await f.command('finish', 'one', { successful: true });
  f.changeParent('parent changed'); await f.command('result', 'one');
  await expect(f.command('integrate', 'one')).rejects.toThrow('execution_version_conflict');
  expect(f.current().digest).toBe(tree('parent changed').digest); expect(f.merges()).toBe(0);
  await f.group.close();
});

test('cancellation while terminal receipt is being saved discards the child result', async () => {
  let entered!: () => void, release!: () => void;
  const closing = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = fixture(async () => { entered(); await gate; });
  await f.command('start', 'one'); f.children[0]!.current = tree('cancelled edit');
  const finish = f.command('finish', 'one', { successful: true });
  const rejected = expect(finish).rejects.toThrow();
  await closing;
  const cancellation = f.command('cancel', 'one'); release();
  await rejected;
  expect(await cancellation).toMatchObject({ status: 'cancelled' });
  await expect(f.command('integrate', 'one')).rejects.toThrow('coding_child_result_unavailable');
  await f.command('start', 'two', { previousRunId: 'one', previousSuccessful: false });
  expect(f.children[1]!.current.digest).toBe(tree('parent').digest);
  await f.group.close();
});

test('a host result is not inherited when the coordinator did not complete the previous run', async () => {
  const f = fixture(); await f.command('start', 'one'); f.children[0]!.current = tree('unaccepted');
  await f.command('finish', 'one', { successful: true });
  expect(await f.command('start', 'two', { previousRunId: 'one', previousSuccessful: false })).toMatchObject({ previousChangesRetained: false });
  expect(f.children[1]!.current.digest).toBe(tree('parent').digest);
  await f.group.close();
});

test('cancel before admission blocks late startup and permits a fresh followup', async () => {
  const f = fixture();
  expect(await f.command('cancel', 'one')).toMatchObject({ status: 'cancelled' });
  await expect(f.command('start', 'one')).rejects.toThrow('execution_child_cancelled');
  expect(f.children).toHaveLength(0);
  await f.command('start', 'two', { previousRunId: 'one', previousSuccessful: true });
  expect(f.children).toHaveLength(1); await f.group.close();
});

test('actual changes after a long prefix are readable in pages and must be read before integration', async () => {
  const f = fixture(); f.changeParent('unchanged\n'.repeat(900) + 'old');
  await f.command('start', 'one'); f.children[0]!.current = tree('unchanged\n'.repeat(900) + 'new'.repeat(6000));
  await f.command('finish', 'one', { successful: true });
  await expect(f.command('integrate', 'one')).rejects.toThrow('coding_child_review_required');
  const first = await f.command('result', 'one', { limit: 1000 }) as { diff: string; nextOffset: number };
  expect(first.diff).toContain('+new');
  await expect(f.command('integrate', 'one')).rejects.toThrow('coding_child_review_required');
  await f.command('result', 'one', { offset: first.nextOffset, limit: 20000 });
  expect(await f.command('integrate', 'one')).toMatchObject({ outcome: 'committed' });
  await f.group.close();
});

test('two children are isolated, capacity is bounded, and cancelling one leaves its sibling usable', async () => {
  const f = fixture();
  await f.command('start', 'one');
  await f.command('start', 'two', { taskId: 'second' });
  await expect(f.command('start', 'three', { taskId: 'third' })).rejects.toThrow('coding_child_busy');
  await f.group.call('one', { operation: 'write', path: 'answer.txt', text: 'discard', expectedVersion: null }, 'one-write');
  await f.command('cancel', 'one');
  expect(await f.group.call('two', { operation: 'read', path: 'answer.txt' }, 'two-read')).toMatchObject({ text: 'parent' });
  await f.group.call('two', { operation: 'write', path: 'answer.txt', text: 'keep', expectedVersion: null }, 'two-write');
  await f.command('finish', 'two', { taskId: 'second', successful: true });
  await f.command('result', 'two', { taskId: 'second' });
  await f.command('integrate', 'two', { taskId: 'second' });
  expect(f.current().digest).toBe(tree('keep').digest);
  await f.group.close();
});

test('cancelling a running child does not wait for a sibling startup', async () => {
  let entered!: () => void, release!: () => void;
  const opening = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = fixture(undefined, async index => { if (index === 2) { entered(); await gate; } });
  await f.command('start', 'one');
  const sibling = f.command('start', 'two', { taskId: 'second' });
  await opening;
  try {
    expect(await f.command('cancel', 'one')).toMatchObject({ status: 'cancelled' });
    expect(f.children[0]!.cancelCount).toBe(1);
  } finally { release(); await sibling; await f.group.close(); }
});

test('two independent changes integrate despite conflicting newly generated runtime caches', async () => {
  const f = fixture();
  const cached = (text: string, cache: string): WorkspaceCheckpoint => {
    const entries = [...tree(text).entries, { path: '__pycache__', kind: 'directory' as const, mode: 0o755, bytes: 0 }, { ...tree(cache).entries[0]!, path: '__pycache__/answer.pyc' }];
    return { revision: 0, entries, digest: workspaceDigest(entries) };
  };
  await f.command('start', 'one'); await f.command('start', 'two', { taskId: 'second' });
  f.children[0]!.current = cached('child', 'first cache');
  const second = cached('parent', 'different cache');
  second.entries.push({ ...tree('new file').entries[0]!, path: 'other.txt' }); second.digest = workspaceDigest(second.entries);
  f.children[1]!.current = second;
  await f.command('finish', 'one', { successful: true });
  await f.command('finish', 'two', { taskId: 'second', successful: true });
  expect(await f.command('result', 'one')).toMatchObject({ files: [{ path: 'answer.txt', change: 'modified' }] });
  await f.command('integrate', 'one');
  expect(await f.command('result', 'two', { taskId: 'second' })).toMatchObject({ files: [{ path: 'other.txt', change: 'added' }] });
  expect(await f.command('integrate', 'two', { taskId: 'second' })).toMatchObject({ outcome: 'committed' });
  expect(f.current().entries.map(row => row.path).sort()).toEqual(['answer.txt', 'other.txt']);
  await f.group.close();
});

test('files already present in a cache directory retain review and conflict checks', async () => {
  const path = '__pycache__/important.txt';
  const f = fixture(undefined, undefined, new Set(['answer.txt', '__pycache__', path]));
  f.current().entries.push({ path: '__pycache__', kind: 'directory', mode: 0o755, bytes: 0 }, { ...tree('original').entries[0]!, path });
  f.current().digest = workspaceDigest(f.current().entries);
  await f.command('start', 'one');
  f.children[0]!.current.entries[2] = { ...tree('child').entries[0]!, path };
  f.children[0]!.current.digest = workspaceDigest(f.children[0]!.current.entries);
  await f.command('finish', 'one', { successful: true });
  expect(await f.command('result', 'one')).toMatchObject({ files: [{ path, change: 'modified' }] });
  f.current().entries[2] = { ...tree('parent').entries[0]!, path }; f.current().digest = workspaceDigest(f.current().entries);
  await expect(f.command('integrate', 'one')).rejects.toThrow('execution_version_conflict');
  await f.group.close();
});
