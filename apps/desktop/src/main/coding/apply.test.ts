import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import { afterEach, expect, it } from 'vitest';
import { prepareWorkspaceSnapshot } from './workspace-snapshot.js';
import { buildCodingChangeSet } from './change-set.js';
import { receiveArtifact } from '../execution/receive-artifact.js';
import { freezeGuestExport } from '../execution/guest-export.js';
import type { InteractiveTerminal } from '../execution/interactive-session.js';
import { applyFrozenCodingChanges, reconcileCodingApply, type ApplyFrozenCodingChangesOptions } from './apply.js';
import type { PublicResourceGrant } from './public-source-resource.js';

const helperPath = process.env.DEEPFIELD_CODING_APPLY_HELPER;
const productionHelperPath = process.env.DEEPFIELD_CODING_APPLY_PRODUCTION_HELPER;
const roots: string[] = [];
afterEach(async () => {
  async function unlock(path: string) {
    const info = await lstat(path); if (info.isSymbolicLink()) return;
    if (info.isDirectory()) { await chmod(path, 0o700); for (const entry of await readdir(path)) await unlock(join(path, entry)); }
  }
  for (const root of roots.splice(0)) { await unlock(root); await rm(root, { recursive: true, force: true }); }
});
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

it.runIf(Boolean(helperPath))('reviews a v2 candidate, preserves its mode and retains unresolved Apply pins until recovery', async () => {
  const value = await fixture({ 'a.txt': 'old text' }, { 'a.txt': 'verified candidate text' }, { 'a.txt': 0o750 }, [], true);
  const { readFrozenChangePage } = await import('./apply.js');
  expect(await readFrozenChangePage(value.snapshot, value.options.changeSet, 'a.txt', 'after', 0)).toMatchObject({ text: 'verified candidate text', bytes: 23 });
  value.options.testing = { pause: { phase: 'after_commit', index: 0 }, checkpoint: (event, control) => {
    if (event.phase === 'after_commit' && event.index === 0) control.crash();
  } };
  expect((await applyFrozenCodingChanges(value.options)).status).toBe('unknown');
  const references = join(value.snapshot.storagePath, 'workspace-content/references');
  const owners = async () => Promise.all((await readdir(references)).map(async name => JSON.parse(await readFile(join(references, name), 'utf8')).owner.kind));
  expect(await owners()).toContain('apply');
  expect((await value.reconcile())?.status).toBe('applied');
  expect(await owners()).toEqual(['candidate']);
  expect(await readFile(join(value.source, 'a.txt'), 'utf8')).toBe('verified candidate text');
  expect((await stat(join(value.source, 'a.txt'))).mode & 0o777).toBe(0o750);
});

it.runIf(Boolean(helperPath))('retains all 101 text changes for review and rejects writeback without applying a prefix', async () => {
  const before = Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`f${index}.txt`, 'old']));
  const after = Object.fromEntries(Object.keys(before).map(path => [path, 'new']));
  const value = await fixture(before, after);
  expect(value.options.changeSet.changes).toHaveLength(101);
  await expect(applyFrozenCodingChanges(value.options)).rejects.toThrow('apply_change_limit');
  for (const path of Object.keys(before)) expect(await readFile(join(value.source, path), 'utf8')).toBe('old');
});

