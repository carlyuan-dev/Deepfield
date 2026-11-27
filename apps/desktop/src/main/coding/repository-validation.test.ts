import { mkdtemp, mkdir, writeFile, rm, symlink, access } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { prepareWorkspaceSnapshot } from './workspace-snapshot.js';
import { createSnapshotReader } from './snapshot-reader.js';
import { collectRepositoryValidationSnapshot } from './repository-validation.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'repository-declarations-')); roots.push(root);
  const source = join(root, 'source'), storage = join(root, 'storage');
  await mkdir(source); await mkdir(storage);
  for (const [path, text] of Object.entries(files)) { await mkdir(join(source, path, '..'), { recursive: true }); await writeFile(join(source, path), text); }
  const snapshot = await prepareWorkspaceSnapshot({ source, storage, forbiddenRoots: [] });
  const reader = createSnapshotReader(snapshot);
  return { root, source, snapshot, reader, collect: (signal?: AbortSignal) => collectRepositoryValidationSnapshot(snapshot, reader, { requestId: 'request', workspaceId: 'workspace' }, signal) };
}
it.each([
  ['README.md', '# Project\n\n## Testing\nRun `make test VAR=value`.\n\n## Install\nDO NOT INCLUDE', 3, 'make test VAR=value'],
  ['README.rst', 'Project\n=======\n\nValidation\n----------\nRun `python -m unittest`.\n\nInstall\n-------\nDO NOT INCLUDE', 4, 'python -m unittest'],
  ['tox.ini', '[metadata]\nname=demo\n[pytest]\naddopts = -p example ${FLAGS}\n[other]\nDO NOT INCLUDE', 3, '${FLAGS}'],
  ['pyproject.toml', '[project]\nname="demo"\n[tool.pytest.ini_options]\naddopts = "-p example"\n[build-system]\nDO NOT INCLUDE', 3, '-p example'],
  ['package.json', '{\n"nested":{"scripts":{"fake":"DO NOT INCLUDE"}},\n"scripts": {\n "test":"node test.js && echo $MODE"\n},\n"other":"DO NOT INCLUDE"\n}', 3, 'node test.js && echo $MODE'],
] as const)('preserves literal declarations, original lines and SHA for %s', async (path, text, startLine, command) => {
  const f = await fixture({ [path]: text }); const result = (await f.collect())!;
  expect(result.sources).toHaveLength(1);
  expect(result.sources[0]).toMatchObject({ path, startLine, version: createHash('sha256').update(text).digest('hex'), fragment: false });
  expect(result.display).toContain(command); expect(result.display).not.toContain('DO NOT INCLUDE');
  expect(result.display).toContain(f.snapshot.id); expect(result.display).not.toContain(f.root);
});
it('bounds Unicode and escaped display, source count and read bytes without claiming full coverage', async () => {
  const long = '# Testing\n' + '🙂"\\\n'.repeat(7000);
  const f = await fixture({ 'README.md': long, 'CONTRIBUTING.md': '# Testing\n' + '🙂'.repeat(3000), 'AGENTS.md': '# Validation\n' + '\\"'.repeat(3000),
    'tox.ini': '[testenv]\ncommands = echo extra', 'README.rst': 'Tests\n=====\n' + 'x'.repeat(32769), 'nested/README.md': '# Testing\nnot root' });
  const result = (await f.collect())!;
  expect(Array.from(result.display).length).toBeLessThanOrEqual(2200);
  expect(result.sources.length).toBeLessThanOrEqual(3);
  expect(result.display).toContain('不覆盖Makefile');
  expect(result.skippedFiles).toBeGreaterThan(0);
  expect(result.display).toMatch(/超限文件=[1-9]/);
  expect(result.display).not.toContain('not root');
  expect(result.display).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  // Oversized root declarations are skipped before the trusted reader is called.
  const reads: string[] = [];
  await collectRepositoryValidationSnapshot(f.snapshot, { read: async (path, signal) => { reads.push(path); return f.reader.read(path, signal); } }, { requestId: 'r', workspaceId: 'w' });
  expect(reads).not.toContain('README.rst');
  expect(reads.reduce((sum, path) => sum + f.snapshot.files.find(file => file.path === path)!.bytes, 0)).toBeLessThanOrEqual(96 * 1024);
});
it('never executes declarations or follows omitted links, parents or arbitrary filenames', async () => {
  const f = await fixture({ 'README.md': '# Tests\n$(touch OWNED); `touch OWNED`; include ../private\n', 'nested/README.md': '# Tests\nsecret nested' });
  await writeFile(join(f.root, 'README.rst'), 'Tests\n=====\nsecret parent');
  await symlink(join(f.root, 'README.rst'), join(f.source, 'README.rst'));
  const snapshot = await prepareWorkspaceSnapshot({ source: f.source, storage: join(f.root, 'storage'), forbiddenRoots: [] });
  const result = await collectRepositoryValidationSnapshot(snapshot, createSnapshotReader(snapshot), { requestId: 'r', workspaceId: 'w' });
  expect(result?.display).toContain('touch OWNED'); expect(result?.display).not.toContain('secret');
  await expect(access(join(f.source, 'OWNED'))).rejects.toThrow();
  await expect(access(join(snapshot.copyPath, 'OWNED'))).rejects.toThrow();
});
it('injects nothing without declarations and propagates cancellation, revocation and integrity errors', async () => {
  const empty = await fixture({ 'README.md': '# Installation\nnpm install', 'other.md': '# Tests\nnot covered' });
  expect(await empty.collect()).toBeUndefined();
  const f = await fixture({ 'README.md': '# Tests\nmake test' });
  const controller = new AbortController(); controller.abort(new Error('user cancelled'));
  await expect(f.collect(controller.signal)).rejects.toThrow('user cancelled');
  await writeFile(join(f.snapshot.copyPath, 'README.md'), 'changed');
  await expect(f.collect()).rejects.toThrow('workspace_snapshot_changed');
  f.reader.revoke(); await expect(f.collect()).rejects.toThrow('workspace_scope_revoked');
});

