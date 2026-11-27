import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from 'vitest';
import { receivePreparedSource } from './prepare-image-stream.js';

function stream(error?: 'offset' | 'truncated') {
  const content = Buffer.alloc(65537, 173), sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  const files = Array.from({ length: 300 }, (_, index) => ({ path: `file-${String(index).padStart(3, '0')}`, bytes: 0, sha256: sha(Buffer.alloc(0)), mode: 0o100644 }));
  files.push({ path: 'resource.bin', bytes: content.length, sha256: sha(content), mode: 0o100755 });
  const directories = [{ path: 'empty', mode: 0o750 }];
  const frames: Record<string, unknown>[] = [
    { kind: 'prepareBegin', version: 2, count: files.length, directoryCount: 1, totalBytes: content.length, manifestBytes: Buffer.byteLength(JSON.stringify({ files, directories })) },
    { kind: 'prepareManifest', offset: 0, files: files.slice(0, 256) }, { kind: 'prepareManifest', offset: 256, files: files.slice(256) },
    { kind: 'prepareDirectories', offset: 0, directories }, { kind: 'prepareManifestEnd' },
    ...files.slice(0, -1).map((_, index) => ({ kind: 'prepareFileEnd', index, bytes: 0 })),
    { kind: 'prepareData', index: 300, offset: error === 'offset' ? 1 : 0, data: content.subarray(0, 65536).toString('base64') },
  ];
  if (error !== 'truncated') frames.push({ kind: 'prepareData', index: 300, offset: 65536, data: content.subarray(65536).toString('base64') }, { kind: 'prepareFileEnd', index: 300, bytes: content.length }, { kind: 'prepareEnd' });
  const iterator = frames[Symbol.iterator]();
  return { content, channel: { async send() {}, async next() { const row = iterator.next(); if (row.done) throw new Error('unexpected_eof'); return row.value; } } };
}

test('prepared source pages preserve exact binary bytes, empty directory and executable metadata', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'prepared-stream-'));
  try {
    const { channel, content } = stream(), result = await receivePreparedSource(channel, storage);
    expect(result.files).toHaveLength(301); expect(result.files.at(-1)?.mode).toBe(0o100755);
    expect(result.directories).toEqual(['empty']); expect(result.directoryModes).toEqual({ empty: 0o750 });
    expect(await readFile(join(result.received.storagePath, '300'))).toEqual(content);
  } finally { await rm(storage, { recursive: true, force: true }); }
});

test.each(['offset', 'truncated'] as const)('a %s source stream leaves no accepted artifact', async error => {
  const storage = await mkdtemp(join(tmpdir(), 'prepared-stream-invalid-'));
  try {
    await expect(receivePreparedSource(stream(error).channel, storage)).rejects.toThrow();
    expect(await readdir(storage)).toEqual([]);
  } finally { await rm(storage, { recursive: true, force: true }); }
});

test.each([null, -1, 0.5, 30001])('rejects an invalid explicit link count %s before receiving content', async linkCount => {
  const storage=await mkdtemp(join(tmpdir(),'prepared-links-invalid-count-'));
  const files:unknown[]=[],directories=[{path:'empty',mode:0o755}],links:unknown[]=[];
  const frames=[{kind:'prepareBegin',version:2,count:0,directoryCount:1,linkCount,totalBytes:0,manifestBytes:Buffer.byteLength(JSON.stringify({files,directories,links}))},
    {kind:'prepareDirectories',offset:0,directories},{kind:'prepareManifestEnd'},{kind:'prepareEnd'}][Symbol.iterator]();
  try {
    await expect(receivePreparedSource({async send(){},async next(){return frames.next().value!;}},storage)).rejects.toThrow('coding_eval_source_protocol');
    expect(await readdir(storage)).toEqual([]);
  } finally {await rm(storage,{recursive:true,force:true});}
});