async function fixture(before: Record<string, string> = { 'src/main.py': 'before fixture 17\n', 'delete.txt': 'delete fixture 29\n', 'keep.txt': 'unchanged fixture 43\n' },
  after: Record<string, string> = { 'src/main.py': 'after fixture 53\n', 'new/deep/script.py': 'print(61)\n', 'keep.txt': 'unchanged fixture 43\n' }, modes: Record<string, number> = {}, publicResourceGrants: PublicResourceGrant[] = [], v2 = false, candidateModes: Record<string, number> = {}, links: Record<string, string> = {}, generatedLinks: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'coding-apply-')); roots.push(root);
  const source = join(root, 'source'), privateRoot = join(root, 'private'), storage = join(root, 'apply');
  for (const path of [source, privateRoot, storage]) await mkdir(path, { mode: 0o700 });
  for (const [path, text] of Object.entries(before)) { await mkdir(join(source, path, '..'), { recursive: true }); await writeFile(join(source, path), text); }
  if (before['src/main.py']) await chmod(join(source, 'src/main.py'), 0o750);
  for (const [path, mode] of Object.entries(modes)) await chmod(join(source, path), mode);
  for (const [path, target] of Object.entries(links)) await symlink(target, join(source, path));
  const snapshot = await prepareWorkspaceSnapshot({ source, storage: privateRoot, forbiddenRoots: [], publicResourceGrants });
  const entries = Object.entries(after);
  const files = entries.map(([path, text]) => ({ path, type: 'file', bytes: Buffer.byteLength(text), sha256: sha(text) }));
  const received = await receiveArtifact({ storage: privateRoot, manifest: files, limits: { files: 1000, bytes: 8 * 1024 * 1024, fileBytes: 1024 * 1024, entries: 8192 },
    read: async function* (index) { yield Buffer.from(entries[index]![1]); },
  });
  const runId = randomUUID(), generation = randomUUID();
  let workspace: import('../execution/workspace-checkpoint.js').WorkspaceCheckpoint | undefined;
  let contentReference: import('../execution/workspace-content-store.js').WorkspaceReference | undefined;
  if (v2) {
    const { WorkspaceContentStore } = await import('../execution/workspace-content-store.js');
    const { workspaceDigest } = await import('../execution/workspace-checkpoint.js');
    const store = new WorkspaceContentStore(snapshot.storagePath); await store.initialize();
    const rows: import('../execution/workspace-checkpoint.js').WorkspaceEntry[] = [];
    for (const [path, text] of entries) {
      for (let parent = path.lastIndexOf('/'); parent > 0; parent = path.lastIndexOf('/', parent - 1)) {
        const name = path.slice(0, parent);
        if (!rows.some(row => row.path === name)) rows.push({ path: name, kind: 'directory', bytes: 0, mode: 0o755 });
      }
      const row = { path, kind: 'file' as const, bytes: Buffer.byteLength(text), sha256: sha(text), mode: candidateModes[path] ?? snapshot.files.find(file => file.path === path)?.mode ?? 0o644 };
      rows.push(row); await store.put(row, (async function* () { yield Buffer.from(text); })());
    }
    rows.push(...Object.entries(links).map(([path, target]) => ({ path, target, kind: 'symlink' as const, mode: 0o777, bytes: 0 })));
    workspace = { revision: 1, entries: rows, digest: workspaceDigest(rows) };
    contentReference = await store.pin(workspace, { kind: 'candidate', id: 'frozen', generation });
  }
  let delivery: import('../execution/workspace-delivery.js').WorkspaceDeliveryReceipt | undefined;
  if (workspace && Object.keys(generatedLinks).length) {
    const { snapshotWorkspaceSource } = await import('./workspace-source.js');
    const { workspaceDigest } = await import('../execution/workspace-checkpoint.js');
    const initial = snapshotWorkspaceSource(snapshot, new AbortController().signal).manifest;
    const runtime = [...workspace.entries.map(row => ({ path: row.path, kind: row.kind, bytes: row.bytes,
      ...(row.kind === 'symlink' ? { target: row.target } : {}), mode: row.mode })),
      ...Object.entries(generatedLinks).map(([path, target]) => ({ path, kind: 'symlink' as const, bytes: 0, target, mode: 0o777 }))]
      .sort((a,b) => Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)));
    delivery = { version: 1, runId, generation, operationId: 'final-close', revision: workspace.revision,
      baselineDigest: workspaceDigest(initial.entries), projectionDigest: workspace.digest, metadataDigest: sha(JSON.stringify(runtime)), entries: runtime };
  }
  const artifact = await freezeGuestExport({ ...received, runId, generation, commands: [], ...(delivery ? { delivery } : {}), ...(workspace && contentReference ? { workspace, contentReference } : {}) }, async () => ({ runId, generation, state: 'stopped' }));
  const terminal: InteractiveTerminal = { runId, generation, status: 'completed', stop: 'stopped', storagePath: privateRoot, artifact };
  await writeFile(join(snapshot.storagePath, 'execution-result.json'), JSON.stringify(terminal), { mode: 0o600 });
  const changeSet = await buildCodingChangeSet(snapshot, terminal);
  const options: ApplyFrozenCodingChangesOptions = { helperPath: helperPath ?? '/not-a-helper', storage, snapshot, changeSet, operationId: randomUUID() };
  const reconcile = () => reconcileCodingApply({ helperPath: options.helperPath, storage, snapshot, operationId: options.operationId,
    revision: changeSet.revision, taskId: changeSet.taskId, generation: changeSet.generation });
  return { root, source, storage, privateRoot, snapshot, terminal, options, reconcile };
}

it.runIf(Boolean(helperPath || productionHelperPath))('applies one approved change from a fully validated 1000-file candidate', async () => {
  const before = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [`src/file-${index}.txt`, `baseline ${index}\n`]));
  const value = await fixture(before, { ...before, 'src/file-0.txt': 'approved candidate 43\n' });
  value.options.helperPath = productionHelperPath ?? helperPath!;
  expect(value.options.changeSet.changes).toHaveLength(1);
  expect((await applyFrozenCodingChanges(value.options)).status).toBe('applied');
  for (const [path, text] of Object.entries(before)) {
    expect(await readFile(join(value.source, path), 'utf8')).toBe(path === 'src/file-0.txt' ? 'approved candidate 43\n' : text);
  }
}, 30_000);

