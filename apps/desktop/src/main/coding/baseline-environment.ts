import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { InteractiveSessionOptions } from '../execution/interactive-session.js';
import { WORKSPACE_POLICY_VERSION } from '../execution/limits.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
/** Hash installed bytes, never a path or mutable image label. The helper itself
 * validates these fixed OCI manifests under its shared runtime lock. */
export async function nativeBaselineEnvironment(runtime: Pick<InteractiveSessionOptions, 'executable' | 'kernel' | 'supervisor'>) {
  const hashes = await Promise.all([runtime.executable, runtime.kernel, runtime.supervisor].map(async path => {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (!before.isFile() || before.size > 256 * 1024 ** 2) throw Error('execution_environment_invalid');
      const hash = createHash('sha256'), buffer = Buffer.alloc(256 * 1024); let total = 0;
      for (;;) { const { bytesRead } = await file.read(buffer); if (!bytesRead) break; total += bytesRead; if (total > before.size) throw Error('execution_environment_changed'); hash.update(buffer.subarray(0, bytesRead)); }
      const after = await file.stat();
      if (total !== before.size || before.ino !== after.ino || before.dev !== after.dev || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw Error('execution_environment_changed');
      return hash.digest('hex');
    } finally { await file.close(); }
  }));
  return digest(JSON.stringify({ backend: 'native', workspacePolicy: WORKSPACE_POLICY_VERSION, components: hashes,
    runtime: 'sha256:2be3efe0de144489e9e1837c363e1015aca05d9a7b8bffbedc9c6a0be4aebdb9',
    init: 'sha256:9a96afedb91d48be2b089c97664045acd8832fbe6ccac336876fa93ff58cd7fe' }));
}
export function baselineEnvironment(backend: string, request: InteractiveSessionOptions['request']) {
  if (!/^[a-f0-9]{64}$/.test(backend)) throw Error('execution_environment_unavailable');
  return digest(JSON.stringify({ backend, python: request.pythonDependencies ?? null, node: request.nodeDependencies ?? null }));
}
