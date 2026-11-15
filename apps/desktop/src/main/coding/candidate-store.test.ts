import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { prepareWorkspaceSnapshot } from './workspace-snapshot.js';
import { saveCodingCandidate } from './candidate-store.js';
import { CodingWorkspaceHost } from './workspace-host.js';

it('retains review results and applied state across restart without restoring a directory grant',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coding-candidate-'));
  try {
    const source=join(root,'source'),storage=join(root,'private');await mkdir(source);await mkdir(storage);
    await writeFile(join(source,'file.txt'),'original');
    const snapshot=await prepareWorkspaceSnapshot({source,storage,forbiddenRoots:[]});
    const candidate={version:1 as const,conversationId:'conversation',requestId:'request',createdAt:new Date().toISOString(),snapshot,
      changeSet:{taskId:'task',generation:'generation',revision:'a'.repeat(64),changes:[{path:'file.txt',kind:'modified' as const,beforeHash:snapshot.files[0]!.sha256,afterHash:'b'.repeat(64),before:'original',after:'updated'}],excluded:[]}};
    await saveCodingCandidate(candidate);
    const host=new CodingWorkspaceHost(storage,[],id=>id==='conversation');await host.initialize();
    expect(host.result('conversation')?.changes[0]?.after).toBe('updated');
    expect(host.get('conversation')).toBeNull();
    expect(()=>host.candidate('conversation','task')).toThrow('select_original');
    await host.choose('conversation',async()=>source);
    expect(host.candidate('conversation','task').snapshot.id).toBe(snapshot.id);
    await host.markApplied('conversation','task','applied');await host.dispose();
    const restarted=new CodingWorkspaceHost(storage,[],()=>true);await restarted.initialize();
    expect(restarted.result('conversation')).toMatchObject({taskId:'task',applyStatus:'applied'});
    expect(restarted.get('conversation')).toBeNull();await restarted.dispose();
  }finally{await rm(root,{recursive:true,force:true});}
});
