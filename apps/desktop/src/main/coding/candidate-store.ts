import { WORKSPACE_OWNER_METADATA_BYTES } from '../execution/workspace-metadata-limits.js';
import { createWorkspaceBudget } from '../execution/workspace-content-store.js';
import { constants, renameSync, openSync, fsyncSync, closeSync, unlinkSync } from 'node:fs';
import { open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Value } from 'typebox/value';
import { CodingResultSchema, type CodingResult } from '@deepfield/contracts';
import type { WorkspaceSnapshot } from './workspace-snapshot.js';
import type { CodingChangeSet } from './change-set.js';

export interface StoredCodingCandidate {
  version: 1; conversationId: string; requestId: string; createdAt: string;
  snapshot: WorkspaceSnapshot; changeSet: CodingChangeSet; applyStatus?:CodingResult['applyStatus'];
}
export function candidateView(candidate: StoredCodingCandidate): CodingResult {
  const value = candidate.changeSet;
  return { taskId:value.taskId,revision:value.revision,...(candidate.applyStatus?{applyStatus:candidate.applyStatus}:{}),changes:value.changes.map(({path,kind,beforeBytes,afterBytes,beforeMode,afterMode})=>({path,kind,before:'',after:'',paged:true,...(beforeBytes!==undefined?{beforeBytes}:{}),...(afterBytes!==undefined?{afterBytes}:{}),...(beforeMode!==undefined?{beforeMode}:{}),...(afterMode!==undefined?{afterMode}: {})})),excluded:value.excluded.length,excludedDetails:value.excluded };
}
/** Private recovery metadata. It grants no permission: Apply revalidates frozen bytes
 * and the current user-selected directory separately. */
export async function saveCodingCandidate(candidate: StoredCodingCandidate, signal?:AbortSignal) {
  const path=join(candidate.snapshot.storagePath,'candidate-owner.json');
  const temporary=path+'.tmp';
  const budget=createWorkspaceBudget(candidate.snapshot.storagePath);
  const content=JSON.stringify(candidate);
  const release=await budget.reserve(Buffer.byteLength(content));
  try {
  const file=await budget.mutate(() => open(temporary,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600));
  try { await file.writeFile(content);await file.sync(); } finally {await file.close();}
  // Publishing is a short synchronous commit: cancellation cannot interleave
  // between the final check and making recovery metadata visible. The larger
  // serialization/write remains asynchronous and cancellable before this point.
  let published=false;
  try {
    await budget.mutate(async () => {
    signal?.throwIfAborted();
    const directory=openSync(candidate.snapshot.storagePath,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try { renameSync(temporary,path);published=true;fsyncSync(directory); }finally{closeSync(directory);}
    });
  }catch(error){
    // A failed durability barrier must not leave a newly visible recovery grant.
    if(published) {
      try { await budget.mutate(async () => { unlinkSync(path); }); }catch(cleanup){throw new AggregateError([error,cleanup],'candidate_publication_cleanup_failed');}
    }
    await budget.mutate(() => rm(temporary,{force:true}));throw error;
  }
  } finally { try { await budget.mutate(() => rm(temporary,{force:true})); } finally { release(); } }
}
export async function loadCodingCandidates(storage:string, exists:(id:string)=>boolean):Promise<StoredCodingCandidate[]> {
  const found:StoredCodingCandidate[]=[];
  for(const entry of await readdir(storage,{withFileTypes:true})) {
    if(!entry.isDirectory()||!/^[a-f0-9-]{36}$/.test(entry.name))continue;
    let file;
    try {
      file=await open(join(storage,entry.name,'candidate-owner.json'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      const info=await file.stat();if(!info.isFile()||info.nlink!==1||info.size>WORKSPACE_OWNER_METADATA_BYTES)throw new Error('candidate_metadata_invalid');
      const data=Buffer.alloc(info.size+1);let length=0;
      while(length<data.length){const read=await file.read(data,length,data.length-length,null);if(!read.bytesRead)break;length+=read.bytesRead;}
      if(length!==info.size)throw new Error('candidate_metadata_changed');
      const candidate=JSON.parse(data.subarray(0,length).toString('utf8')) as StoredCodingCandidate;
      if(candidate.version!==1||typeof candidate.conversationId!=='string'||!exists(candidate.conversationId))continue;
      if(candidate.snapshot?.id!==entry.name||candidate.snapshot.storagePath!==join(storage,entry.name)||candidate.snapshot.copyPath!==join(storage,entry.name,'work')||!Number.isFinite(Date.parse(candidate.createdAt))||!Value.Check(CodingResultSchema,candidateView(candidate)))throw new Error('candidate_metadata_invalid');
      found.push(candidate);
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')console.warn('[coding] candidate_recovery_failed',{snapshot:entry.name});}
    finally{await file?.close();}
  }
  return found.sort((a,b)=>a.createdAt.localeCompare(b.createdAt));
}
