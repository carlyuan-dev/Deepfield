import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { contentPage, TEXT_PAGE_BYTES } from './file-content.js';

test('pages preserve UTF-8 boundaries and detect changes beyond the displayed page', async () => {
  const root = await mkdtemp(join(tmpdir(), 'file-pages-'));
  try {
    const path = join(root, 'large.txt'), body = '汉🙂'.repeat(170000) + '\nFINAL_MARKER';
    const identity = { bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex') };
    await writeFile(path, body);
    const texts: string[] = []; let offset = 0;
    for (;;) {
      const page = await contentPage(path, identity, offset);
      expect(page.binary).toBe(false); expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(TEXT_PAGE_BYTES);
      texts.push(page.text);
      if (page.nextOffset === undefined) break;
      expect(page.nextOffset).toBeGreaterThan(offset); offset = page.nextOffset;
    }
    expect(texts.join('')).toBe(body);
    await writeFile(path, body.slice(0, -1) + 'X');
    await expect(contentPage(path, identity)).rejects.toThrow('candidate_changed');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a binary byte past the first page is still classified and never rendered as text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'binary-pages-'));
  try {
    const path = join(root, 'resource'), body = Buffer.concat([Buffer.alloc(TEXT_PAGE_BYTES + 100, 65), Buffer.from([0])]);
    await writeFile(path, body);
    expect(await contentPage(path, { bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') })).toMatchObject({ binary: true, text: '' });
  } finally { await rm(root, { recursive: true, force: true }); }
});
