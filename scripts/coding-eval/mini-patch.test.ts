import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { boundedCommand } from './bounded-command.js';
import { validateMiniSubmission } from './mini-patch.js';
import { sourceDigest, type PreparedCodingImage } from './prepare-image.js';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, {recursive:true,force:true}); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mini-patch-'))); roots.push(root);
  const sourceDirectory = join(root, 'source'); await mkdir(sourceDirectory);
  const content = new Map([['calc.py', Buffer.from('answer = 1\n')], ['fixtures/.env', Buffer.from('FIXTURE=public\n')]]);
  await mkdir(join(sourceDirectory, 'fixtures'));
  const files = [];
  for (const [path, bytes] of content) { await writeFile(join(sourceDirectory,path), bytes); files.push({path,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),mode:0o100644}); }
  const prepared: PreparedCodingImage = { version:1, originalImageId:'fixture',agentImageId:'fixture',agentImageTag:'fixture',platform:'linux/amd64',baseCommit:'1'.repeat(40),sourceDirectory,storagePath:root,files,directories:['fixtures'],sourceDigest:sourceDigest(files),publicResourceGrants:[{kind:'reviewed-public-source',path:'fixtures/.env',sha256:files[1]!.sha256,source:{url:'https://example.org/fixture',revision:'1'.repeat(40)}}] };
  await writeFile(join(root,'prepared.json'),JSON.stringify(prepared));
  return {root,prepared};
}
const good = 'diff --git a/calc.py b/calc.py\n--- a/calc.py\n+++ b/calc.py\n@@ -1 +1 @@\n-answer = 1\n+answer = 42\n';
it('validates the original selected patch while leaving public resources and helper files outside its selection',async()=>{
  const {root,prepared}=await fixture();
  await writeFile(join(prepared.sourceDirectory,'helper.py'),'unselected');
  const bytes=Buffer.from(good);
  expect(await validateMiniSubmission(bytes,prepared,root)).toMatchObject({changedPaths:['calc.py']});
  expect(await readFile(join(prepared.sourceDirectory,'calc.py'),'utf8')).toBe('answer = 1\n');
  expect(await readFile(join(prepared.sourceDirectory,'fixtures/.env'),'utf8')).toBe('FIXTURE=public\n');
  expect(bytes.toString()).toBe(good);
});
it.each([
 ['modify','diff --git a/fixtures/.env b/fixtures/.env\n--- a/fixtures/.env\n+++ b/fixtures/.env\n@@ -1 +1 @@\n-FIXTURE=public\n+TOKEN=private\n'],
 ['delete','diff --git a/fixtures/.env b/fixtures/.env\ndeleted file mode 100644\n--- a/fixtures/.env\n+++ /dev/null\n@@ -1 +0,0 @@\n-FIXTURE=public\n'],
 ['rename','diff --git a/fixtures/.env b/public.txt\nsimilarity index 100%\nrename from fixtures/.env\nrename to public.txt\n'],
 ['mode','diff --git a/fixtures/.env b/fixtures/.env\nold mode 100644\nnew mode 100755\n'],
 ['private-key','diff --git a/secret.key b/secret.key\nnew file mode 100644\n--- /dev/null\n+++ b/secret.key\n@@ -0,0 +1 @@\n+secret\n'],
 ['cache','diff --git a/.pytest_cache/state b/.pytest_cache/state\nnew file mode 100644\n--- /dev/null\n+++ b/.pytest_cache/state\n@@ -0,0 +1 @@\n+cache\n'],
 ['symlink','diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+/etc/passwd\n'],
 ['unsafe','diff --git a/../outside b/../outside\nnew file mode 100644\n--- /dev/null\n+++ b/../outside\n@@ -0,0 +1 @@\n+outside\n'],
])('rejects original Submitted %s changes',async(name, patch)=>{
 const {root,prepared}=await fixture();
 await expect(validateMiniSubmission(Buffer.from(good+patch),prepared,root)).rejects.toThrow(name === 'cache' ? 'mini_patch_generated_cache' : name === 'symlink' ? 'mini_patch_index_invalid' : name === 'unsafe' ? 'coding_eval_command_failed' : 'mini_patch_protected');
 expect(await readFile(join(prepared.sourceDirectory,'fixtures/.env'),'utf8')).toBe('FIXTURE=public\n');
});

it('rejects a small compressed binary patch that expands beyond the file size limit', async () => {
  const {root,prepared}=await fixture(),repository=join(root,'binary.git');
  const env={GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'};
  await boundedCommand('git',['init','--bare','--template=/dev/null',repository],{env});
  const git=(args:string[],input?:Buffer)=>boundedCommand('git',[`--git-dir=${repository}`,...args],{env,...(input?{input}:{})});
  const blob=(await git(['hash-object','-w','--stdin'],Buffer.alloc(1024*1024+1))).toString().trim();
  await git(['update-index','--add','--cacheinfo',`100644,${blob},large.bin`]);
  const patch=await git(['diff','--cached','--binary','--no-ext-diff','--no-textconv']);
  expect(patch.length).toBeLessThan(65536);
  await expect(validateMiniSubmission(patch,prepared,root)).rejects.toThrow('coding_eval_source_capacity');
});
