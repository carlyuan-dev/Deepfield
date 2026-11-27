import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { boundedCommand } from './bounded-command.js';
import { privateBytes, parentDirectories } from './extract-patch.js';
import { checkPreparedPaths, sourceDigest, verifyPreparedSourceLinks, type PreparedCodingImage, type PreparedSourceFile } from './prepare-image.js';
import { deliveryExclusion } from '../../apps/desktop/src/main/coding/delivery-policy.js';
import { EXECUTION_MAX_FILE, EXECUTION_MAX_EXPORT_FRAME } from '../../apps/desktop/src/main/execution/limits.js';
import { assertWorkspaceLinksUnchanged } from '../../apps/desktop/src/main/execution/workspace-links.js';

const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
interface IndexEntry { path: string; mode: number; object: string; bytes: number }
/** Native Git applies the exact upstream submission to an isolated index. No
 * workspace diff or handwritten patch parser can redefine the selected patch. */
export async function validateMiniSubmission(patch: Buffer, prepared: PreparedCodingImage, storage: string): Promise<{ changedPaths: string[]; candidateDigest: string }> {
  if (!patch.length || patch.length > 65536 || patch.includes(0)) throw new Error('mini_patch_invalid');
  const storageRoot = await realpath(prepared.storagePath), sourceRoot = await realpath(prepared.sourceDirectory);
  if (sourceDigest(prepared.files, prepared.links) !== prepared.sourceDigest || JSON.stringify(JSON.parse((await privateBytes(join(storageRoot, 'prepared.json'), EXECUTION_MAX_EXPORT_FRAME)).toString())) !== JSON.stringify(prepared)) throw new Error('mini_patch_baseline_changed');
  await checkPreparedPaths(prepared.files, prepared.directories, {grants:prepared.publicResourceGrants ?? [], read:async file => privateBytes(join(sourceRoot,file.path),EXECUTION_MAX_FILE,file)},prepared.links);
  await verifyPreparedSourceLinks(sourceRoot, prepared.links);
  const scratch = await mkdtemp(join(storage,'mini-patch-check-'));
  try {
    const repository = join(scratch,'repository.git');
    const env = {GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_ATTR_NOSYSTEM:'1',GIT_INDEX_FILE:join(scratch,'index')};
    await boundedCommand('git',['init','--bare','--template=/dev/null',repository],{env});
    await mkdir(join(repository,'info'),{recursive:true});
    await writeFile(join(repository,'info','attributes'),'* -filter -ident -text -diff\n',{mode:0o600});
    const git = (args:string[],input?:Buffer,maxBytes?:number)=>boundedCommand('git',[`--git-dir=${repository}`,'-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.autocrlf=false',...args],{cwd:scratch,env,...(input?{input}:{}),...(maxBytes?{maxBytes}:{})});
    const baseline = new Map<string,IndexEntry>();
    for (const file of prepared.files) {
      const object=(await git(['hash-object','-w','--stdin','--no-filters'],await privateBytes(join(sourceRoot,file.path),EXECUTION_MAX_FILE,file))).toString().trim();
      if (!/^[a-f0-9]{40}$/.test(object)) throw new Error('mini_patch_index_invalid');
      baseline.set(file.path,{path:file.path,mode:file.mode,object,bytes:file.bytes});
    }
    for (const link of prepared.links ?? []) {
      const bytes=Buffer.from(link.target),object=(await git(['hash-object','-w','--stdin','--no-filters'],bytes)).toString().trim();
      baseline.set(link.path,{path:link.path,mode:0o120000,object,bytes:bytes.length});
    }
    await git(['update-index','-z','--index-info'],Buffer.from([...baseline.values()].map(file=>`${file.mode.toString(8)} ${file.object}\t${file.path}\0`).join('')));
    await git(['apply','--cached','--whitespace=nowarn','-'],patch);
    const index = await git(['ls-files','-z','--format=%(objectmode) %(objectname) %(stage) %(objectsize)\t%(path)']);
    const next = new Map<string,IndexEntry>();
    for (const row of new TextDecoder('utf-8',{fatal:true}).decode(index).split('\0').filter(Boolean)) {
      const match=/^(100644|100755|120000) ([a-f0-9]{40}) 0 ([0-9]+)\t(.+)$/u.exec(row);
      if (!match) throw new Error('mini_patch_index_invalid');
      const file={path:match[4]!,mode:parseInt(match[1]!,8),object:match[2]!,bytes:Number(match[3])};
      if (next.has(file.path)) throw new Error('mini_patch_index_invalid');
      next.set(file.path,file);
    }
    const baselineLinks=new Map((prepared.links??[]).map(row=>[row.path,row]));
    const afterLinks=[...next.values()].filter(row=>row.mode===0o120000).map(row=>{
      const old=baseline.get(row.path),link=baselineLinks.get(row.path);
      if (!link || old?.mode!==row.mode || old.object!==row.object) throw new Error('workspace_links_changed');
      return link;
    });
    const populatedDirectories=new Set(parentDirectories([...baseline.values()]));
    const emptyDirectories=prepared.directories.filter(path=>!populatedDirectories.has(path));
    const afterDirectories=[...new Set([...emptyDirectories,...parentDirectories([...next.values()])])];
    assertWorkspaceLinksUnchanged((prepared.links??[]).map(row=>({...row,kind:'symlink'})),[
      ...afterDirectories.map(path=>({path,kind:'directory' as const})),
      ...[...next.values()].filter(row=>row.mode!==0o120000).map(row=>({path:row.path,kind:'file' as const})),
      ...afterLinks.map(row=>({...row,kind:'symlink' as const})),
    ]);
    const changedPaths=[];
    for (const path of new Set([...baseline.keys(),...next.keys()])) {
      const before=baseline.get(path),after=next.get(path);
      if (before?.object===after?.object && before?.mode===after?.mode) continue;
      const exclusion=deliveryExclusion(path,Boolean(before));
      if (exclusion) throw new Error(`mini_patch_${exclusion}`);
      if (after && ((before?.mode ?? 0o100644) & 0o111) !== (after.mode & 0o111)) throw new Error('mini_patch_permissions');
      changedPaths.push(path);
    }
    if (!changedPaths.length) throw new Error('mini_patch_empty');
    // Capacity/path/type checks precede reading any new object. Unchanged public
    // resources reuse verified baseline bytes; changed protected paths failed above.
    const afterFiles:PreparedSourceFile[]=[...next.values()].filter(file=>file.mode!==0o120000).map(file=>({path:file.path,bytes:file.bytes,sha256:prepared.files.find(item=>item.path===file.path)?.sha256??'0'.repeat(64),mode:file.mode}));
    await checkPreparedPaths(afterFiles,afterDirectories,{grants:prepared.publicResourceGrants ?? [],read:async file=>await privateBytes(join(sourceRoot,file.path),EXECUTION_MAX_FILE,file)},afterLinks);
    for (const file of afterFiles) {
      const entry=next.get(file.path)!,old=baseline.get(file.path);
      if (old?.object===entry.object) continue;
      const data=await git(['cat-file','blob',entry.object],undefined,EXECUTION_MAX_FILE);
      if (data.length!==file.bytes) throw new Error('mini_patch_object_changed');
      file.sha256=sha(data);
    }
    return {changedPaths:changedPaths.sort(),candidateDigest:sourceDigest(afterFiles,afterLinks)};
  } finally { await rm(scratch,{recursive:true,force:true}); }
}
