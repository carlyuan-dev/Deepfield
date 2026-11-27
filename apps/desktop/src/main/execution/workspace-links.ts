import { snapshotOmission } from './workspace-path-policy.js';

export interface LinkTreeEntry { path: string; kind: 'file' | 'directory' | 'symlink'; target?: string }

/** Resolve components in filesystem order: normalizing `alias/..` first is unsafe.
 * The inventory contains only admitted real paths; aliases never own children. */
export function resolveWorkspaceLink(entries: ReadonlyMap<string, LinkTreeEntry>, path: string): string {
  const fail = (): never => { throw new Error('workspace_link_invalid'); };
  let pending = path.split('/'), resolved: string[] = [], hops = 0;
  while (pending.length) {
    const part = pending.shift()!;
    if (part === '.') continue;
    if (part === '..') { if (!resolved.length) return fail(); resolved.pop(); continue; }
    if (!part || snapshotOmission(part)) return fail();
    const name = [...resolved, part].join('/');
    const row = entries.get(name);
    if (!row) return fail();
    if (row.kind === 'symlink') {
      if (++hops > 40 || typeof row.target !== 'string' || !row.target || Buffer.byteLength(row.target) > 4096 ||
        row.target.startsWith('/') || /[\\\x00-\x1f\x7f:]/u.test(row.target)) return fail();
      const parts = row.target.split('/');
      if (parts.length > 128 || parts.some(p => !p || Buffer.byteLength(p) > 255)) return fail();
      pending = [...parts, ...pending];
    } else {
      if (pending.length && row.kind !== 'directory') return fail();
      resolved.push(part);
    }
  }
  // Root aliases introduce cycles for recursive consumers; first version admits
  // only a real file or a non-root directory as the final target.
  if (!resolved.length) return fail();
  return resolved.join('/');
}

export function validateWorkspaceLinks(entries: readonly LinkTreeEntry[]): void {
  const tree = new Map(entries.map(row => [row.path, row]));
  const graph = new Map<string, Set<string>>([['', new Set()]]);
  for (const row of entries) if (row.kind === 'directory') graph.set(row.path, new Set());
  const parent = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  for (const row of entries) {
    if (row.kind === 'directory') graph.get(parent(row.path))?.add(row.path);
    if (row.kind === 'symlink') {
      const target = resolveWorkspaceLink(tree, row.path);
      if (tree.get(target)?.kind === 'directory') graph.get(parent(row.path))?.add(target);
    }
  }
  // Directory aliases can form recursive traversal cycles without ELOOP in
  // resolving a single pathname. Kahn's algorithm also bounds deep trees.
  const degrees = new Map([...graph.keys()].map(path => [path, 0]));
  for (const children of graph.values()) for (const child of children) degrees.set(child, degrees.get(child)! + 1);
  const queue = [...degrees].filter(([, count]) => count === 0).map(([path]) => path);
  for (let index = 0; index < queue.length; index++) for (const child of graph.get(queue[index]!)!) {
    degrees.set(child, degrees.get(child)! - 1); if (degrees.get(child) === 0) queue.push(child);
  }
  if (queue.length !== graph.size) throw new Error('workspace_link_invalid');
}

/** Links are baseline structure, not candidate changes. */
export function assertWorkspaceLinksUnchanged(base: readonly LinkTreeEntry[], next: readonly LinkTreeEntry[]): void {
  const inventory = (rows: readonly LinkTreeEntry[]) => JSON.stringify(rows.filter(row => row.kind === 'symlink')
    .map(row => [row.path, row.target]).sort((a, b) => a[0]!.localeCompare(b[0]!)));
  if (inventory(base) !== inventory(next)) throw new Error('workspace_links_changed');
  validateWorkspaceLinks(next);
}
