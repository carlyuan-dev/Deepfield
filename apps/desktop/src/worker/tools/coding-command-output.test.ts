import { describe, expect, it } from 'vitest';
import { CommandOutputStore } from './coding-command-output.js';

const receipt = (output: string) => ({ status: 'failed' as const, exitCode: 7, timedOut: false, truncated: true, output });
describe('recorded command output', () => {
  it('retrieves a middle diagnostic in Unicode pages without changing execution facts', () => {
    const store = new CommandOutputStore();
    const original = receipt('🙂'.repeat(12000) + 'ASSERT needle α\r\n' + '尾'.repeat(12000));
    const id = store.put(original);
    const found = store.read(id, 0, 12, 'ASSERT');
    expect(found).toMatchObject({ outputId: id, recorded: true, status: 'failed', exitCode: 7, timedOut: false, truncated: true,
      startCharacter: 12000, endCharacter: 12012, matched: true, output: 'ASSERT needl' });
    let collected = '', offset = 0;
    while (true) { const page = store.read(id, offset, 3999); collected += page.output; if (page.nextOffset === undefined) break; offset = page.nextOffset; }
    expect(collected).toBe(original.output);
    expect(store.read(id, 0, 10, 'absent')).toMatchObject({ matched: false, output: '', truncated: true });
  });
  it('isolates stores and expires evicted and released references', () => {
    const store = new CommandOutputStore({ maxBytes: 12, maxEntries: 2 });
    const first = store.put(receipt('abcdef')), second = store.put(receipt('ghijkl'));
    expect(() => new CommandOutputStore().read(first)).toThrow(/unavailable/);
    const third = store.put(receipt('uvwxyz'));
    expect(() => store.read(first)).toThrow(/unavailable/);
    expect(store.read(second).output).toBe('ghijkl');
    expect(() => store.put(receipt('x'.repeat(13)))).toThrow();
    expect(store.read(third).output).toBe('uvwxyz');
    store.close();
    expect(() => store.read(third)).toThrow(/unavailable/);
    expect(() => store.put(receipt('late'))).toThrow(/unavailable/);
    const limited = new CommandOutputStore({ maxEntries: 1 });
    const old = limited.put(receipt('a')); limited.put(receipt('b'));
    expect(() => limited.read(old)).toThrow(/unavailable/);
  });
  it('validates ranges and keeps a retained snapshot independent of later mutations', () => {
    const store = new CommandOutputStore(), value = { ...receipt('abc'), workspacePaths: { workingDirectory: '/workspace', sameCopyPaths: ['/workspace', '/alias'] } };
    const id = store.put(value); value.output = 'changed';
    expect(store.read(id).output).toBe('abc');
    value.workspacePaths.sameCopyPaths.push('/late');
    const page = store.read(id);
    expect(page.workspacePaths).toEqual({ workingDirectory: '/workspace', sameCopyPaths: ['/workspace', '/alias'] });
    page.workspacePaths!.sameCopyPaths.push('/later');
    expect(store.read(id).workspacePaths!.sameCopyPaths).toEqual(['/workspace', '/alias']);
    for (const offset of [-1, 1.5, 4, Infinity]) expect(() => store.read(id, offset)).toThrow();
    for (const limit of [0, 10001, 1.5]) expect(() => store.read(id, 0, limit)).toThrow();
    expect(() => store.read(id, 0, 1, '')).toThrow();
    expect(store.read(id, 3).output).toBe('');
  });
});