it('extracts only the literal root scripts object from compact JSON, not unrelated values on that line', async () => {
  const f = await fixture({ 'package.json': '{"private":"NOT EXCERPTED","scripts":{"test":"echo \\"literal\\""},"other":"NOT EXCERPTED"}' });
  const result = (await f.collect())!;
  expect(result.display).not.toContain('NOT EXCERPTED');
  expect(result.display).toContain('literal');
  expect(result.sources[0]).toMatchObject({ path: 'package.json', startLine: 1, endLine: 1, fragment: true });
});

it('indexes multiple declaration sections and excerpts later runner defaults before generic wrappers', async () => {
  const text = '[testenv]\ncommands = wrapper {posargs}\n' + '# wrapper details\n'.repeat(60) +
    '[testenv:unit]\ncommands = python -m unittest\n[pytest]\naddopts = -p declared_plugin --strict\n[check-manifest]\nignore = data/*\n';
  const f = await fixture({ 'tox.ini': text, 'package.json': '{"scripts":{"test":"node --test"}}' });
  const result = (await f.collect())!;
  expect(result.sectionIndex.map(section => section.header)).toEqual(['[pytest]', 'scripts', '[testenv]', '[testenv:unit]', '[check-manifest]']);
  expect(result.sources[0]).toMatchObject({ path: 'tox.ini', startLine: 65, endLine: 66 });
  expect(result.display).toContain('addopts = -p declared_plugin --strict');
  expect(result.display).toContain('node --test');
  for (const header of ['[testenv]', '[testenv:unit]', '[pytest]', '[check-manifest]']) expect(result.display).toContain(header);
  expect(result.display).toContain('indexedOnly');
  expect(Array.from(result.display).length).toBeLessThanOrEqual(2200);
});
it('reports overflow when many matched sections exceed even the bounded index', async () => {
  const f = await fixture({ 'tox.ini': Array.from({ length: 90 }, (_, index) => `[testenv:variant${index}]\ncommands = example ${index}\n`).join('') });
  const result = (await f.collect())!;
  expect(result.sectionIndex).toHaveLength(64); expect(result.omittedIndexEntries).toBe(26);
  expect(result.display).toMatch(/索引未展示数=[1-9]\d*/);
  expect(Array.from(result.display).length).toBeLessThanOrEqual(2200);
});