it.runIf(Boolean(helperPath))('does not authorize caller-provided texts or changed candidate bytes', async () => {
  const value = await fixture({ 'a.txt': 'baseline 17' }, { 'a.txt': 'candidate 29' });
  await chmod(value.terminal.artifact!.storagePath, 0o700);
  await chmod(join(value.terminal.artifact!.storagePath, '0'), 0o600);
  await writeFile(join(value.terminal.artifact!.storagePath, '0'), 'candidate 43');
  await chmod(join(value.terminal.artifact!.storagePath, '0'), 0o400);
  await chmod(value.terminal.artifact!.storagePath, 0o500);
  await expect(applyFrozenCodingChanges(value.options)).rejects.toThrow(/apply_(candidate|object)/u);
  expect(await readFile(join(value.source, 'a.txt'), 'utf8')).toBe('baseline 17');
});

it('rejects untrusted operation identifiers before dispatching a helper', async () => {
  const value = await fixture({ 'a.txt': 'original 17' }, { 'a.txt': 'candidate 29' });
  value.options.operationId = '../escape';
  await expect(applyFrozenCodingChanges(value.options)).rejects.toThrow('apply_invalid_operation');
  expect(await readFile(join(value.source, 'a.txt'), 'utf8')).toBe('original 17');
});

it.runIf(Boolean(productionHelperPath))('production helper refuses test barriers before any source write', async () => {
  const value = await fixture({ 'a.txt': 'original 17' }, { 'a.txt': 'candidate 29' });
  value.options.helperPath = productionHelperPath!;
  value.options.testing = { pause: { phase: 'preflight' }, checkpoint: (_event, control) => control.resume() };
  await expect(applyFrozenCodingChanges(value.options)).rejects.toThrow('testing_unavailable');
  expect(await readFile(join(value.source, 'a.txt'), 'utf8')).toBe('original 17');
});

it.runIf(Boolean(helperPath))('rejects a tampered persisted baseline and never applies protected candidate files', async () => {
  const tampered = await fixture({ 'a.txt': 'baseline 17' }, { 'a.txt': 'candidate 29' });
  await writeFile(join(tampered.snapshot.copyPath, 'a.txt'), 'baseline 43');
  await expect(applyFrozenCodingChanges(tampered.options)).rejects.toThrow('candidate_changed');
  expect(await readFile(join(tampered.source, 'a.txt'), 'utf8')).toBe('baseline 17');
  const protectedValue = await fixture({ 'a.txt': 'old 17', '.env': 'user secret 29' }, { 'a.txt': 'new 43', '.env': 'candidate secret 53' });
  expect((await applyFrozenCodingChanges(protectedValue.options)).status).toBe('applied');
  expect(await readFile(join(protectedValue.source, '.env'), 'utf8')).toBe('user secret 29');
});

it.runIf(Boolean(helperPath || productionHelperPath))('keeps imported public resources read-only through apply and persisted recovery', async () => {
  const pem = rootCertificates[0]!, env = 'FIXTURE=public\n';
  const grant: PublicResourceGrant = { kind: 'reviewed-public-source', path: '.env', sha256: sha(env), source: { url: 'https://example.org/public', revision: '1'.repeat(40) } };
  const value = await fixture({ 'a.txt': 'baseline', 'cacert.pem': pem, '.env': env }, { 'a.txt': 'candidate', 'cacert.pem': pem + '\nchanged', '.env': 'TOKEN=secret', 'new.pem': pem }, {}, [grant]);
  value.options.helperPath = productionHelperPath ?? helperPath!;
  expect(value.snapshot.files.map(file => file.path)).toEqual(['.env', 'a.txt', 'cacert.pem']);
  expect(value.options.changeSet.changes.map(file => file.path)).toEqual(['a.txt']);
  expect(value.options.changeSet.excluded.map(file => file.path)).toEqual(['.env', 'cacert.pem', 'new.pem']);
  const applied = await applyFrozenCodingChanges(value.options);
  expect(applied.status).toBe('applied');
  expect(await readFile(join(value.source, 'a.txt'), 'utf8')).toBe('candidate');
  expect(await readFile(join(value.source, '.env'), 'utf8')).toBe(env);
  expect(await readFile(join(value.source, 'cacert.pem'), 'utf8')).toBe(pem);
  await expect(lstat(join(value.source, 'new.pem'))).rejects.toMatchObject({ code: 'ENOENT' });
  const recovered = await reconcileCodingApply({ helperPath: value.options.helperPath, storage: value.storage, snapshot: structuredClone(value.snapshot), operationId: value.options.operationId,
    revision: value.options.changeSet.revision, taskId: value.options.changeSet.taskId, generation: value.options.changeSet.generation });
  expect(recovered).toMatchObject({ status: 'applied', revision: applied.revision });
  const forged = structuredClone(value.snapshot); forged.publicResourceGrants![0]!.sha256 = sha('TOKEN=secret');
  await expect(reconcileCodingApply({ helperPath: value.options.helperPath, storage: value.storage, snapshot: forged, operationId: value.options.operationId,
    revision: value.options.changeSet.revision, taskId: value.options.changeSet.taskId, generation: value.options.changeSet.generation })).rejects.toThrow('apply_binding_changed');
});

