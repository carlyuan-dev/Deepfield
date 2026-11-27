import { constants } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { createWorkspaceBudget } from './workspace-content-store.js';

/** Small host-owned records share the same task-group quota as file content. */
export async function writeWorkspaceMetadata(group: string, path: string, value: unknown) {
  const text = JSON.stringify(value);
  const budget = createWorkspaceBudget(group);
  const release = await budget.reserve(Buffer.byteLength(text));
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await budget.mutate(() => open(temporary, 'wx', 0o600));
    try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
    await budget.mutate(async () => {
      await rename(temporary, path);
      const directory = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { await directory.sync(); } finally { await directory.close(); }
    });
  } finally {
    await budget.mutate(() => rm(temporary, { force: true }));
    release();
  }
}
