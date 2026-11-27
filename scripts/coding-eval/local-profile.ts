/** Local calibration only: reuse the authorized desktop profile without writing
 * decrypted credentials to files, command arguments, or evaluation output. */
import { createHash } from 'node:crypto';
import { cp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import type { LlmRuntimeSnapshot } from '@deepfield/contracts';
import { ProfileStore } from '../../apps/desktop/src/main/profile-store.js';
import { createElectronUserData, cleanupElectronUserData, launchElectronE2E } from '../../tests/e2e/electron-launch.js';

export async function loadLocalEvaluationProfile(profileRoot: string, executablePath: string, selection?: { profileId: string; modelId?: string }): Promise<LlmRuntimeSnapshot> {
  const directory = createElectronUserData();
  let app: ElectronApplication | undefined;
  const secrets = new Map<string, string>();
  try {
    // The launch uses an isolated directory and the Fake Agent; it is only
    // needed for the same macOS safeStorage identity as the desktop app.
    for (const name of ['settings.json', 'secrets.json']) await cp(join(profileRoot, name), join(directory, name));
    const encoded: unknown = JSON.parse(await readFile(join(directory, 'secrets.json'), 'utf8'));
    if (!encoded || typeof encoded !== 'object' || Array.isArray(encoded)
      || Object.values(encoded).some(value => typeof value !== 'string')) throw new Error('coding_eval_secret_document_invalid');
    app = (await launchElectronE2E({ userDataDir: directory, mode: 'fake', executablePath })).app;
    const decoded = await app.evaluate(({ safeStorage }, values) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('coding_eval_encryption_unavailable');
      return Object.entries(values).map(([key, value]) => [key, safeStorage.decryptString(Buffer.from(value, 'base64'))] as const);
    }, encoded as Record<string, string>);
    for (const [key, value] of decoded) secrets.set(key, value);
    const store = new ProfileStore(join(directory, 'settings.json'), {
      has: key => secrets.has(key), get: key => secrets.get(key),
      set: (key, value) => { secrets.set(key, value); }, delete: key => { secrets.delete(key); },
    });
    await store.initialize();
    if (selection) {
      // Activation changes only the disposable copy, preserving the stored revision.
      await store.activateLlmProfile(selection.profileId);
      const selected = await store.resolveActiveLlm();
      if (!selection.modelId || selection.modelId === selected.modelId) return selected;
      const { apiKey: _secret, ...identity } = selected;
      return { ...selected, modelId: selection.modelId, configRevisionId: `eval-${createHash('sha256').update(JSON.stringify({ ...identity, modelId: selection.modelId })).digest('hex')}` };
    }
    return await store.resolveActiveLlm();
  } finally {
    secrets.clear();
    try { await app?.close(); }
    finally { cleanupElectronUserData(directory); }
  }
}