it.runIf(Boolean(helperPath))('rejects a newly introduced hard link and preserves existing mode bits under a restrictive umask', async () => {
  const hardlinked = await fixture({ 'a.txt': 'original 17' }, { 'a.txt': 'candidate 29' });
  const outside = join(hardlinked.root, 'outside-hardlink.txt');
  await link(join(hardlinked.source, 'a.txt'), outside);
  expect((await applyFrozenCodingChanges(hardlinked.options)).status).toBe('conflict');
  expect(await readFile(outside, 'utf8')).toBe('original 17');
  const modes = await fixture({ 'a.txt': 'mode original 43' }, { 'a.txt': 'mode candidate 53' }, { 'a.txt': 0o664 });
  const oldMask = process.umask(0o077);
  try {
    expect((await applyFrozenCodingChanges(modes.options)).status).toBe('applied');
    expect((await stat(join(modes.source, 'a.txt'))).mode & 0o777).toBe(0o664);
  } finally { process.umask(oldMask); }
});

it.runIf(Boolean(helperPath))('keeps large write payloads out of the recovery journal while preserving exact bytes', async () => {
  const original = 'a'.repeat(1024 * 1024), candidate = 'b'.repeat(1024 * 1024);
  const value = await fixture({ 'large.txt': original }, { 'large.txt': candidate });
  const result = await applyFrozenCodingChanges(value.options);
  expect(result.status).toBe('applied');
  expect(await readFile(join(value.source, 'large.txt'), 'utf8')).toBe(candidate);
  const name = (await readdir(result.storagePath)).find(path => path.startsWith('op-') && path.endsWith('.json'))!;
  const journal = await readFile(join(result.storagePath, name), 'utf8');
  expect(Buffer.byteLength(journal)).toBeLessThan(16384);
  expect(journal).not.toContain('afterBase64');
});

it.runIf(Boolean(helperPath))('applies actual added/modified/deleted bytes, preserves modes and is idempotent after later user edits', async () => {
  const value = await fixture();
  // Presentation text is not the trusted write payload; frozen objects win.
  value.options.changeSet.changes.forEach(change => { change.after = 'caller-forged replacement'; });
  const result = await applyFrozenCodingChanges(value.options);
  expect(result, result.error).toMatchObject({ status: 'applied' });
  expect(await readFile(join(value.source, 'src/main.py'), 'utf8')).toBe('after fixture 53\n');
  expect((await stat(join(value.source, 'src/main.py'))).mode & 0o777).toBe(0o750);
  expect(await readFile(join(value.source, 'new/deep/script.py'), 'utf8')).toBe('print(61)\n');
  expect((await stat(join(value.source, 'new/deep/script.py'))).mode & 0o111).toBe(0);
  await expect(stat(join(value.source, 'delete.txt'))).rejects.toThrow();
  expect(await readFile(join(value.source, 'keep.txt'), 'utf8')).toBe('unchanged fixture 43\n');
  const deleted = result.files.find(file => file.path === 'delete.txt')!;
  expect(await readFile(join(result.storagePath, deleted.backup!), 'utf8')).toBe('delete fixture 29\n');
  await writeFile(join(value.source, 'src/main.py'), 'later user content 71\n');
  expect(await applyFrozenCodingChanges(value.options)).toEqual(result);
  expect(await value.reconcile()).toEqual(result);
  expect(await readFile(join(value.source, 'src/main.py'), 'utf8')).toBe('later user content 71\n');
});

it.runIf(Boolean(helperPath))('preflights all changed files and preserves concurrent user content without applying earlier files', async () => {
  const value = await fixture({ 'a.txt': 'old A 17', 'z.txt': 'old Z 29' }, { 'a.txt': 'new A 43', 'new.txt': 'added 53', 'z.txt': 'new Z 61' });
  await writeFile(join(value.source, 'z.txt'), 'user Z 71');
  const result = await applyFrozenCodingChanges(value.options);
  expect(result.status).toBe('conflict');
  expect(await readFile(join(value.source, 'a.txt'), 'utf8')).toBe('old A 17');
  expect(await readFile(join(value.source, 'z.txt'), 'utf8')).toBe('user Z 71');
  await expect(stat(join(value.source, 'new.txt'))).rejects.toThrow();
});

it.runIf(Boolean(helperPath))('does not overwrite a newly created same-name file or a replaced source root', async () => {
  const value = await fixture({ 'a.txt': 'old 17' }, { 'a.txt': 'new 29', 'new.txt': 'candidate 43' });
  await writeFile(join(value.source, 'new.txt'), 'user addition 53');
  expect((await applyFrozenCodingChanges(value.options)).status).toBe('conflict');
  expect(await readFile(join(value.source, 'new.txt'), 'utf8')).toBe('user addition 53');
  const replaced = await fixture({ 'a.txt': 'old 61' }, { 'a.txt': 'new 71' });
  await rename(replaced.source, replaced.source + '-original'); await mkdir(replaced.source);
  await writeFile(join(replaced.source, 'a.txt'), 'replacement directory 83');
  await expect(applyFrozenCodingChanges(replaced.options)).rejects.toThrow('source_identity_changed');
  expect(await readFile(join(replaced.source, 'a.txt'), 'utf8')).toBe('replacement directory 83');
});

