import { EXECUTION_MAX_BYTES, EXECUTION_MAX_ENTRIES, EXECUTION_MAX_FILE, EXECUTION_MAX_FILES } from '../../apps/desktop/src/main/execution/limits.js';
import { validateWorkspaceLinks, type LinkTreeEntry } from '../../apps/desktop/src/main/execution/workspace-links.js';

export interface SourceTree {
  truncated: boolean;
  tree: Array<{ path: string; type: string; mode: string; size?: number; target?: string }>;
}

/** Metadata-only rejection preflight. Prepared-image validation remains mandatory. */
export function checkSourceCapacity(tree: SourceTree) {
  const reasons = new Set<string>();
  let files = 0, bytes = 0, largestFile = 0, links = 0, linkTargetBytes = 0, requiresLinkValidation = false;
  const paths = new Set<string>();
  if (tree.truncated) reasons.add('incomplete_tree');
  for (const entry of tree.tree) {
    if (!entry.path || entry.path.startsWith('/') || entry.path.split('/').some(part => !part || part === '.' || part === '..') || paths.has(entry.path)) reasons.add('invalid_tree');
    paths.add(entry.path);
    if (entry.type === 'tree' && entry.mode === '040000') continue;
    if (entry.type === 'blob' && entry.mode === '120000') {
      links++;
      if (!Number.isSafeInteger(entry.size) || entry.size! < 1 || entry.size! > 4096) reasons.add('invalid_link_size');
      else linkTargetBytes += entry.size!;
      if (entry.target === undefined) requiresLinkValidation = true;
      else if (typeof entry.target !== 'string' || Buffer.byteLength(entry.target) !== entry.size) reasons.add('invalid_link_target');
      continue;
    }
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
  if (links && !requiresLinkValidation) {
    try { validateWorkspaceLinks(tree.tree.map(row => ({ path: row.path, kind: row.mode === '120000' ? 'symlink' : row.type === 'tree' ? 'directory' : 'file', ...(row.target !== undefined ? { target: row.target } : {}) })) as LinkTreeEntry[]); }
    catch { reasons.add('invalid_link_target'); }
  }
  return { eligibleForImagePreflight: reasons.size === 0, files, bytes, largestFile, links, linkTargetBytes, requiresLinkValidation, entries: paths.size, reasons: [...reasons] };
}
