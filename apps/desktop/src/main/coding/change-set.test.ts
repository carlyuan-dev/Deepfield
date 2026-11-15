import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { rootCertificates } from 'node:tls';
import type { InteractiveTerminal } from '../execution/interactive-session.js';
import { prepareWorkspaceSnapshot } from './workspace-snapshot.js';
import { buildCodingChangeSet } from './change-set.js';

it('reviews actual additions, changes and deletions, excludes protected outputs and rejects unconfirmed/tampered candidates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coding-changes-'));
  try {
    const source = join(root, 'source'), storage = join(root, 'private'), exported = join(root, 'candidate');
    for (const path of [source, storage, exported]) await mkdir(path);
    await writeFile(join(source, 'change.py'), 'old'); await writeFile(join(source, 'delete.txt'), 'delete');
    const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    const files: { path: string; object: string; bytes: number; sha256: string }[] = [];
    for (const [path, content] of [['change.py','new'], ['new.txt','hello'], ['.env','TOKEN=private']]) {
      const object = String(files.length); await writeFile(join(exported, object), content!);
      files.push({ path: path!, object, bytes: Buffer.byteLength(content!), sha256: createHash('sha256').update(content!).digest('hex') });
    }
    const terminal = { runId:'task',generation:'generation',storagePath:root,status:'completed',stop:'stopped',artifact:{runId:'task',generation:'generation',storagePath:exported,files,commands:[]} } as InteractiveTerminal;
    const changes = await buildCodingChangeSet(snapshot, terminal);
    expect(changes.changes.map(({path,kind,before,after})=>({path,kind,before,after}))).toEqual([
      {path:'change.py',kind:'modified',before:'old',after:'new'}, {path:'delete.txt',kind:'deleted',before:'delete',after:''}, {path:'new.txt',kind:'added',before:'',after:'hello'},
    ]);
    expect(changes.excluded).toEqual([{path:'.env',reason:'protected'}]);
    await expect(buildCodingChangeSet(snapshot,{...terminal,stop:'unknown'})).rejects.toThrow('candidate_not_frozen');
    await writeFile(join(exported,'0'),'bad');
    await expect(buildCodingChangeSet(snapshot,terminal)).rejects.toThrow('candidate_changed');
  } finally { await rm(root,{recursive:true,force:true}); }
});

it('retains unchanged imported public resources and excludes their deletion from writeback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coding-public-changes-'));
  try {
    const source = join(root, 'source'), storage = join(root, 'private'), exported = join(root, 'candidate');
    for (const path of [source, storage, exported]) await mkdir(path);
    const pem = rootCertificates[0]!;
    await writeFile(join(source, 'cacert.pem'), pem);
    const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    expect(snapshot.files.map(file => file.path)).toEqual(['cacert.pem']);
    await writeFile(join(exported, '0'), pem);
    const terminal = { runId: 'task', generation: 'generation', storagePath: root, status: 'completed', stop: 'stopped', artifact: { runId: 'task', generation: 'generation', storagePath: exported, files: [{ path: 'cacert.pem', object: '0', bytes: Buffer.byteLength(pem), sha256: createHash('sha256').update(pem).digest('hex') }], commands: [] } } as InteractiveTerminal;
    expect(await buildCodingChangeSet(snapshot, terminal)).toMatchObject({ changes: [], excluded: [] });
    terminal.artifact!.files = [];
    expect(await buildCodingChangeSet(snapshot, terminal)).toMatchObject({ changes: [], excluded: [{ path: 'cacert.pem', reason: 'protected' }] });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('classifies only newly generated known cache directories while preserving baseline, source and test files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coding-cache-'));
  try {
    const source = join(root, 'source'), storage = join(root, 'private'), exported = join(root, 'candidate');
    for (const path of [source, storage, exported]) await mkdir(path);
    await mkdir(join(source, '.pytest_cache'));
    await writeFile(join(source, '.pytest_cache', 'existing.txt'), 'original');
    const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
    const contents = new Map([
      ['.pytest_cache/existing.txt', 'changed'], ['.pytest_cache/v/cache/nodeids', '["test"]'],
      ['src/__pycache__/module.pyc', '\0binary'], ['.mypy_cache/state', 'state'], ['.ruff_cache/state', 'state'],
      ['src/module.py', 'def answer(): return 42'], ['tests/test_module.py', 'assert answer() == 42'],
      ['dist/source.py', 'source'], ['build/test.py', 'test'], ['.pytest_cache', 'ordinary file'],
      ['.ssh/.pytest_cache/private.key', 'secret'],
    ]);
    // A cache directory cannot also be a regular file in one tree.
    contents.delete('.pytest_cache'); contents.set('nested/.pytest_cache', 'ordinary file');
    const files: { path: string; object: string; bytes: number; sha256: string }[] = [];
    for (const [path, content] of contents) {
      const object = String(files.length); await writeFile(join(exported, object), content);
      files.push({ path, object, bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') });
    }
    const terminal = { runId:'task', generation:'generation', storagePath:root, status:'completed', stop:'stopped', artifact:{runId:'task',generation:'generation',storagePath:exported,files,commands:[]} } as InteractiveTerminal;
    const result = await buildCodingChangeSet(snapshot, terminal);
    expect(result.changes.map(file => file.path)).toEqual(['.pytest_cache/existing.txt', 'build/test.py', 'dist/source.py', 'nested/.pytest_cache', 'src/module.py', 'tests/test_module.py']);
    expect(result.excluded).toEqual([
      {path:'.mypy_cache/state',reason:'generated_cache'}, {path:'.pytest_cache/v/cache/nodeids',reason:'generated_cache'},
      {path:'.ruff_cache/state',reason:'generated_cache'}, {path:'.ssh/.pytest_cache/private.key',reason:'protected'},
      {path:'src/__pycache__/module.pyc',reason:'generated_cache'},
    ]);
    expect(await import('node:fs/promises').then(fs => fs.readFile(join(exported, '1'), 'utf8'))).toBe('["test"]');
  } finally { await rm(root, {recursive:true,force:true}); }
});