it.runIf(Boolean(helperPath))('kernel path resolution rejects a parent symlink swapped immediately before the atomic replacement', async () => {
  const value = await fixture({ 'sub/a.txt': 'old 17' }, { 'sub/a.txt': 'candidate 29' });
  const outside = join(value.root, 'outside'); await mkdir(outside); await writeFile(join(outside, 'a.txt'), 'outside sentinel 43');
  value.options.testing = { pause: { phase: 'before_commit', index: 0 }, checkpoint: async (event, control) => {
    if (event.phase !== 'before_commit' || event.index !== 0) return;
    await rename(join(value.source, 'sub'), join(value.source, 'original-sub'));
    await symlink(outside, join(value.source, 'sub'));
    control.resume();
  } };
  const result = await applyFrozenCodingChanges(value.options);
  expect(result.status).not.toBe('applied');
  expect(await readFile(join(outside, 'a.txt'), 'utf8')).toBe('outside sentinel 43');
  expect(await readFile(join(value.source, 'original-sub/a.txt'), 'utf8')).toBe('old 17');
});

it.runIf(Boolean(helperPath))('rejects an ordinary parent directory replacement after preflight instead of adding into the replacement', async () => {
  const value = await fixture({ 'sub/keep.txt': 'original parent 17' }, { 'sub/keep.txt': 'original parent 17', 'sub/new.txt': 'candidate 29' });
  value.options.testing = { pause: { phase: 'preflight' }, checkpoint: async (event, control) => {
    if (event.phase !== 'preflight') return;
    await rename(join(value.source, 'sub'), join(value.source, 'original-sub'));
    await mkdir(join(value.source, 'sub'));
    await writeFile(join(value.source, 'sub/user.txt'), 'user parent 43');
    control.resume();
  } };
  expect((await applyFrozenCodingChanges(value.options)).status).toBe('conflict');
  await expect(stat(join(value.source, 'sub/new.txt'))).rejects.toThrow();
  expect(await readFile(join(value.source, 'sub/user.txt'), 'utf8')).toBe('user parent 43');
  expect(await readFile(join(value.source, 'original-sub/keep.txt'), 'utf8')).toBe('original parent 17');
});

it.runIf(Boolean(helperPath))('keeps a parent replacement in the final rename window unknown without rolling back the replacement directory', async () => {
  const value = await fixture({ 'sub/keep.txt': 'original parent 17' }, { 'sub/keep.txt': 'original parent 17', 'sub/new.txt': 'candidate 29' });
  value.options.testing = { pause: { phase: 'before_commit', index: 0 }, checkpoint: async (event, control) => {
    if (event.phase !== 'before_commit' || event.index !== 0) return;
    await rename(join(value.source, 'sub'), join(value.source, 'original-sub'));
    await mkdir(join(value.source, 'sub'));
    await writeFile(join(value.source, 'sub/user.txt'), 'replacement user data 43');
    control.resume();
  } };
  const result = await applyFrozenCodingChanges(value.options);
  expect(result).toMatchObject({ status: 'unknown', files: [{ path: 'sub/new.txt', state: 'unknown', error: 'parent_identity_changed' }] });
  // Kernel beneath/no-follow resolution confines the operation to this root,
  // but cannot atomically compare an ordinary parent's preflight inode.
  expect(await readFile(join(value.source, 'sub/new.txt'), 'utf8')).toBe('candidate 29');
  expect(await readFile(join(value.source, 'sub/user.txt'), 'utf8')).toBe('replacement user data 43');
  expect(await readFile(join(value.source, 'original-sub/keep.txt'), 'utf8')).toBe('original parent 17');
  expect((await value.reconcile())?.status).toBe('unknown');
  expect((await value.reconcile())?.status).toBe('unknown');
  expect(await readFile(join(value.source, 'sub/user.txt'), 'utf8')).toBe('replacement user data 43');
});

it.runIf(Boolean(helperPath))('inspect checks saved parent identities before accepting a matching candidate inode after a crash', async () => {
  const value = await fixture({ 'sub/keep.txt': 'original parent 17' }, { 'sub/keep.txt': 'original parent 17', 'sub/new.txt': 'candidate 29' });
  value.options.testing = { pause: { phase: 'after_commit', index: 0 }, checkpoint: async (event, control) => {
    if (event.phase !== 'after_commit' || event.index !== 0) return;
    await rename(join(value.source, 'sub'), join(value.source, 'original-sub'));
    await mkdir(join(value.source, 'sub'));
    await rename(join(value.source, 'original-sub/new.txt'), join(value.source, 'sub/new.txt'));
    await writeFile(join(value.source, 'sub/user.txt'), 'replacement user data 43');
    control.crash();
  } };
  expect((await applyFrozenCodingChanges(value.options)).status).toBe('unknown');
  expect(await value.reconcile()).toMatchObject({ status: 'unknown', files: [{ path: 'sub/new.txt', state: 'unknown' }] });
  expect(await readFile(join(value.source, 'sub/new.txt'), 'utf8')).toBe('candidate 29');
  expect(await readFile(join(value.source, 'sub/user.txt'), 'utf8')).toBe('replacement user data 43');
});

