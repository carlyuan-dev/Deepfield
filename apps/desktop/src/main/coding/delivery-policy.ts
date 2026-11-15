import { snapshotOmission } from './public-source-resource.js';

const runtimeCacheDirectories = new Set(['.pytest_cache', '.mypy_cache', '.ruff_cache', '__pycache__']);
export type DeliveryExclusion = 'protected' | 'generated_cache';

/** Classify host-observed paths against the complete baseline. Ignore rules and
 * model edit lists never decide delivery. Existing files retain their contract. */
export function deliveryExclusion(path: string, existedInBaseline: boolean): DeliveryExclusion | undefined {
  const parts = path.split('/');
  if (parts.some(part => snapshotOmission(part))) return 'protected';
  if (!existedInBaseline && parts.slice(0, -1).some(part => runtimeCacheDirectories.has(part))) return 'generated_cache';
  return undefined;
}
