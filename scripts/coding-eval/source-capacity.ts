import { EXECUTION_MAX_BYTES, EXECUTION_MAX_ENTRIES, EXECUTION_MAX_FILE, EXECUTION_MAX_FILES } from '../../apps/desktop/src/main/execution/limits.js';

export interface SourceTree {
  truncated: boolean;
  tree: Array<{ path: string; type: string; mode: string; size?: number }>;
}

/** Metadata-only rejection preflight. Prepared-image validation remains mandatory. */
export function checkSourceCapacity(tree: SourceTree) {
  const reasons = new Set<string>();
  let files = 0, bytes = 0, largestFile = 0;
  const paths = new Set<string>();
  if (tree.truncated) reasons.add('incomplete_tree');
  for (const entry of tree.tree) {
    if (!entry.path || entry.path.startsWith('/') || entry.path.split('/').some(part => !part || part === '.' || part === '..') || paths.has(entry.path)) reasons.add('invalid_tree');
    paths.add(entry.path);
    if (entry.type === 'tree' && entry.mode === '040000') continue;
    if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) {
      reasons.add('unsupported_source_entry');
      continue;
    }
    if (!Number.isSafeInteger(entry.size) || entry.size! < 0) { reasons.add('missing_file_size'); continue; }
    files += 1;
    bytes += entry.size!;
    largestFile = Math.max(largestFile, entry.size!);
  }
  if (files > EXECUTION_MAX_FILES) reasons.add('file_count');
  if (bytes > EXECUTION_MAX_BYTES) reasons.add('total_bytes');
  if (largestFile > EXECUTION_MAX_FILE) reasons.add('single_file_bytes');
  if (paths.size > EXECUTION_MAX_ENTRIES) reasons.add('path_count');
  return { eligibleForImagePreflight: reasons.size === 0, files, bytes, largestFile, entries: paths.size, reasons: [...reasons] };
}