const completePolicy = { structuredValidation: true } as const;
const declarationScope = { requestId: 'request', workspaceId: 'workspace' };
it('complete policy preserves the entire primary testenv after long dependencies with truthful source lines', async () => {
  const primary = '[testenv]\ndeps =\n' + '    dependency-with-a-long-name\n'.repeat(18) +
    'setenv = MODE=unit\npassenv = CI\nchangedir = tests\ncommands_pre = python prepare.py\ncommands = python -m pytest {posargs}\ncommands_post = python cleanup.py\n';
  const before = '[mypy-pytest]\nignore_missing_imports = True\n[testenv:unit]\ncommands = named-only\n';
  const f = await fixture({ 'tox.ini': before + primary });
  const result = (await collectRepositoryValidationSnapshot(f.snapshot, f.reader, declarationScope, undefined, completePolicy))!;
  const groups = JSON.parse(result.display.slice(result.display.indexOf('\n[') + 1));
  const sections = groups.flatMap((file: any) => file.sections);
  expect(sections.find((section: any) => section.header === '[testenv]')).toMatchObject({ text: primary, fragment: false, startLine: 5, endLine: 31, excerptEndLine: 31 });
  expect(result.sources[0]).toMatchObject({ path: 'tox.ini', startLine: 5, endLine: 31, fragment: false });
  expect(sections.find((section: any) => section.header === '[mypy-pytest]')).toMatchObject({ indexedOnly: true });
});
it('complete policy indexes oversized sections with accurate coverage and never emits partial commands', async () => {
  const primary = '[testenv]\ndeps = ' + 'dependency '.repeat(400) + '\ncommands = python -m pytest --complete-command\n';
  const f = await fixture({ 'tox.ini': primary + Array.from({ length: 90 }, (_, i) => `[testenv:variant${i}]\ncommands = named-${i}\n`).join('') });
  const result = (await collectRepositoryValidationSnapshot(f.snapshot, f.reader, declarationScope, undefined, completePolicy))!;
  const groups = JSON.parse(result.display.slice(result.display.indexOf('\n[') + 1));
  const sections = groups.flatMap((file: any) => file.sections);
  expect(sections.find((section: any) => section.header === '[testenv]')).toEqual({ startLine: 1, endLine: 3, header: '[testenv]', indexedOnly: true });
  expect(result.display).not.toContain('dependency');
  expect(result.display).not.toContain('--complete');
  expect(result.sources.some(source => source.startLine === 1)).toBe(false);
  expect(result.sectionIndex[0]).toMatchObject({ startLine: 1, endLine: 3 });
  expect(result.omittedIndexEntries).toBe(27);
  expect(result.display).toContain(`索引未展示数=${91 - sections.length}；`);
  expect(Array.from(result.display).length).toBeLessThanOrEqual(2200);
});
it('complete policy leaves the default provider output byte for byte unchanged and preserves AGENTS handling', async () => {
  const f = await fixture({ 'tox.ini': '[mypy-pytest]\nignore_missing_imports = True\n[testenv]\ncommands = example\n' });
  const defaultResult = await f.collect();
  const otherProvider = await collectRepositoryValidationSnapshot(f.snapshot, f.reader, declarationScope, undefined, {});
  expect(otherProvider).toEqual(defaultResult);
  const agents = await fixture({ 'README.md': '# Testing\nRead project validation notes.\n', 'AGENTS.md': '# Testing\n' + 'policy '.repeat(100), 'tox.ini': '[testenv]\ncommands = test\n' });
  expect(await collectRepositoryValidationSnapshot(agents.snapshot, agents.reader, declarationScope, undefined, completePolicy)).toEqual(await agents.collect());
});

it.each([
  ['pytest.ini', '[pytest]'], ['setup.cfg', '[tool:pytest]'], ['pyproject.toml', '[tool.pytest.ini_options]'],
  ['tox.ini', '[pytest]'],
])('complete policy recognizes exact runner schema in %s', async (path, header) => {
  const declaration = header + '\n' + '# runner configuration detail\n'.repeat(18) + 'addopts = --strict-markers\n';
  const f = await fixture({ [path]: declaration });
  const result = (await collectRepositoryValidationSnapshot(f.snapshot, f.reader, declarationScope, undefined, completePolicy))!;
  expect(result.display).toContain('addopts = --strict-markers');
  expect(result.sources).toEqual([expect.objectContaining({ path, startLine: 1, endLine: 21, fragment: false })]);
});
it('complete policy preserves full root scripts and indexes unknown runner-like sections', async () => {
  const scripts = { test: 'node --test', prepare: 'node prepare.js', validate: 'node validate.js' };
  const f = await fixture({ 'package.json': JSON.stringify({ scripts }, null, 2), 'setup.cfg': '[mypy-pytest]\nignore_missing_imports = True\n[custom-pytest]\ncommands = unknown\n' });
  const result = (await collectRepositoryValidationSnapshot(f.snapshot, f.reader, declarationScope, undefined, completePolicy))!;
  expect(result.display).toContain('node validate.js');
  expect(result.display).not.toContain('ignore_missing_imports');
  expect(result.display).not.toContain('commands = unknown');
  expect(result.sources).toEqual([expect.objectContaining({ path: 'package.json', startLine: 2, endLine: 6, fragment: false })]);
});

