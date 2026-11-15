import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { boundedCommand } from './bounded-command.js';
import { privateBytes, parentDirectories } from './extract-patch.js';
import { checkPreparedPaths, sourceDigest, type PreparedCodingImage, type PreparedSourceFile } from './prepare-image.js';
import { deliveryExclusion } from '../../apps/desktop/src/main/coding/delivery-policy.js';
import { EXECUTION_MAX_FILE } from '../../apps/desktop/src/main/execution/limits.js';

const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
interface IndexEntry { path: string; mode: number; object: string; bytes: number }
/** Native Git applies the exact upstream submission to an isolated index. No
 * workspace diff or handwritten patch parser can redefine the selected patch. */
export async function validateMiniSubmission(patch: Buffer, prepared: PreparedCodingImage, storage: string): Promise<{ changedPaths: string[]; candidateDigest: string }> {
  if (!patch.length || patch.length > 65536 || patch.includes(0)) throw new Error('mini_patch_invalid');
  const storageRoot = await realpath(prepared.storagePath), sourceRoot = await realpath(prepared.sourceDirectory);
  if (sourceDigest(prepared.files) !== prepared.sourceDigest || JSON.stringify(JSON.parse((await privateBytes(join(storageRoot, 'prepared.json'), 32 * EXECUTION_MAX_FILE)).toString())) !== JSON.stringify(prepared)) throw new Error('mini_patch_baseline_changed');
  const contents = new Map<string, Buffer>();
  await checkPreparedPaths(prepared.files, prepared.directories, {grants:prepared.publicResourceGrants ?? [], read:async file => privateBytes(join(sourceRoot,file.path),EXECUTION_MAX_FILE,file)});
  // Read every baseline object with its bound size/hash before indexing it.
  for (const file of prepared.files) contents.set(file.path,await privateBytes(join(sourceRoot,file.path),EXECUTION_MAX_FILE,file));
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
      const object=(await git(['hash-object','-w','--stdin','--no-filters'],contents.get(file.path)!)).toString().trim();
      if (!/^[a-f0-9]{40}$/.test(object)) throw new Error('mini_patch_index_invalid');
      baseline.set(file.path,{path:file.path,mode:file.mode,object,bytes:file.bytes});
    }
    await git(['update-index','-z','--index-info'],Buffer.from([...baseline.values()].map(file=>`${file.mode.toString(8)} ${file.object}\t${file.path}\0`).join('')));
    await git(['apply','--cached','--whitespace=nowarn','-'],patch);
    const index = await git(['ls-files','-z','--format=%(objectmode) %(objectname) %(stage) %(objectsize)\t%(path)']);
    const next = new Map<string,IndexEntry>();
    for (const row of new TextDecoder('utf-8',{fatal:true}).decode(index).split('\0').filter(Boolean)) {
      const match=/^(100644|100755) ([a-f0-9]{40}) 0 ([0-9]+)\t(.+)$/u.exec(row);
      if (!match) throw new Error('mini_patch_index_invalid');
      const file={path:match[4]!,mode:parseInt(match[1]!,8),object:match[2]!,bytes:Number(match[3])};
      if (next.has(file.path)) throw new Error('mini_patch_index_invalid');
      next.set(file.path,file);
    }
    const changedPaths=[];
    for (const path of new Set([...baseline.keys(),...next.keys()])) {
      const before=baseline.get(path),after=next.get(path);
      if (before?.object===after?.object && before?.mode===after?.mode) continue;
      const exclusion=deliveryExclusion(path,Boolean(before));
      if (exclusion) throw new Error(`mini_patch_${exclusion}`);
      changedPaths.push(path);
    }
    if (!changedPaths.length) throw new Error('mini_patch_empty');
    // Capacity/path/type checks precede reading any new object. Unchanged public
    // resources reuse verified baseline bytes; changed protected paths failed above.
    const afterFiles:PreparedSourceFile[]=[...next.values()].map(file=>({path:file.path,mode:file.mode,bytes:file.bytes,sha256:prepared.files.find(item=>item.path===file.path)?.sha256??'0'.repeat(64)}));
    await checkPreparedPaths(afterFiles,parentDirectories(afterFiles),{grants:prepared.publicResourceGrants ?? [],read:async file=>contents.get(file.path)!});
    for (const file of afterFiles) {
      const entry=next.get(file.path)!,old=baseline.get(file.path);
      if (old?.object===entry.object) continue;
      const data=await git(['cat-file','blob',entry.object],undefined,EXECUTION_MAX_FILE);
      if (data.length!==file.bytes) throw new Error('mini_patch_object_changed');
      file.sha256=sha(data);
    }
    return {changedPaths:changedPaths.sort(),candidateDigest:sourceDigest(afterFiles)};
  } finally { await rm(scratch,{recursive:true,force:true}); }
}
