/** Mac policy adapter over frozen platform-neutral Git/primary-workspace guards. */
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {readFile,writeFile,lstat,mkdir,mkdtemp,realpath} from 'node:fs/promises';
import {join,resolve,relative,isAbsolute,sep} from 'node:path';
import {POLICY_PATH,POLICY_EMPTY,digest,git,cleanEnvironment,snapshotPrimary,assertPrimaryUnchanged,assertIndependentObjects} from '../disabled/source-variant.mjs';
import {ordinaryGitEntry} from '../posix/contract.mjs';

export {POLICY_PATH,POLICY_EMPTY,digest,git,snapshotPrimary,assertPrimaryUnchanged};
export const MAC_TARGETS=Object.freeze(['darwin-arm64','darwin-x64']);
const inside=(root,path)=>{const suffix=relative(root,path);return suffix&&!isAbsolute(suffix)&&suffix!=='..'&&!suffix.startsWith('..'+sep);};
async function canonicalDirectory(path) {
  path=resolve(path);assert.equal(await realpath(path),path,'Mac source directory alias refused');
  const stat=await lstat(path);assert.ok(stat.isDirectory()&&!stat.isSymbolicLink());return path;
}
export function replaceMacPolicy(raw,target) {
  assert.ok(MAC_TARGETS.includes(target),'Exact native Mac target is required');
  const bytes=Buffer.from(raw),text=bytes.toString('utf8');assert.ok(bytes.equals(Buffer.from(text)),'Lossless UTF-8 policy required');
  assert.equal(text.split(POLICY_EMPTY).length,2,'Exactly one empty release-policy declaration is required');
  assert.equal((text.match(/export\s+const\s+XRAY_DISABLED_PLATFORMS\b/g)??[]).length,1,'Ambiguous policy declaration');
  return Buffer.from(text.replace(POLICY_EMPTY,POLICY_EMPTY.replace('Object.freeze([])',`Object.freeze(["${target}"])`)));
}
export async function sourceFiles(root,commit) {
  const entries=(await git(root,['ls-tree','-rz','--full-tree',commit])).split('\0').filter(Boolean).map(line=>{
    const split=line.indexOf('\t'),[mode,type,object]=line.slice(0,split).split(' '),path=line.slice(split+1);
    assert.equal(type,'blob');ordinaryGitEntry(mode,path);return {path,mode,object};
  }).sort((a,b)=>a.path.localeCompare(b.path));
  const rows=[];
  for(const entry of entries) {
    const path=join(root,entry.path),stat=await lstat(path);assert.equal(await realpath(path),path,'Source alias refused: '+entry.path);
    assert.ok(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1,'Shared or special source file refused');
    if(process.platform!=='win32')assert.equal(!!(stat.mode&0o111),entry.mode==='100755','Git source execution mode changed');
    rows.push({...entry,bytes:stat.size,sha256:digest(await readFile(path))});
  }
  return rows;
}
export function restoreMacSourceManifest(source,original,policyBytes) {
  assert.equal(source.kind,'M6_DECLARED_MAC_DISABLED_SOURCE');assert.ok(MAC_TARGETS.includes(source.target));
  assert.ok(['sha1','sha256'].includes(source.objectFormat));
  assert.equal(original.head,source.baseCommit);assert.equal(original.tree,source.baseTree);
  assert.ok(Array.isArray(original.files)&&original.files.length>0&&original.files.length<=32768,'MAC_B_SOURCE_MANIFEST_REQUIRED');
  assert.equal(new Set(original.files.map(row=>row.path)).size,original.files.length,'MAC_B_SOURCE_DUPLICATE_PATH');
  assert.equal(source.policy.path,POLICY_PATH);assert.deepEqual(source.policy.disabledPlatforms,[source.target]);
  const before=Buffer.from(policyBytes),after=replaceMacPolicy(before,source.target);
  const blob=bytes=>createHash(source.objectFormat).update('blob '+bytes.length+'\0').update(bytes).digest('hex');
  const row=original.files.find(item=>item.path===POLICY_PATH);assert.ok(row,'MAC_B_POLICY_MISSING');
  assert.equal(row.mode,source.policy.mode);assert.equal(row.bytes,before.length);
  assert.equal(row.sha256,source.policy.beforeSha256);assert.equal(digest(before),row.sha256);assert.equal(blob(before),row.object);
  assert.equal(digest(after),source.policy.afterSha256,'MAC_D_POLICY_RECIPE_CHANGED');
  const files=original.files.map(item=>item.path===POLICY_PATH?{...item,object:blob(after),bytes:after.length,sha256:digest(after)}:{...item});
  if(source.sourceFiles!==undefined)validateMacSourceManifest(source.sourceFiles,files);
  return {...source,sourceFiles:files};
}
export function validateMacSourceManifest(current,expected) {
  assert.ok(Array.isArray(current)&&Array.isArray(expected),'MAC_D_SOURCE_MANIFEST_REQUIRED');
  assert.equal(current.length,expected.length,'MAC_D_SOURCE_FILE_COUNT_CHANGED');
  // Compare one bounded row at a time. A missing or changed full tree must not
  // render tens of thousands of entries into an AssertionError diagnostic.
  for(let index=0;index<current.length;index++)assert.deepEqual(current[index],expected[index],'MAC_D_SOURCE_FILE_CHANGED:'+index);
}
export async function assertMacDerivedSource(checkout,source) {
  assert.ok(MAC_TARGETS.includes(source.target));assert.equal(source.kind,'M6_DECLARED_MAC_DISABLED_SOURCE');
  assert.ok(Array.isArray(source.sourceFiles),'MAC_D_SOURCE_MANIFEST_REQUIRED');
  assert.equal((await git(checkout,['rev-parse','HEAD'])).trim(),source.disabledCommit);
  assert.equal((await git(checkout,['status','--porcelain=v1','--untracked-files=no'])).trim(),'','Private D tracked source changed');
  assert.equal((await git(checkout,['rev-list','--parents','-n','1','HEAD'])).trim(),source.disabledCommit+' '+source.baseCommit);
  assert.equal((await git(checkout,['diff-tree','--no-commit-id','--name-status','-r',source.baseCommit,'HEAD'])).trim(),'M\t'+POLICY_PATH);
  assert.equal((await git(checkout,['rev-parse','HEAD^{tree}'])).trim(),source.disabledTree);
  const current=await sourceFiles(checkout,'HEAD');validateMacSourceManifest(current,source.sourceFiles);
  const policy=current.find(row=>row.path===POLICY_PATH);assert.equal(policy.mode,source.policy.mode);assert.equal(policy.sha256,source.policy.afterSha256);
  assert.deepEqual(source.policy.disabledPlatforms,[source.target]);
  assert.equal(digest(await git(checkout,['diff','--no-ext-diff','--no-textconv','--binary',source.baseCommit,'HEAD','--',POLICY_PATH])),source.diffSha256);
  return assertIndependentObjects(checkout);
}
export async function deriveMacDisabledSource({sourceRoot,baseCommit,target,tempRoot,runId,runAttempt}) {
  assert.ok(MAC_TARGETS.includes(target));sourceRoot=await canonicalDirectory(sourceRoot);tempRoot=await canonicalDirectory(tempRoot);
  assert.ok(sourceRoot!==tempRoot&&!inside(sourceRoot,tempRoot),'Private D must be outside B');
  const original=await snapshotPrimary(sourceRoot,baseCommit);
  try {
    const originalPolicy=original.files.find(row=>row.path===POLICY_PATH);assert.ok(originalPolicy);
    replaceMacPolicy(await readFile(join(sourceRoot,POLICY_PATH)),target);
    const objectFormat=(await git(sourceRoot,['rev-parse','--show-object-format'])).trim();assert.ok(['sha1','sha256'].includes(objectFormat));
    const directory=await realpath(await mkdtemp(join(tempRoot,'m6-mac-d-'))),checkout=join(directory,'s');await mkdir(checkout);
    const marker=join(directory,'owner.json'),owner={kind:'M6_MAC_DECLARED_DISABLED_PRIVATE_SOURCE',baseCommit,target,runId,runAttempt,checkout,nonce:randomUUID()};
    await writeFile(marker,JSON.stringify(owner,null,2)+'\n',{flag:'wx'});const markerSha256=digest(await readFile(marker));
    await git(checkout,['init','--object-format='+objectFormat]);
    const lineEndings={};for(const name of ['core.autocrlf','core.eol']) {
      lineEndings[name]=(await git(sourceRoot,['config','--get',name])).trim();await git(checkout,['config','--local',name,lineEndings[name]]);
    }
    await git(checkout,['-c','protocol.file.allow=always','fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules','--no-auto-maintenance','--refmap=',sourceRoot,baseCommit]);
    // Materializing the complete retained source/evidence tree is heavier than
    // metadata reads. Keep a separate bounded budget and preserve exact-tree QA.
    await git(checkout,['checkout','--detach',baseCommit],{timeout:300000});assert.deepEqual(await sourceFiles(checkout,baseCommit),original.files,'Private B materialization differs');
    const before=await readFile(join(checkout,POLICY_PATH)),after=replaceMacPolicy(before,target);await writeFile(join(checkout,POLICY_PATH),after);
    await git(checkout,['add','--',POLICY_PATH]);const disabledTree=(await git(checkout,['write-tree'])).trim();
    const env={...cleanEnvironment(),GIT_AUTHOR_NAME:'M6 Mac disabled-policy fixture',GIT_AUTHOR_EMAIL:'m6-mac-disabled@example.invalid',
      GIT_COMMITTER_NAME:'M6 Mac disabled-policy fixture',GIT_COMMITTER_EMAIL:'m6-mac-disabled@example.invalid'};
    const disabledCommit=(await git(checkout,['-c','commit.gpgSign=false','commit-tree',disabledTree,'-p',baseCommit],{input:'M6 declared '+target+' disabled policy package\n',env})).trim();
    await git(checkout,['update-ref','--no-deref','HEAD',disabledCommit,baseCommit]);
    const source={schemaVersion:1,kind:'M6_DECLARED_MAC_DISABLED_SOURCE',status:'PASS_DECLARED_MAC_DISABLED_SOURCE',target,baseCommit,disabledCommit,
      baseTree:original.tree,disabledTree,soleParent:baseCommit,objectFormat,lineEndings,
      policy:{path:POLICY_PATH,mode:originalPolicy.mode,beforeSha256:digest(before),afterSha256:digest(after),disabledPlatforms:[target]},
      diffSha256:digest(await git(checkout,['diff','--no-ext-diff','--no-textconv','--binary',baseCommit,'HEAD','--',POLICY_PATH])),
      sourceFiles:await sourceFiles(checkout,'HEAD'),staging:{directory,checkout,marker,markerSha256,cleanup:'Disposable hosted runner lifetime; no recursive deletion'},
      compatibilityResult:'NOT_EXECUTED'};
    source.objectIsolation=await assertMacDerivedSource(checkout,source);source.originalB=await assertPrimaryUnchanged(sourceRoot,original);
    return {source,original,checkout,verify:async()=>{
      const originalB=await assertPrimaryUnchanged(sourceRoot,original);assert.equal(await realpath(marker),marker);
      assert.equal(digest(await readFile(marker)),markerSha256,'Mac D staging owner changed');await assertMacDerivedSource(checkout,source);return originalB;
    }};
  }finally{await assertPrimaryUnchanged(sourceRoot,original);}
}
