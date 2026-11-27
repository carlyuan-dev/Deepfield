import { describe, expect, it } from 'vitest';
import { checkSourceCapacity, type SourceTree } from './source-capacity.js';

const file = (path: string, size = 1) => ({ path, size, mode: '100644', type: 'blob' });
const tree = (entries: SourceTree['tree']): SourceTree => ({ truncated: false, tree: entries });

describe('complete source capacity preflight', () => {
  it('counts tests and documentation toward capacity without selecting task-relevant files', () => {
    const result = checkSourceCapacity(tree(Array.from({ length: 20001 }, (_, i) => file(`tests/test_${i}.py`))));
    expect(result.eligibleForImagePreflight).toBe(false);
    expect(result.reasons).toContain('file_count');
    expect(checkSourceCapacity(tree([file('docs/guide.txt', 64 * 1024 * 1024 + 1)])).reasons).toContain('single_file_bytes');
    expect(checkSourceCapacity(tree(Array.from({ length: 5 }, (_, i) => file(`${i}.txt`, 64 * 1024 * 1024)))).reasons).toContain('total_bytes');
  });

  it('accepts the capacity boundary only as a prerequisite for image validation', () => {
    const result = checkSourceCapacity(tree(Array.from({ length: 4 }, (_, i) => file(`${i}.py`, 64 * 1024 * 1024))));
    expect(result).toMatchObject({ eligibleForImagePreflight: true, files: 4, bytes: 256 * 1024 * 1024, reasons: [] });
  });

  it('rejects incomplete, unknown-size and submodule trees rather than silently dropping entries', () => {
    expect(checkSourceCapacity({ truncated: true, tree: [] }).eligibleForImagePreflight).toBe(false);
    for (const entry of [
      { path: 'file', type: 'blob', mode: '100644' },
      { path: 'module', type: 'commit', mode: '160000' },
    ]) expect(checkSourceCapacity(tree([entry])).eligibleForImagePreflight).toBe(false);
    expect(checkSourceCapacity(tree([file('same'), file('same')])).reasons).toContain('invalid_tree');
  });
});

it('marks raw Git links as requiring target validation and validates concrete links without traversing aliases',()=>{
 const rows=[{path:'src',type:'tree',mode:'040000'},file('src/a.py'),{path:'alias',type:'blob',mode:'120000',size:3}];
 expect(checkSourceCapacity(tree(rows))).toMatchObject({eligibleForImagePreflight:true,links:1,linkTargetBytes:3,requiresLinkValidation:true});
 expect(checkSourceCapacity(tree([...rows.slice(0,2),{...rows[2]!,target:'src'}]))).toMatchObject({eligibleForImagePreflight:true,requiresLinkValidation:false});
 expect(checkSourceCapacity(tree([...rows.slice(0,2),{...rows[2]!,target:'../'}])).eligibleForImagePreflight).toBe(false);
});