it('complete policy allocates a full primary environment before documentation excerpts and unrelated indexes', async () => {
  const primary = '[testenv]\ndeps =\n' + '    dependency-with-a-long-name\n'.repeat(30) +
    'setenv = MODE=unit\npassenv = CI\nchangedir = tests\ncommands_pre = python prepare.py\ncommands = python -m pytest {posargs}\ncommands_post = python cleanup.py';
  expect(primary.length).toBeGreaterThan(1000);
  expect(primary.length).toBeLessThan(1200);
  const suffix = Array.from({ length: 35 }, (_, i) => `[testenv:named${i}]\ncommands = named-${i}\n[mypy-pytest-variant${i}]\nignore_missing_imports = True\n`).join('');
  const f = await fixture({
    'README.md': '# Testing\nRead testing notes.\n# Validation\nRead validation notes.\n# Checking\nRead checking notes.\n',
    'tox.ini': primary + '\n' + suffix,
  });
  const result = (await collectRepositoryValidationSnapshot(f.snapshot, f.reader, declarationScope, undefined, completePolicy))!;
  const groups = JSON.parse(result.display.slice(result.display.indexOf('\n[') + 1));
  const sections = groups.flatMap((file: any) => file.sections);
  const endLine = primary.split('\n').length;
  expect(sections.find((section: any) => section.header === '[testenv]')).toMatchObject({
    text: primary, fragment: false, startLine: 1, endLine, excerptEndLine: endLine,
  });
  expect(result.sources[0]).toMatchObject({ path: 'tox.ini', startLine: 1, endLine, fragment: false,
    version: createHash('sha256').update(primary + '\n' + suffix).digest('hex') });
  expect(groups.find((file: any) => file.path === 'tox.ini').version).toBe(result.sources[0]!.version);
  expect(result.sectionIndex[0]).toMatchObject({ path: 'tox.ini', header: '[testenv]', startLine: 1, endLine });
  expect(result.display).toContain(`索引未展示数=${74 - sections.length}；`);
  expect(Array.from(result.display).length).toBeLessThanOrEqual(2200);
});

