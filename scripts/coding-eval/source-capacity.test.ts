import { describe, expect, it } from 'vitest';
import { checkSourceCapacity, type SourceTree } from './source-capacity.js';

const file = (path: string, size = 1) => ({ path, size, mode: '100644', type: 'blob' });
const tree = (entries: SourceTree['tree']): SourceTree => ({ truncated: false, tree: entries });

describe('complete source capacity preflight', () => {
  it('counts tests and documentation toward capacity without selecting task-relevant files', () => {
    const result = checkSourceCapacity(tree(Array.from({ length: 1001 }, (_, i) => file(`tests/test_${i}.py`))));
    expect(result.eligibleForImagePreflight).toBe(false);
    expect(result.reasons).toContain('file_count');
    expect(checkSourceCapacity(tree([file('docs/guide.txt', 1024 * 1024 + 1)])).reasons).toContain('single_file_bytes');
    expect(checkSourceCapacity(tree(Array.from({ length: 9 }, (_, i) => file(`${i}.txt`, 1024 * 1024)))).reasons).toContain('total_bytes');
  });

  it('accepts the capacity boundary only as a prerequisite for image validation', () => {
    const result = checkSourceCapacity(tree(Array.from({ length: 8 }, (_, i) => file(`${i}.py`, 1024 * 1024))));
    expect(result).toMatchObject({ eligibleForImagePreflight: true, files: 8, bytes: 8 * 1024 * 1024, reasons: [] });
  });

  it('rejects incomplete, unknown-size, linked and submodule trees rather than silently dropping entries', () => {
    expect(checkSourceCapacity({ truncated: true, tree: [] }).eligibleForImagePreflight).toBe(false);
    for (const entry of [
      { path: 'file', type: 'blob', mode: '100644' },
      { ...file('link'), mode: '120000' },
      { path: 'module', type: 'commit', mode: '160000' },
    ]) expect(checkSourceCapacity(tree([entry])).eligibleForImagePreflight).toBe(false);
    expect(checkSourceCapacity(tree([file('same'), file('same')])).reasons).toContain('invalid_tree');
  });
});