it.runIf(Boolean(helperPath)).each(['modified', 'deleted'] as const)('preserves displaced user bytes after a %s in a replaced parent without restoring into it', async kind => {
  const value = await fixture({ 'sub/a.txt': 'original 17', 'sub/keep.txt': 'keep 29' },
    kind === 'modified' ? { 'sub/a.txt': 'candidate 43', 'sub/keep.txt': 'keep 29' } : { 'sub/keep.txt': 'keep 29' });
  value.options.testing = { pause: { phase: 'before_commit', index: 0 }, checkpoint: async (event, control) => {
    if (event.phase !== 'before_commit' || event.index !== 0) return;
    await rename(join(value.source, 'sub'), join(value.source, 'original-sub'));
    await mkdir(join(value.source, 'sub'));
    await writeFile(join(value.source, 'sub/a.txt'), 'displaced user bytes 53');
    await writeFile(join(value.source, 'sub/user.txt'), 'replacement sentinel 61');
    control.resume();
  } };
  const result = await applyFrozenCodingChanges(value.options);
  expect(result).toMatchObject({ status: 'unknown', files: [{ path: 'sub/a.txt', state: 'unknown', error: 'parent_identity_changed' }] });
  const file = result.files[0]!;
  expect(await readFile(join(result.storagePath, kind === 'modified' ? file.stage! : file.backup!), 'utf8')).toBe('displaced user bytes 53');
  expect(await readFile(join(result.storagePath, file.baselineBackup!), 'utf8')).toBe('original 17');
  expect(await readFile(join(value.source, 'original-sub/a.txt'), 'utf8')).toBe('original 17');
  expect(await readFile(join(value.source, 'sub/user.txt'), 'utf8')).toBe('replacement sentinel 61');
  if (kind === 'modified') expect(await readFile(join(value.source, 'sub/a.txt'), 'utf8')).toBe('candidate 43');
  else await expect(stat(join(value.source, 'sub/a.txt'))).rejects.toThrow();
  expect((await value.reconcile())?.status).toBe('unknown');
  expect(await readFile(join(result.storagePath, kind === 'modified' ? file.stage! : file.backup!), 'utf8')).toBe('displaced user bytes 53');
});

it.runIf(Boolean(helperPath))('does not report success if the source binding changes in the final rename window', async () => {
  const value = await fixture({ 'a.txt': 'original 17' }, { 'a.txt': 'candidate 29' });
  value.options.testing = { pause: { phase: 'before_commit', index: 0 }, checkpoint: async (event, control) => {
    if (event.phase !== 'before_commit' || event.index !== 0) return;
    await rename(value.source, value.source + '-original');
    await mkdir(value.source);
    await writeFile(join(value.source, 'user.txt'), 'replacement root 43');
    control.resume();
  } };
  const result = await applyFrozenCodingChanges(value.options);
  expect(result).toMatchObject({ status: 'unknown', error: 'source_identity_changed' });
  expect(await readFile(join(value.source, 'user.txt'), 'utf8')).toBe('replacement root 43');
  expect((await value.reconcile())?.status).toBe('unknown');
});

it.runIf(Boolean(helperPath))('restores a proven live commit conflict while retaining a user edit made after the CAS check', async () => {
  const value = await fixture({ 'a.txt': 'old 17' }, { 'a.txt': 'candidate 29' });
  value.options.testing = { pause: { phase: 'before_commit', index: 0 }, checkpoint: async (event, control) => {
    if (event.phase !== 'before_commit' || event.index !== 0) return;
    await writeFile(join(value.source, 'a.txt'), 'concurrent user 43'); control.resume();
  } };
  const result = await applyFrozenCodingChanges(value.options);
  expect(result.status).toBe('conflict');
  expect(await readFile(join(value.source, 'a.txt'), 'utf8')).toBe('concurrent user 43');
});

