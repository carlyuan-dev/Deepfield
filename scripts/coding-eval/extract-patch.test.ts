import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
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
import { WorkspaceContentStore } from '../../apps/desktop/src/main/execution/workspace-content-store.js';
import { workspaceDigest, type WorkspaceEntry } from '../../apps/desktop/src/main/execution/workspace-checkpoint.js';
import { extractModelPatch, parentDirectories, readEvaluationResult } from './extract-patch.js';
import { snapshotWorkspaceSource } from '../../apps/desktop/src/main/coding/workspace-source.js';
import type { WorkspaceDeliveryReceipt } from '../../apps/desktop/src/main/execution/workspace-delivery.js';
import { createWorkspaceManifest, WORKSPACE_MANIFEST_BYTES } from '../../apps/desktop/src/main/execution/workspace-transfer.js';
const roots:string[]=[];
it('reads a published result with a large legal workspace manifest repeated in terminal and candidate', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'extract-large-metadata-'))); roots.push(root);
  const segment = 'a'.repeat(200), prefix = `${segment}/${segment}/${segment}`;
  const directories: WorkspaceEntry[] = [segment, `${segment}/${segment}`, prefix].map(path => ({path, kind:'directory', mode:0o755, bytes:0}));
  const files: WorkspaceEntry[] = Array.from({length:18000}, (_, index) => ({path:`${prefix}/f${String(index).padStart(5,'0')}`,kind:'file',mode:0o644,bytes:0,sha256:createHash('sha256').update('').digest('hex')}));
  const workspace = createWorkspaceManifest([...directories, ...files]);
  expect(Buffer.byteLength(JSON.stringify(workspace.entries))).toBeLessThan(WORKSPACE_MANIFEST_BYTES);
  const artifact = {workspace, files:files.map((file,index)=>({path:file.path,bytes:file.bytes,sha256:file.sha256,object:String(index)}))};
  const result = {status:'completed',terminal:{artifact},candidate:{artifact}};
  const serialized = JSON.stringify(result,null,2);
  expect(Buffer.byteLength(serialized)).toBeGreaterThan(32*1024*1024);
  const path = join(root,'result.json'); await writeFile(path,serialized);
  const loaded = await readEvaluationResult(path);
  expect(loaded.terminal.artifact.workspace.digest).toBe(workspace.digest);
  expect(loaded.candidate.artifact.files).toHaveLength(18000);
  expect(loaded.candidate.artifact.files.at(-1)).toEqual(artifact.files.at(-1));
  await truncate(path,128*1024*1024+1);
  await expect(readEvaluationResult(path)).rejects.toThrow('coding_eval_private_file_changed');
});
afterEach(async()=>{
  async function unlock(path:string){const info=await lstat(path);if(info.isDirectory()){await chmod(path,0o700);for(const entry of await readdir(path))await unlock(join(path,entry));}}
  for(const root of roots.splice(0)){await unlock(root);await rm(root,{recursive:true,force:true});}
});
async function fixture(changed=true, v2=false, withLinks=false, withDelivery=false){
  const root=await realpath(await mkdtemp(join(tmpdir(),'extract-cache-')));roots.push(root);
  const source=join(root,'source'),coding=join(root,'coding'),executions=join(root,'executions');
  let executionRoot=join(executions,'run');
  for(const path of [source,coding,executions,executionRoot])await mkdir(path);
  const before=new Map([['.gitignore','tests/\nsrc/\n'],['src/main.py','answer = 1\n'],['tests/test_main.py','assert answer == 1\n'],['.pytest_cache/existing.txt','baseline\n']]);
  for(const [path,text]of before){await mkdir(join(source,path,'..'),{recursive:true});await writeFile(join(source,path),text);}
  if(withLinks){await symlink('main.py',join(source,'src/main-alias.py'));await symlink('src',join(source,'source-alias'));}
  const snapshot=await prepareWorkspaceSnapshot({source,storage:coding,forbiddenRoots:[]});
  if(v2){executionRoot=join(snapshot.storagePath,'execution-streamed');await mkdir(executionRoot);}
  const files=snapshot.files.map(file=>({...file,mode:0o100644}));
  const prepared:PreparedCodingImage={version:1,originalImageId:'original',agentImageId:'prepared',agentImageTag:'prepared',platform:'linux/amd64',baseCommit:'1'.repeat(40),sourceDirectory:source,storagePath:root,files,directories:snapshot.directories,...(withLinks?{links:snapshot.links}:{}),sourceDigest:sourceDigest(files,snapshot.links)};
  await writeFile(join(root,'prepared.json'),JSON.stringify(prepared));
  const after=changed?new Map([...before,['src/main.py','answer = 42\n'],['tests/test_main.py','assert answer == 42\n'],['.pytest_cache/existing.txt','updated baseline\n'],['.pytest_cache/v/cache/nodeids','["test_main"]\n'],['src/__pycache__/main.pyc','\0cache']]):before;
  const entries=[...after];
  const received=await receiveArtifact({storage:executionRoot,manifest:entries.map(([path,text])=>({path,type:'file',bytes:Buffer.byteLength(text),sha256:createHash('sha256').update(text).digest('hex')})),limits:{files:1000,bytes:8*1024*1024,fileBytes:1024*1024,entries:8192},read:async function*(index){yield Buffer.from(entries[index]![1]);}});
  const runId=randomUUID(),generation=randomUUID();
  let workspace, contentReference;
  let delivery: WorkspaceDeliveryReceipt | undefined;
  if(v2){
    const store=new WorkspaceContentStore(snapshot.storagePath);await store.initialize();
    const rows:WorkspaceEntry[]=parentDirectories(received.files).map(path=>({path,kind:'directory',mode:0o755,bytes:0}));
    for(const [path,text]of entries){const data=Buffer.from(text),row={path,kind:'file' as const,mode:0o644,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')};rows.push(row);await store.put(row,(async function*(){yield data;})());}
    rows.push(...(snapshot.links??[]).map(row=>({...row,kind:'symlink' as const,mode:0o777,bytes:0})));
    workspace={revision:1,entries:rows,digest:workspaceDigest(rows)};
    contentReference=await store.pin(workspace,{kind:'candidate',id:'fixture',generation});
    if(withDelivery){
      const initial=snapshotWorkspaceSource(snapshot,new AbortController().signal).manifest;
      const runtime=[...rows.map(row=>({path:row.path,kind:row.kind,bytes:row.bytes,...(row.kind==='symlink'?{target:row.target}:{}),mode:row.mode})),
        {path:'runtime-link',kind:'symlink' as const,bytes:0,target:'/private/not-to-be-exported',mode:0o777}].sort((a,b)=>Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)));
      delivery={version:1,runId,generation,operationId:'final-close',revision:workspace.revision,baselineDigest:workspaceDigest(initial.entries),projectionDigest:workspace.digest,
        metadataDigest:createHash('sha256').update(JSON.stringify(runtime)).digest('hex'),entries:runtime};
    }
  }
  const artifact=await freezeGuestExport({...received,runId,generation,commands:[],...(workspace&&contentReference?{workspace,contentReference}:{}),...(delivery?{delivery}:{})},async()=>({runId,generation,state:'stopped'}));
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

it('extracts v2 candidates bound to the snapshot task group and rejects changed tree metadata',async()=>{
  const f=await fixture(true,true);
  const patch=(await extractModelPatch(f.evaluation,f.prepared))!;
  expect(patch.changedPaths).toEqual(['.pytest_cache/existing.txt','src/main.py','tests/test_main.py']);
  expect(await readFile(patch.path,'utf8')).toContain('+answer = 42');
  const path=join(f.artifact.storagePath,'manifest.json');
  await chmod(path,0o600);
  const manifest=JSON.parse(await readFile(path,'utf8'));
  manifest.workspace.entries.find((row:{kind:string})=>row.kind==='file').mode=0o750;
  await writeFile(path,JSON.stringify(manifest));await chmod(path,0o400);
  await expect(extractModelPatch(f.evaluation,f.prepared)).rejects.toThrow();
});

it('extracts target edits with immutable baseline internal links and no alias patch entries',async()=>{
 const f=await fixture(true,true,true);
 const patch=(await extractModelPatch(f.evaluation,f.prepared))!;
 expect(patch.changedPaths).toContain('src/main.py');
 expect(await readFile(patch.path,'utf8')).not.toContain('source-alias');
 expect(await readFile(patch.path,'utf8')).not.toContain('main-alias.py');
 expect(patch.sourceDigest).not.toBe(sourceDigest(f.prepared.files));
});

it('scores the delivered source projection while retaining excluded runtime-link evidence',async()=>{
  const f=await fixture(true,true,true,true);
  expect(f.evaluation.candidate!.changeSet.excluded).toContainEqual({path:'runtime-link',reason:'unsupported_symlink'});
  const patch=(await extractModelPatch(f.evaluation,f.prepared))!;
  expect(patch.changedPaths).toEqual(['.pytest_cache/existing.txt','src/main.py','tests/test_main.py']);
  const body=await readFile(patch.path,'utf8');
  expect(body).toContain('+answer = 42');expect(body).not.toContain('runtime-link');expect(body).not.toContain('not-to-be-exported');
  expect(JSON.parse(await readFile(join(f.artifact.storagePath,'manifest.json'),'utf8')).delivery).toEqual(f.artifact.delivery);
});
it('rejects altered delivery evidence in the frozen manifest before producing a scoreable patch',async()=>{
  const f=await fixture(true,true,false,true),path=join(f.artifact.storagePath,'manifest.json');
  const manifest=JSON.parse(await readFile(path,'utf8'));manifest.delivery.operationId='other-close';
  await chmod(path,0o600);await writeFile(path,JSON.stringify(manifest));await chmod(path,0o400);
  await expect(extractModelPatch(f.evaluation,f.prepared)).rejects.toThrow('coding_eval_candidate_not_frozen');
});
it('rejects a delivery manifest downgraded to the legacy format',async()=>{
  const f=await fixture(true,true,false,true),path=join(f.artifact.storagePath,'manifest.json');
  const manifest=JSON.parse(await readFile(path,'utf8'));manifest.version=1;
  await chmod(path,0o600);await writeFile(path,JSON.stringify(manifest));await chmod(path,0o400);
  await expect(extractModelPatch(f.evaluation,f.prepared)).rejects.toThrow('coding_eval_candidate_not_frozen');
});
