import { expect,it,vi } from 'vitest';
import { mkdir,mkdtemp,rm,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const control=vi.hoisted(()=>({afterSync:undefined as (()=>void)|undefined,failDirectorySync:false}));
vi.mock('node:fs',async original=>{const fs=await original<typeof import('node:fs')>();return {...fs,fsyncSync:(fd:number)=>{if(control.failDirectorySync)throw Object.assign(new Error('test EIO'),{code:'EIO'});return fs.fsyncSync(fd);}};});
vi.mock('node:fs/promises',async original=>{
  const fs=await original<typeof import('node:fs/promises')>();
  return {...fs,open:async(...args:Parameters<typeof fs.open>)=>{
    const file=await fs.open(...args);
    if(String(args[0]).endsWith('candidate-owner.json.tmp')){
      const sync=file.sync.bind(file);file.sync=async()=>{await sync();control.afterSync?.();};
    }
    return file;
  }};
});
import { prepareWorkspaceSnapshot } from './workspace-snapshot.js';
import { saveCodingCandidate } from './candidate-store.js';
import { CodingWorkspaceHost } from './workspace-host.js';
it.each(['cancel','directory-sync-error'])('failed candidate publication (%s) does not reappear after restart',async failure=>{
  const root=await mkdtemp(join(tmpdir(),'coding-cancel-'));
  try {
    const source=join(root,'project'),storage=join(root,'private');await mkdir(source);await mkdir(storage);await writeFile(join(source,'a'),'original');
    const snapshot=await prepareWorkspaceSnapshot({source,storage,forbiddenRoots:[]});const controller=new AbortController();
    control.afterSync=()=>{if(failure==='cancel')controller.abort();else control.failDirectorySync=true;};
    await expect(saveCodingCandidate({version:1,conversationId:'conversation',requestId:'request',createdAt:new Date().toISOString(),snapshot,changeSet:{taskId:'task',generation:'generation',revision:'a'.repeat(64),changes:[],excluded:[]}},controller.signal)).rejects.toThrow();
    const restarted=new CodingWorkspaceHost(storage,[],()=>true);await restarted.initialize();
    expect(restarted.result('conversation')).toBeNull();await restarted.dispose();
  }finally{control.afterSync=undefined;control.failDirectorySync=false;await rm(root,{recursive:true,force:true});}
});
