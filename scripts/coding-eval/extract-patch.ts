import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { CodingEvaluationResult } from './runner.js';
import { checkPreparedPaths, sourceDigest, type PreparedCodingImage, type PreparedSourceFile } from './prepare-image.js';
import { boundedCommand } from './bounded-command.js';
import { loadCodingCandidates } from '../../apps/desktop/src/main/coding/candidate-store.js';
import { buildCodingChangeSet } from '../../apps/desktop/src/main/coding/change-set.js';
import { EXECUTION_MAX_FILE, EXECUTION_MAX_EXPORT_FRAME } from '../../apps/desktop/src/main/execution/limits.js';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
function inside(parent: string, child: string) { const path = relative(parent, child); return path !== '' && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep); }
export async function privateBytes(path: string, maximum: number, expected?: { bytes: number; sha256: string }, immutable = false) {
  if (await realpath(dirname(path)) !== dirname(path)) throw new Error('coding_eval_private_path_changed');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size > maximum || (immutable && (before.mode & 0o222))) throw new Error('coding_eval_private_file_changed');
    const data = Buffer.alloc(before.size + 1); let count = 0;
    while (count < data.length) { const chunk = await file.read(data, count, data.length - count, null); if (!chunk.bytesRead) break; count += chunk.bytesRead; }
    const after = await file.stat(), bytes = data.subarray(0, count);
    if (count !== before.size || before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || after.nlink !== 1 ||
      (expected && (count !== expected.bytes || sha(bytes) !== expected.sha256))) throw new Error('coding_eval_private_file_changed');
    return bytes;
  } finally { await file.close(); }
}
const privateJson = async (path: string, immutable = false) => JSON.parse((await privateBytes(path, EXECUTION_MAX_EXPORT_FRAME, undefined, immutable)).toString('utf8'));
export function parentDirectories(files: Array<{ path: string }>) {
  return [...new Set(files.flatMap(file => file.path.split('/').slice(0, -1).map((_part, index, parts) => parts.slice(0, index + 1).join('/'))))].sort();
}
export async function materialize(root: string, files: PreparedSourceFile[], contents: Map<string, Buffer>) {
  await mkdir(root, { mode: 0o700 });
  for (const directory of parentDirectories(files)) await mkdir(join(root, directory), { recursive: true, mode: 0o700 });
  for (const file of files) await writeFile(join(root, file.path), contents.get(file.path)!, { flag: 'wx', mode: file.mode === 0o100755 ? 0o755 : 0o644 });
}
async function verifyTree(root: string, expected: PreparedSourceFile[]) {
  const actual = new Map<string, PreparedSourceFile>();
  async function walk(path: string, prefix: string) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name, full = join(path, entry.name), info = await lstat(full);
      if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) throw new Error('coding_eval_patch_unsafe_output');
      if (info.isDirectory()) await walk(full, name);
      else { const bytes = await privateBytes(full, EXECUTION_MAX_FILE); actual.set(name, { path: name, bytes: bytes.length, sha256: sha(bytes), mode: info.mode & 0o111 ? 0o100755 : 0o100644 }); }
    }
  }
  await walk(root, '');
  if (actual.size !== expected.length || expected.some(file => !same(actual.get(file.path), file))) throw new Error('coding_eval_patch_roundtrip_mismatch');
}

export interface ExtractedModelPatch { path: string; sha256: string; bytes: number; taskId: string; revision: string; baseCommit: string; sourceDigest: string; candidateDigest: string; changedPaths: string[] }
/** No candidate means no filesystem inspection or salvage attempt. A successful
 * result is re-bound to host recovery metadata and the prepared image baseline. */
