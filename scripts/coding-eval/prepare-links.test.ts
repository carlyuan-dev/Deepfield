import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { boundedCommand } from './bounded-command.js';
import { receivePreparedSource } from './prepare-image-stream.js';
import { materialize } from './extract-patch.js';
import { checkPreparedPaths, sourceDigest, type PreparedCodingImage } from './prepare-image.js';
import { validateMiniSubmission } from './mini-patch.js';
import { prepareWorkspaceSnapshot } from '../../apps/desktop/src/main/coding/workspace-snapshot.js';
const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function fixture(target='real/main.py'){
 const root=await realpath(await mkdtemp(join(tmpdir(),'prepare-links-')));roots.push(root);
 const source=join(root,'original');await mkdir(source);await mkdir(join(source,'real'));await mkdir(join(source,'empty'));
 await writeFile(join(source,'real/main.py'),'answer = 1\n');
 await symlink(target,join(source,'entry.py'));await symlink('real',join(source,'alias'));await symlink('empty',join(source,'empty-alias'));
 const env={GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_ATTR_NOSYSTEM:'1'};
 const git=(args:string[])=>boundedCommand('git',['-C',source,'-c','core.hooksPath=/dev/null',...args],{env});
 await git(['init','--template=/dev/null']);await git(['add','--all','--force']);await git(['-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','-m','baseline']);
 const base=(await git(['rev-parse','HEAD'])).toString().trim();
 const code=(await readFile(new URL('./prepare-image.py',import.meta.url),'utf8')).replace("root = Path('/testbed')",'root = Path(sys.argv[2])');
 const run=async(action='export')=>boundedCommand('python3',['-I','-S','-c',code,JSON.stringify({baseCommit:base,maxFiles:20000,maxEntries:30000,maxBytes:256*1024*1024,maxFileBytes:64*1024*1024,action}),source]);
 return {root,source,base,run,git};
}
const channel=(data:Buffer)=>{const rows=data.toString().trim().split('\n').map(row=>JSON.parse(row))[Symbol.iterator]();return{async send(){},async next(){const row=rows.next();if(row.done)throw new Error('eof');return row.value;}};};
it('prepares complete baseline links through the real Python stream, snapshot and mini target patch',async()=>{
 const f=await fixture(),storage=join(f.root,'received');await mkdir(storage);
 const result=await receivePreparedSource(channel(await f.run()),storage);
 expect(result.files.map(row=>row.path)).toEqual(['real/main.py']);
 expect(result.links).toEqual([{path:'alias',target:'real'},{path:'empty-alias',target:'empty'},{path:'entry.py',target:'real/main.py'}]);
 await checkPreparedPaths(result.files,result.directories,undefined,result.links);
 const source=join(f.root,'prepared');
 await materialize(source,result.files,async function*(file){yield await readFile(join(result.received.storagePath,String(result.files.indexOf(file))));},result.links,result.directories);
 expect(await readlink(join(source,'alias'))).toBe('real');
 const coding=join(f.root,'coding');await mkdir(coding);
 const snapshot=await prepareWorkspaceSnapshot({source,storage:coding,forbiddenRoots:[]});
 expect(snapshot.files.map(row=>row.path)).toEqual(['real/main.py']);
 expect(snapshot.links?.slice().sort((a,b)=>a.path.localeCompare(b.path))).toEqual(result.links);
 const prepared:PreparedCodingImage={version:1,originalImageId:'fixture',agentImageId:'fixture',agentImageTag:'fixture',platform:'linux/amd64',baseCommit:f.base,storagePath:f.root,sourceDirectory:source,files:result.files,directories:result.directories,links:result.links,sourceDigest:sourceDigest(result.files,result.links)};
 await writeFile(join(f.root,'prepared.json'),JSON.stringify(prepared));
 const patch=Buffer.from('diff --git a/real/main.py b/real/main.py\n--- a/real/main.py\n+++ b/real/main.py\n@@ -1 +1 @@\n-answer = 1\n+answer = 42\n');
 expect(await validateMiniSubmission(patch,prepared,f.root)).toMatchObject({changedPaths:['real/main.py']});
 await f.run('sanitize');
 expect((await f.git(['rev-list','--all','--count'])).toString().trim()).toBe('1');
 expect((await f.git(['ls-tree','HEAD','entry.py'])).toString()).toMatch(/^120000 blob /);
 expect(await readlink(join(f.source,'entry.py'))).toBe('real/main.py');
});
it('rejects a checkout link whose target bytes no longer match its frozen Git blob',async()=>{
 const f=await fixture();await unlink(join(f.source,'entry.py'));await symlink('alias/main.py',join(f.source,'entry.py'));
 await expect(f.run()).rejects.toThrow('coding_eval_command_failed');
});
it.each(['/etc/passwd','../outside','missing','entry.py','.git/config'])('rejects concrete unsafe baseline link %s before accepting streamed objects',async target=>{
 const f=await fixture(target),storage=join(f.root,'received');await mkdir(storage);
 await expect(receivePreparedSource(channel(await f.run()),storage)).rejects.toThrow('coding_eval_source_protocol');
});
it('retains legacy no-link digests and binds link targets into new source identities',()=>{
 const files=[{path:'main.py',mode:0o100644,bytes:0,sha256:createHash('sha256').update('').digest('hex')}];
 expect(sourceDigest(files,[])).toBe(createHash('sha256').update(JSON.stringify(files)).digest('hex'));
 expect(sourceDigest(files,[{path:'entry.py',target:'main.py'}])).not.toBe(sourceDigest(files));
 expect(sourceDigest(files,[{path:'entry.py',target:'main.py'}])).not.toBe(sourceDigest(files,[{path:'entry.py',target:'other.py'}]));
});
