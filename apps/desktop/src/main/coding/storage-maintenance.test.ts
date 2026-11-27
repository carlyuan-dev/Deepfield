import { mkdir, mkdtemp, writeFile, rm, stat, symlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { pruneStoppedCodingScratch, pruneStoppedExecutionScratch } from './storage-maintenance.js';
it('cleans only old, stopped failed tasks; preserves candidates, unknown state and linked paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coding-prune-'));
  try {
    const now = Date.now();
    for (const [id, status, stop, candidate] of [['a','failed','stopped',false],['b','cancelled','stopped',true],['c','failed','unknown',false],['d','completed','stopped',false]] as const) {
      const dir = join(root, id.repeat(36)); await mkdir(dir); await writeFile(join(dir,'manifest.json'), JSON.stringify({createdAt: new Date(now-8*86400000).toISOString()}));
      await writeFile(join(dir,'execution-result.json'),JSON.stringify({status,stop}));
      if(candidate) await writeFile(join(dir,'candidate-owner.json'),'{}');
    }
    const external = await mkdtemp(join(tmpdir(),'coding-preserve-'));
    try {
      await symlink(external,join(root,'e'.repeat(36)));
      await pruneStoppedCodingScratch(root,now);
      await expect(stat(join(root,'a'.repeat(36)))).rejects.toMatchObject({code:'ENOENT'});
      for(const id of ['b','c','d']) expect((await stat(join(root,id.repeat(36)))).isDirectory()).toBe(true);
      expect((await stat(external)).isDirectory()).toBe(true);
    } finally { await rm(external,{recursive:true,force:true}); }
  } finally { await rm(root,{recursive:true,force:true}); }
});

it('expires stopped failure transport logs while retaining frozen and unknown executions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'execution-prune-'));
  try {
    for (const [name,stop,candidate] of [['failed','stopped',false],['unknown','unknown',false],['frozen','stopped',true]] as const) {
      const path=join(root,`execution-${name}`);await mkdir(path);
      const receipt=join(path,'receipt.json');
      await writeFile(receipt,JSON.stringify({status:'failed',stop,...(candidate?{candidate:'frozen'}:{})}));
      await utimes(receipt,new Date(0),new Date(0));
    }
    await pruneStoppedExecutionScratch(root);
    await expect(stat(join(root,'execution-failed'))).rejects.toMatchObject({code:'ENOENT'});
    expect((await stat(join(root,'execution-unknown'))).isDirectory()).toBe(true);
    expect((await stat(join(root,'execution-frozen'))).isDirectory()).toBe(true);
  }finally {await rm(root,{recursive:true,force:true});}
});


it('retains old failed roots while any durable content owner remains', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coding-owner-prune-'));
  const now = Date.now(), group = join(root, 'a'.repeat(36));
  try {
    await mkdir(join(group, 'workspace-content/references'), { recursive: true });
    await writeFile(join(group, 'manifest.json'), JSON.stringify({ createdAt: new Date(now - 8 * 86400000).toISOString() }));
    await writeFile(join(group, 'execution-result.json'), JSON.stringify({ status: 'cancelled', stop: 'stopped' }));
    const pin = join(group, 'workspace-content/references/unknown-child.json');
    await writeFile(pin, JSON.stringify({ owner: { kind: 'session', id: 'child', generation: 'unknown' } }));
    await pruneStoppedCodingScratch(root, now);
    expect((await stat(group)).isDirectory()).toBe(true);
    await rm(pin); await pruneStoppedCodingScratch(root, now);
    await expect(stat(group)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});