it.each([
  ['pytest.ini', '[pytest]', 'addopts ='],
  ['setup.cfg', '[tool:pytest]', '  addopts :'],
  ['tox.ini', '[testenv]', 'deps ='],
])('complete policy keeps indented INI header-like option continuations in %s', async (path, header, option) => {
  const declaration = `${header}\n${option}\n    -rA\n    [foo]\n\n    [testing]\ntestpaths = tests\n`;
  const f = await fixture({ [path]: declaration + '[unrelated]\nvalue = outside\n' });
  const result = (await collectRepositoryValidationSnapshot(f.snapshot, f.reader, declarationScope, undefined, completePolicy))!;
  const groups = JSON.parse(result.display.slice(result.display.indexOf('\n[') + 1));
  expect(groups[0].sections).toEqual([{ header, text: declaration.replace(/\n$/, ''), startLine: 1, endLine: 7, excerptEndLine: 7, fragment: false }]);
  expect(result.sectionIndex).toEqual([expect.objectContaining({ header, startLine: 1, endLine: 7 })]);
});
it.each([
  '[tool.pytest.ini_options]\naddopts = """\n[foo]\n"""\ntestpaths=["tests"]\n',
  "[tool.pytest.ini_options]\naddopts = '''\n[foo]\n'''\ntestpaths=['tests']\n",
  '[tool.pytest.ini_options]\nvalues = [\n[1],\n[2]\n]\n',
])('complete policy retains complete TOML declarations across multiline values: %s', async (text) => {
  const f = await fixture({ 'pyproject.toml': text });
  const result = (await collectRepositoryValidationSnapshot(f.snapshot, f.reader, declarationScope, undefined, completePolicy))!;
  const groups = JSON.parse(result.display.slice(result.display.indexOf('\n[') + 1));
  expect(groups).toEqual([{ path: 'pyproject.toml', version: createHash('sha256').update(text).digest('hex'), sections: [{ header: '[tool.pytest.ini_options]', startLine: 1, endLine: text.split('\n').length, excerptEndLine: text.split('\n').length, text, fragment: false }] }]);
  expect(result.sources).toEqual([expect.objectContaining({ path: 'pyproject.toml', startLine: 1, endLine: text.split('\n').length, fragment: false })]);
  expect(result.sectionIndex).toEqual([expect.objectContaining({ header: '[tool.pytest.ini_options]', startLine: 1, endLine: text.split('\n').length })]);
});
it('complete policy treats TOML array tables as boundaries instead of appending them to runner declarations', async () => {
  const text = '[tool.pytest.ini_options]\naddopts = "--strict"\n[[tool.example]]\nname = "outside"\n';
  const f = await fixture({ 'pyproject.toml': text });
  const result = (await collectRepositoryValidationSnapshot(f.snapshot, f.reader, declarationScope, undefined, completePolicy))!;
  expect(result.sources).toEqual([expect.objectContaining({ startLine: 1, endLine: 2, fragment: false })]);
  expect(result.display).toContain('--strict');
  expect(result.display).not.toContain('outside');
});

it.each([
  'testpaths = [\n  "tests", # ] } " ignored comment\n  "integration",\n]\n',
  'values = [\n  [1],\n  [2, 3],\n]\nmetadata = { nested = { label = "[not-a-table] # still string" }, values = [1, 2] }\n',
  String.raw`addopts = """
[not-a-table]
escaped delimiter: \"""
[still-not-a-table]
"""` + '\n',
  String.raw`addopts = """
trailing quote""""` + '\n',
  String.raw`addopts = '''
trailing quote''''` + '\n',
])('complete policy retains literal TOML strings, comments and nested values before a true table boundary: %s', async value => {
  const declaration = '[tool.pytest.ini_options]\n' + value;
  const text = declaration + '[[tool.example]]\nname = "outside"\n';
  const f = await fixture({ 'pyproject.toml': text });
  const result = (await collectRepositoryValidationSnapshot(f.snapshot, f.reader, declarationScope, undefined, completePolicy))!;
  const groups = JSON.parse(result.display.slice(result.display.indexOf('\n[') + 1));
  const endLine = declaration.split('\n').length - 1;
  expect(groups[0].sections).toEqual([{ header: '[tool.pytest.ini_options]', text: declaration.slice(0, -1), startLine: 1, endLine, excerptEndLine: endLine, fragment: false }]);
  expect(result.sectionIndex).toEqual([expect.objectContaining({ header: '[tool.pytest.ini_options]', startLine: 1, endLine })]);
  expect(result.display).not.toContain('outside');
});
it.each([
  'addopts = """\n[false-table]\n',
  "addopts = '''\n[false-table]\n",
  'testpaths = [\n  "tests"\n[false-table]\n',
  'metadata = { nested = [1, 2}\n',
  'addopts = "unterminated\n',
])('complete policy keeps uncertain TOML discoverable without claiming complete text: %s', async value => {
  const text = '[tool.pytest.ini_options]\n' + value;
  const f = await fixture({ 'pyproject.toml': text });
  const result = (await collectRepositoryValidationSnapshot(f.snapshot, f.reader, declarationScope, undefined, completePolicy))!;
  const groups = JSON.parse(result.display.slice(result.display.indexOf('\n[') + 1));
  expect(groups[0].sections).toEqual([expect.objectContaining({ startLine: 1, endLine: text.split('\n').length, indexedOnly: true })]);
  expect(groups[0].sections[0]).not.toHaveProperty('text');
  expect(result.sources).toEqual([]);
  expect(result.sectionIndex).toEqual([expect.objectContaining({ path: 'pyproject.toml', startLine: 1, endLine: text.split('\n').length })]);
});