it.runIf(Boolean(helperPath))('reconciles a crash between atomic commit and journal completion without replaying pending files', async () => {
  const value = await fixture({ 'a.txt': 'old A 17', 'b.txt': 'old B 29' }, { 'a.txt': 'new A 43', 'b.txt': 'new B 53' });
  value.options.testing = { pause: { phase: 'after_commit', index: 0 }, checkpoint: (event, control) => { if (event.phase === 'after_commit' && event.index === 0) control.crash(); } };
  expect((await applyFrozenCodingChanges(value.options)).status).toBe('unknown');
  expect(await readFile(join(value.source, 'a.txt'), 'utf8')).toBe('new A 43');
  expect(await readFile(join(value.source, 'b.txt'), 'utf8')).toBe('old B 29');
  const reconciled = await value.reconcile();
  expect(reconciled).toMatchObject({ status: 'partial', files: [{ path: 'a.txt', state: 'applied' }, { path: 'b.txt', state: 'pending' }] });
  expect(await readFile(join(reconciled!.storagePath, reconciled!.files[0]!.backup!), 'utf8')).toBe('old A 17');
  expect((await readdir(value.source)).sort()).toEqual(['a.txt', 'b.txt']);
  delete value.options.testing;
  expect(await applyFrozenCodingChanges(value.options)).toEqual(reconciled);
  expect(await readFile(join(value.source, 'b.txt'), 'utf8')).toBe('old B 29');
});

it.runIf(Boolean(helperPath))('cancellation after a commit leaves its durable intent for inspection and never rolls back', async () => {
  const value = await fixture({ 'a.txt': 'original 17' }, { 'a.txt': 'candidate 29' });
  const controller = new AbortController(); value.options.signal = controller.signal;
  value.options.testing = { pause: { phase: 'after_commit', index: 0 }, checkpoint: event => { if (event.phase === 'after_commit' && event.index === 0) controller.abort(); } };
  expect((await applyFrozenCodingChanges(value.options)).status).toBe('unknown');
  expect(await readFile(join(value.source, 'a.txt'), 'utf8')).toBe('candidate 29');
  expect((await value.reconcile())?.status).toBe('applied');
  expect(await readFile(join(value.source, 'a.txt'), 'utf8')).toBe('candidate 29');
});

it.runIf(Boolean(helperPath))('keeps post-crash user changes unknown and never rolls them back during repeated reconcile', async () => {
  const value = await fixture({ 'a.txt': 'old 17' }, { 'a.txt': 'candidate 29' });
  value.options.testing = { pause: { phase: 'after_commit', index: 0 }, checkpoint: (event, control) => { if (event.phase === 'after_commit' && event.index === 0) control.crash(); } };
  await applyFrozenCodingChanges(value.options);
  await writeFile(join(value.source, 'a.txt'), 'user after crash 43');
  expect((await value.reconcile())?.status).toBe('unknown');
  expect((await value.reconcile())?.status).toBe('unknown');
  expect(await readFile(join(value.source, 'a.txt'), 'utf8')).toBe('user after crash 43');
});

it.runIf(Boolean(helperPath || productionHelperPath))('applies the reviewed source/test changes and existing cache while keeping new runtime caches only in the frozen artifact', async () => {
  const value = await fixture(
    { 'src/main.py': 'before\n', 'tests/test_main.py': 'before test\n', '.pytest_cache/existing.txt': 'baseline\n' },
    { 'src/main.py': 'after\n', 'tests/test_main.py': 'after test\n', '.pytest_cache/existing.txt': 'updated baseline\n', '.pytest_cache/v/cache/nodeids': '["test"]', 'src/__pycache__/main.pyc': '\0binary cache' },
  );
  value.options.helperPath = productionHelperPath ?? helperPath!;
  expect(value.options.changeSet.changes.map(file => file.path)).toEqual(['.pytest_cache/existing.txt', 'src/main.py', 'tests/test_main.py']);
  expect(value.options.changeSet.excluded.every(file => file.reason === 'generated_cache')).toBe(true);
  expect((await applyFrozenCodingChanges(value.options)).status).toBe('applied');
  expect(await readFile(join(value.source,'src/main.py'),'utf8')).toBe('after\n');
  expect(await readFile(join(value.source,'tests/test_main.py'),'utf8')).toBe('after test\n');
  expect(await readFile(join(value.source,'.pytest_cache/existing.txt'),'utf8')).toBe('updated baseline\n');
  await expect(lstat(join(value.source,'.pytest_cache/v/cache/nodeids'))).rejects.toMatchObject({code:'ENOENT'});
  await expect(lstat(join(value.source,'src/__pycache__'))).rejects.toMatchObject({code:'ENOENT'});
  const cache=value.terminal.artifact!.files.find(file=>file.path.endsWith('nodeids'))!;
  expect(await readFile(join(value.terminal.artifact!.storagePath,cache.object),'utf8')).toBe('["test"]');
});

