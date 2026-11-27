import { readFile } from 'node:fs/promises';
import { WORKSPACE_POLICY_VERSION, EXECUTION_MAX_BYTES, EXECUTION_MAX_ENTRIES, EXECUTION_MAX_FILE, EXECUTION_MAX_FILES } from '../../apps/desktop/src/main/execution/limits.js';

/** Run the same admission check while building a prepared image, before it is
 * published. A present binary may still lack its architecture's dynamic loader. */
export async function dockerToolchainProbe() {
  const source = await readFile(new URL('../../apps/desktop/native/execution/guest-supervisor.py', import.meta.url), 'utf8');
  const start = source.indexOf('def verify_coding_toolchain('), end = source.indexOf('\ndef execute(', start);
  if (start < 0 || end <= start || source.lastIndexOf('def verify_coding_toolchain(') !== start) throw new Error('docker_toolchain_probe_missing');
  const controller = await readFile(new URL('./docker-controller.py', import.meta.url), 'utf8');
  const paths = controller.match(/^DOCKER_COMMAND_PATH = .+$/gm);
  if (paths?.length !== 1) throw new Error('docker_toolchain_path_missing');
  return `import json, re, shutil, subprocess\n${paths[0]}\n${source.slice(start, end)}\nprint(json.dumps(verify_coding_toolchain(path=DOCKER_COMMAND_PATH, shell='/bin/bash')))\n`;
}

/** Reuse production file, paging, object and transaction code verbatim except
 * for the benchmark's read-only Git mount, which is never workspace content. */
export async function dockerController() {
  const source = await readFile(new URL('../../apps/desktop/native/execution/guest-supervisor.py', import.meta.url), 'utf8');
  function between(start: string, end: string) {
    const left = source.indexOf(start), right = source.indexOf(end, left);
    if (left < 0 || right <= left || source.lastIndexOf(start) !== left) throw new Error('docker_production_file_operations_missing');
    return source.slice(left, right);
  }
  let operations = between('def checked_path(', '\ndef interactive(');
  const replace = (needle: string, replacement: string) => {
    if (!operations.includes(needle) || operations.indexOf(needle) !== operations.lastIndexOf(needle)) throw new Error('docker_production_file_operations_changed');
    operations = operations.replace(needle, replacement);
  };
  replace("    parts = value.split('/')\n    if len(parts) > 128", "    parts = value.split('/')\n    if '.git' in parts:\n        raise ValueError('invalid_path')\n    if len(parts) > 128");
  for (const line of ['        for name in sorted(dirs + names):', '        for name in dirs + files:'])
    replace(line, "        if Path(directory) == WORK and '.git' in dirs:\n            dirs.remove('.git')\n" + line);
  replace('    for child in WORK.iterdir():', "    for child in WORK.iterdir():\n        if child.name == '.git':\n            continue");
  const transfers = between('# Source bodies are streamed independently', '\ndef emit_export_manifest(');
  const toolchain = between('def verify_coding_toolchain(', '\ndef execute(');
  return `${between('import base64\n', 'LEGACY_TEXT_BYTES =')}\nLEGACY_TEXT_BYTES=1024*1024\nLEGACY_WORKSPACE_BYTES=8*1024*1024\nPAGE_BYTES=50*1024\nPAGE_FILE_BYTES=64*1024*1024\nSEARCH_PAGE_BYTES=4*1024*1024\nWORKSPACE_POLICY_VERSION=${WORKSPACE_POLICY_VERSION}\nMAX_BYTES=${EXECUTION_MAX_BYTES}\nMAX_FILE=${EXECUTION_MAX_FILE}\nMAX_FILES=${EXECUTION_MAX_FILES}\nMAX_ENTRIES=${EXECUTION_MAX_ENTRIES}\nMAX_OPERATION_FRAME=32*1024*1024\nWORK=Path('/volume/work')\nidentity={}\ndef emit(kind, **values):\n    print(json.dumps(dict(identity,kind=kind,**values),separators=(',',':')),flush=True)\n${toolchain}\n${operations}\n${transfers}\nOBJECTS=Path('/volume/objects')\nTRANSACTIONS=Path('/volume/transactions')\n${await readFile(new URL('./docker-controller.py', import.meta.url), 'utf8')}`;
}
