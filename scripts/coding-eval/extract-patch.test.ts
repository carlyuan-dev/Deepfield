import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { prepareWorkspaceSnapshot } from '../../apps/desktop/src/main/coding/workspace-snapshot.js';
import { buildCodingChangeSet } from '../../apps/desktop/src/main/coding/change-set.js';
import { candidateView, loadCodingCandidates, saveCodingCandidate } from '../../apps/desktop/src/main/coding/candidate-store.js';
import { receiveArtifact } from '../../apps/desktop/src/main/execution/receive-artifact.js';
import { freezeGuestExport } from '../../apps/desktop/src/main/execution/guest-export.js';
import type { InteractiveTerminal } from '../../apps/desktop/src/main/execution/interactive-session.js';
import { sourceDigest, type PreparedCodingImage } from './prepare-image.js';
import type { CodingEvaluationResult } from './runner.js';
import { extractModelPatch } from './extract-patch.js';
const roots:string[]=[];
afterEach(async()=>{
  async function unlock(path:string){const info=await lstat(path);if(info.isDirectory()){await chmod(path,0o700);for(const entry of await readdir(path))await unlock(join(path,entry));}}
  for(const root of roots.splice(0)){await unlock(root);await rm(root,{recursive:true,force:true});}
});
async function fixture(changed=true){
  const root=await realpath(await mkdtemp(join(tmpdir(),'extract-cache-')));roots.push(root);
  const source=join(root,'source'),coding=join(root,'coding'),executions=join(root,'executions'),executionRoot=join(executions,'run');
  for(const path of [source,coding,executions,executionRoot])await mkdir(path);
  const before=new Map([['.gitignore','tests/\nsrc/\n'],['src/main.py','answer = 1\n'],['tests/test_main.py','assert answer == 1\n'],['.pytest_cache/existing.txt','baseline\n']]);
  for(const [path,text]of before){await mkdir(join(source,path,'..'),{recursive:true});await writeFile(join(source,path),text);}
  const snapshot=await prepareWorkspaceSnapshot({source,storage:coding,forbiddenRoots:[]});
  const files=snapshot.files.map(file=>({...file,mode:0o100644}));
  const prepared:PreparedCodingImage={version:1,originalImageId:'original',agentImageId:'prepared',agentImageTag:'prepared',platform:'linux/amd64',baseCommit:'1'.repeat(40),sourceDirectory:source,storagePath:root,files,directories:snapshot.directories,sourceDigest:sourceDigest(files)};
  await writeFile(join(root,'prepared.json'),JSON.stringify(prepared));
  const after=changed?new Map([...before,['src/main.py','answer = 42\n'],['tests/test_main.py','assert answer == 42\n'],['.pytest_cache/existing.txt','updated baseline\n'],['.pytest_cache/v/cache/nodeids','["test_main"]\n'],['src/__pycache__/main.pyc','\0cache']]):before;
  const entries=[...after];
  const received=await receiveArtifact({storage:executionRoot,manifest:entries.map(([path,text])=>({path,type:'file',bytes:Buffer.byteLength(text),sha256:createHash('sha256').update(text).digest('hex')})),limits:{files:1000,bytes:8*1024*1024,fileBytes:1024*1024,entries:8192},read:async function*(index){yield Buffer.from(entries[index]![1]);}});
  const runId=randomUUID(),generation=randomUUID();
  const artifact=await freezeGuestExport({...received,runId,generation,commands:[]},async()=>({runId,generation,state:'stopped'}));
  const terminal:InteractiveTerminal={runId,generation,status:'completed',stop:'stopped',storagePath:executionRoot,artifact};
  await writeFile(join(snapshot.storagePath,'execution-result.json'),JSON.stringify(terminal));
  await writeFile(join(executionRoot,'receipt.json'),JSON.stringify({...terminal,backend:'docker',imageId:'prepared'}));
  const changeSet=await buildCodingChangeSet(snapshot,terminal),conversationId=randomUUID(),requestId=randomUUID();
  await saveCodingCandidate({version:1,conversationId,requestId,createdAt:new Date().toISOString(),snapshot,changeSet});
  const evaluation={status:'completed',usageComplete:true,conversationId,requestId,userData:root,terminal,candidate:{artifact,changeSet}} as CodingEvaluationResult;
  await writeFile(join(root,'result.json'),JSON.stringify(evaluation));
  return{root,coding,conversationId,prepared,evaluation,artifact};
}
it('extracts the same deliverable paths as review/recovery, retaining source/tests and existing cache bytes without modifying the frozen artifact',async()=>{
  const f=await fixture();
  const stored=(await loadCodingCandidates(f.coding,id=>id===f.conversationId))[0]!;
  expect(candidateView(stored).excludedDetails).toEqual([{path:'.pytest_cache/v/cache/nodeids',reason:'generated_cache'},{path:'src/__pycache__/main.pyc',reason:'generated_cache'}]);
  const original=await Promise.all(['manifest.json',...f.artifact.files.map(file=>file.object)].map(file=>readFile(join(f.artifact.storagePath,file))));
  const patch=(await extractModelPatch(f.evaluation,f.prepared))!;
  expect(patch.changedPaths).toEqual(['.pytest_cache/existing.txt','src/main.py','tests/test_main.py']);
  const text=await readFile(patch.path,'utf8');
  expect(text).toContain('+answer = 42');expect(text).toContain('+assert answer == 42');expect(text).toContain('+updated baseline');
  expect(text).not.toContain('nodeids');expect(text).not.toContain('__pycache__');
  expect(await Promise.all(['manifest.json',...f.artifact.files.map(file=>file.object)].map(file=>readFile(join(f.artifact.storagePath,file))))).toEqual(original);
});
it('still verifies excluded cache object integrity before generating a deliverable patch',async()=>{
  const f=await fixture(),cache=f.artifact.files.find(file=>file.path.endsWith('nodeids'))!;
  await chmod(join(f.artifact.storagePath,cache.object),0o600);await writeFile(join(f.artifact.storagePath,cache.object),'tampered');await chmod(join(f.artifact.storagePath,cache.object),0o400);
  await expect(extractModelPatch(f.evaluation,f.prepared)).rejects.toThrow('coding_eval_private_file_changed');
});
it('withholds a scoring patch when a naturally completed run has no actual changes',async()=>{
  const f=await fixture(false);
  expect(f.evaluation.candidate!.changeSet.changes).toEqual([]);
  await expect(extractModelPatch(f.evaluation,f.prepared)).rejects.toThrow('coding_eval_patch_empty');
  expect((await readdir(f.root)).filter(path=>path.startsWith('model-patch-'))).toEqual([]);
});