export async function extractModelPatch(evaluation: CodingEvaluationResult, prepared: PreparedCodingImage): Promise<ExtractedModelPatch | undefined> {
  if (evaluation.status !== 'completed' || !evaluation.usageComplete || !evaluation.candidate) return undefined;
  const userData = await realpath(evaluation.userData), preparedRoot = await realpath(prepared.storagePath);
  const published = await privateJson(join(userData, 'result.json'));
  if (published.status !== 'completed' || published.usageComplete !== true || published.requestId !== evaluation.requestId || published.conversationId !== evaluation.conversationId || !same(published.candidate, evaluation.candidate)) throw new Error('coding_eval_candidate_not_eligible');
  if (!same(await privateJson(join(preparedRoot, 'prepared.json')), prepared) || sourceDigest(prepared.files) !== prepared.sourceDigest) throw new Error('coding_eval_prepared_binding_changed');
  await checkPreparedPaths(prepared.files, prepared.directories, { grants: prepared.publicResourceGrants ?? [], read: file => privateBytes(join(prepared.sourceDirectory, file.path), EXECUTION_MAX_FILE, file) });
  const codingRoot = await realpath(join(userData, 'coding'));
  const owner = (await loadCodingCandidates(codingRoot, id => id === evaluation.conversationId)).find(item => item.requestId === evaluation.requestId && item.changeSet.taskId === evaluation.candidate!.changeSet.taskId);
  if (!owner || !same(owner.changeSet, evaluation.candidate.changeSet)) throw new Error('coding_eval_candidate_owner_changed');
  const snapshot = owner.snapshot;
  if (!inside(codingRoot, snapshot.storagePath) || snapshot.copyPath !== join(snapshot.storagePath, 'work') || !same(await privateJson(join(snapshot.storagePath, 'manifest.json')), snapshot)) throw new Error('coding_eval_snapshot_changed');
  if (!same(snapshot.publicResourceGrants ?? [], prepared.publicResourceGrants ?? [])) throw new Error('coding_eval_snapshot_baseline_mismatch');
  await checkPreparedPaths(snapshot.files.map(file => ({ path: file.path, bytes: file.bytes, sha256: file.sha256, mode: file.mode & 0o111 ? 0o100755 : 0o100644 })), snapshot.directories,
    { grants: prepared.publicResourceGrants ?? [], read: file => privateBytes(join(snapshot.copyPath, file.path), EXECUTION_MAX_FILE, file) });
  const expected = new Map(prepared.files.map(file => [file.path, file]));
  if (snapshot.files.length !== expected.size || snapshot.files.some(file => {
    const original = expected.get(file.path);
    return !original || original.bytes !== file.bytes || original.sha256 !== file.sha256 || original.mode !== (file.mode & 0o111 ? 0o100755 : 0o100644);
  })) throw new Error('coding_eval_snapshot_baseline_mismatch');
  const terminal = evaluation.terminal, artifact = evaluation.candidate.artifact;
  if (!terminal || terminal.status !== 'completed' || terminal.stop !== 'stopped' || !same(terminal.artifact, artifact) || terminal.runId !== owner.changeSet.taskId || terminal.generation !== owner.changeSet.generation) throw new Error('coding_eval_candidate_not_frozen');
  const executions = await realpath(join(userData, 'executions')), executionRoot = await realpath(terminal.storagePath);
  if (!inside(executions, executionRoot) || !inside(executionRoot, artifact.storagePath)) throw new Error('coding_eval_candidate_path_changed');
  const receipt = await privateJson(join(executionRoot, 'receipt.json')), durable = await privateJson(join(snapshot.storagePath, 'execution-result.json'));
  if (receipt.backend !== 'docker' || receipt.imageId !== prepared.agentImageId || receipt.status !== 'completed' || receipt.stop !== 'stopped' || receipt.runId !== terminal.runId || receipt.generation !== terminal.generation || !same(receipt.artifact, artifact) ||
    durable.status !== 'completed' || durable.stop !== 'stopped' || durable.runId !== terminal.runId || durable.generation !== terminal.generation || !same(durable.artifact, artifact)) throw new Error('coding_eval_candidate_receipt_changed');
  const info = await lstat(artifact.storagePath), manifest = await privateJson(join(artifact.storagePath, 'manifest.json'), true);
  if (!info.isDirectory() || info.isSymbolicLink() || info.mode & 0o222 || await realpath(artifact.storagePath) !== artifact.storagePath || manifest.version !== 1 || manifest.runId !== terminal.runId || manifest.generation !== terminal.generation || !same(manifest.files, artifact.files)) throw new Error('coding_eval_candidate_not_frozen');
  const changes = await buildCodingChangeSet(snapshot, terminal);
  if (!same(changes, owner.changeSet) || changes.excluded.some(item => item.reason !== 'generated_cache')) throw new Error('coding_eval_candidate_unsupported');
  const allAfterFiles: PreparedSourceFile[] = artifact.files.map((file, index) => {
    if (file.object !== String(index)) throw new Error('coding_eval_candidate_object_changed');
    return { path: file.path, bytes: file.bytes, sha256: file.sha256, mode: expected.get(file.path)?.mode ?? 0o100644 };
  });
  await checkPreparedPaths(allAfterFiles, parentDirectories(allAfterFiles), { grants: prepared.publicResourceGrants ?? [], read: file => {
    const original = expected.get(file.path), next = artifact.files.find(item => item.path === file.path)!;
    if (!original || original.sha256 !== file.sha256 || original.bytes !== file.bytes) throw new Error('coding_eval_source_protected');
    return privateBytes(join(artifact.storagePath, next.object), EXECUTION_MAX_FILE, file, true);
  } });
  const ignored = new Set(changes.excluded.map(item => item.path));
  const afterFiles = allAfterFiles.filter(file => !ignored.has(file.path));
  const beforeContents = new Map<string, Buffer>(), afterContents = new Map<string, Buffer>();
  for (const file of prepared.files) beforeContents.set(file.path, await privateBytes(join(snapshot.copyPath, file.path), EXECUTION_MAX_FILE, file));
  for (const file of artifact.files) afterContents.set(file.path, await privateBytes(join(artifact.storagePath, file.object), EXECUTION_MAX_FILE, file, true));
  const output = await mkdtemp(join(userData, 'model-patch-')), scratch = join(output, 'scratch'); await mkdir(scratch, { mode: 0o700 });
  try {
    const before = join(scratch, 'before'), after = join(scratch, 'after'), verified = join(scratch, 'verified'), repository = join(scratch, 'repository.git');
    await materialize(before, prepared.files, beforeContents); await materialize(after, afterFiles, afterContents); await materialize(verified, prepared.files, beforeContents);
    const environment = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z' };
    await boundedCommand('git', ['init', '--bare', '--template=/dev/null', '--initial-branch=baseline', repository], { env: environment });
    await mkdir(join(repository, 'info'), { recursive: true });
    // Highest-priority attributes neutralize repository filters/CRLF conversion.
    await writeFile(join(repository, 'info', 'attributes'), '* -filter -ident -text diff\n', { mode: 0o600 });
    const git = (tree: string, args: string[], input?: Buffer, gitDirectory = repository) => boundedCommand('git', [`--git-dir=${gitDirectory}`, `--work-tree=${tree}`, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', ...args], { cwd: tree, env: environment, ...(input ? { input } : {}) });
    await git(before, ['add', '--all', '--force', '--', '.']);
    await git(before, ['-c', 'user.name=Deepfield patch', '-c', 'user.email=patch@example.invalid', 'commit', '--no-verify', '--allow-empty', '-m', 'Verified baseline']);
    await git(after, ['add', '--all', '--force', '--', '.']);
    const patch = await git(after, ['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', 'HEAD', '--']);
    if (!patch.length) throw new Error('coding_eval_patch_empty');
    // The scorer applies in its ordinary repository. Use a separate index and
    // native repository attributes here; generation's conversion overrides
    // must not conceal an eol/filter-induced mismatch on reapplication.
    const verificationGit = join(scratch, 'verification.git');
    await boundedCommand('git', ['init', '--bare', '--template=/dev/null', '--initial-branch=baseline', verificationGit], { env: environment });
    await git(verified, ['add', '--all', '--force', '--', '.'], undefined, verificationGit);
    await git(verified, ['apply', '--check', '--whitespace=nowarn', '-'], patch, verificationGit);
    await git(verified, ['apply', '--whitespace=nowarn', '-'], patch, verificationGit);
    await verifyTree(verified, afterFiles);
    const result: ExtractedModelPatch = { path: join(output, 'model.patch'), sha256: sha(patch), bytes: patch.length, taskId: terminal.runId, revision: changes.revision,
      baseCommit: prepared.baseCommit, sourceDigest: prepared.sourceDigest, candidateDigest: sourceDigest(afterFiles), changedPaths: changes.changes.map(change => change.path) };
    await writeFile(result.path, patch, { flag: 'wx', mode: 0o400 });
    await writeFile(join(output, 'patch.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
    return result;
  } catch (error) { await rm(output, { recursive: true, force: true }); throw error; }
  finally { await rm(scratch, { recursive: true, force: true }); }
}