it('excludes executable-bit changes while retaining ordinary edits and deletion of existing scripts', async () => {
  const value = await fixture(
    {'mode-only':'same', 'content-and-mode':'old', 'script':'old script', 'remove-script':'remove', 'ordinary':'old ordinary'},
    {'mode-only':'same', 'content-and-mode':'new', 'script':'new script', 'new-script':'new executable', 'ordinary':'new ordinary', '.pytest_cache/helper':'generated', '.env':'protected'},
    {'script':0o755, 'remove-script':0o755, 'ordinary':0o664}, [], true,
    {'mode-only':0o755, 'content-and-mode':0o755, 'new-script':0o755, 'ordinary':0o600, '.pytest_cache/helper':0o755, '.env':0o755});
  expect(value.options.changeSet.excluded).toEqual([
    {path:'.env',reason:'protected'}, {path:'.pytest_cache/helper',reason:'generated_cache'},
    {path:'content-and-mode',reason:'permissions'}, {path:'mode-only',reason:'permissions'}, {path:'new-script',reason:'permissions'},
  ]);
  expect(value.options.changeSet.changes.map(row=>row.path)).toEqual(['ordinary','remove-script','script']);
  expect(value.options.changeSet.changes.find(row=>row.path==='ordinary')?.afterMode).toBe(0o664);
  if (helperPath) {
    expect((await applyFrozenCodingChanges(value.options)).status).toBe('applied');
    expect(await readFile(join(value.source,'content-and-mode'),'utf8')).toBe('old');
    expect((await stat(join(value.source,'mode-only'))).mode & 0o111).toBe(0);
    await expect(lstat(join(value.source,'new-script'))).rejects.toMatchObject({code:'ENOENT'});
    expect(await readFile(join(value.source,'script'),'utf8')).toBe('new script');
    expect((await stat(join(value.source,'script'))).mode & 0o777).toBe(0o755);
    expect((await stat(join(value.source,'ordinary'))).mode & 0o777).toBe(0o664);
    await expect(lstat(join(value.source,'remove-script'))).rejects.toMatchObject({code:'ENOENT'});
  }
});


it.runIf(Boolean(helperPath))('applies target edits through real paths and detects a retargeted baseline alias', async () => {
  const value = await fixture({ 'a': 'old', 'b': 'other' }, { 'a': 'new', 'b': 'other' }, {}, [], true, {}, { alias: 'a' });
  expect((await applyFrozenCodingChanges(value.options)).status).toBe('applied');
  expect(await readFile(join(value.source, 'alias'), 'utf8')).toBe('new');
  const conflict = await fixture({ 'a': 'old', 'b': 'other' }, { 'a': 'new', 'b': 'other' }, {}, [], true, {}, { alias: 'a' });
  await rm(join(conflict.source, 'alias')); await symlink('b', join(conflict.source, 'alias'));
  expect((await applyFrozenCodingChanges(conflict.options)).status).toBe('conflict');
  expect(await readFile(join(conflict.source, 'a'), 'utf8')).toBe('old');
});

it('freezes and revalidates new-link exclusions, and binds their target data to the approved revision', async () => {
  const value = await fixture({ 'source.py': 'before' }, { 'source.py': 'after', 'new.py': 'new source' }, {}, [], true, {}, {}, { absolute: '/private/secret', dangling: 'missing' });
  const { readFrozenChangePage } = await import('./apply.js');
  expect(value.options.changeSet.changes.map(row => row.path)).toEqual(['new.py', 'source.py']);
  expect(value.options.changeSet.excluded).toEqual([{ path: 'absolute', reason: 'unsupported_symlink' }, { path: 'dangling', reason: 'unsupported_symlink' }]);
  const artifact = value.terminal.artifact!;
  const metadata = JSON.parse(await readFile(join(artifact.storagePath, 'manifest.json'), 'utf8'));
  expect(metadata.delivery).toEqual(artifact.delivery);
  expect(await readFrozenChangePage(value.snapshot, value.options.changeSet, 'source.py', 'after', 0)).toMatchObject({ text: 'after' });
  const originalRevision = value.options.changeSet.revision;
  artifact.delivery!.entries[0]!.target = '/different-target';
  artifact.delivery!.metadataDigest = sha(JSON.stringify(artifact.delivery!.entries));
  expect((await buildCodingChangeSet(value.snapshot, value.terminal)).revision).not.toBe(originalRevision);
  // Changing only the owner record cannot change the immutable receipt.
  await writeFile(join(value.snapshot.storagePath, 'execution-result.json'), JSON.stringify(value.terminal));
  await expect(readFrozenChangePage(value.snapshot, value.options.changeSet, 'source.py', 'after', 0)).rejects.toThrow('apply_candidate_changed');
  expect(await readFile(join(value.source, 'source.py'), 'utf8')).toBe('before');
});

it('retains a new-link-only review and rejects empty source Apply before helper dispatch', async () => {
  const value = await fixture({ 'source.py': 'same' }, { 'source.py': 'same' }, {}, [], true, {}, {}, { output: '/private/do-not-read' });
  expect(value.options.changeSet.changes).toEqual([]);
  expect(value.options.changeSet.excluded).toEqual([{ path: 'output', reason: 'unsupported_symlink' }]);
  value.options.helperPath = '/must-not-be-dispatched';
  await expect(applyFrozenCodingChanges(value.options)).rejects.toThrow('apply_no_source_changes');
  expect(await readFile(join(value.source, 'source.py'), 'utf8')).toBe('same');
  await expect(lstat(join(value.source, 'output'))).rejects.toMatchObject({ code: 'ENOENT' });
});
