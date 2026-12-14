/** Derive the declared disabled release from exact B objects, without sharing writable Git state. */
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {lstat,readFile,writeFile,readdir,mkdir,mkdtemp,realpath} from 'node:fs/promises';
import {join,resolve,relative,sep,isAbsolute} from 'node:path';
import {noLinks} from '../baseline-support.mjs';
import {credentialFreeChildEnvironment} from '../roundtrip-contract.mjs';

export const POLICY_PATH='apps/desktop/src/main/xray/XrayReleasePolicy.ts';
export const POLICY_EMPTY='export const XRAY_DISABLED_PLATFORMS: readonly XrayPlatformKey[] = Object.freeze([]);';
export const TARGET='win32-x64';
export const digest=data=>createHash('sha256').update(data).digest('hex');
const execute=promisify(execFile);
const inRoot=(root,path)=>{const part=relative(root,path);return part&&!isAbsolute(part)&&part!=='..'&&!part.startsWith('..'+sep);};

export function cleanEnvironment(environment=process.env) {
  const env=credentialFreeChildEnvironment(environment);
  for(const key of Object.keys(env))if(/^(?:GIT_|NODE_OPTIONS$|ELECTRON_|MULTIZEN_XRAY_|YARN_|npm_config_|NPM_CONFIG_)/i.test(key))delete env[key];
  // A checkout must not execute user/global filters, hooks, signing or transport configuration.
  return {...env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
    GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',GIT_NO_REPLACE_OBJECTS:'1'};
}
export async function git(root,args,{input,env=cleanEnvironment(),timeout=60000}={}) {
  assert.ok(Number.isSafeInteger(timeout)&&timeout>0&&timeout<=300000,'Bounded Git timeout required');
  const endings=await lineEndingConfiguration(root);
  const child=execute('git',[...Object.entries(endings).flatMap(([key,value])=>['-c',key+'='+value]),'-c','core.hooksPath='+join(root,'.git/disabled-hooks'),...args],
    {cwd:root,env,encoding:'utf8',windowsHide:true,timeout,maxBuffer:16*1024*1024});
  if(input!==undefined)child.child.stdin.end(input);
  try{return (await child).stdout;}catch(error){
    const stdout=Buffer.from(error.stdout??''),stderr=Buffer.from(error.stderr??'');
    error.gitFailure={operation:args[0],timeoutMs:timeout,code:error.code??null,signal:error.signal??null,killed:error.killed===true,
      stdoutBytes:stdout.length,stdoutSha256:digest(stdout),stderrBytes:stderr.length,stderrSha256:digest(stderr),stderrTail:stderr.toString('utf8').slice(-4096)};
    throw error;
  }
}
async function lineEndingConfiguration(root) {
  const env=cleanEnvironment();delete env.GIT_CONFIG_NOSYSTEM;delete env.GIT_CONFIG_GLOBAL;
  let stdout='';
  try{stdout=(await execute('git',['config','--get-regexp','^core[.](autocrlf|eol)$'],{cwd:root,env,windowsHide:true,timeout:10000,maxBuffer:16384})).stdout;}
  catch(error){if(error.code!==1)throw error;}
  const values={'core.autocrlf':'false','core.eol':'native'};
  for(const line of stdout.trim().split('\n').filter(Boolean)) {
    const match=line.trim().match(/^(core\.(?:autocrlf|eol)) (.*)$/);assert.ok(match,'Unrecognized line-ending config');
    const [,key,value]=match;assert.ok((key==='core.autocrlf'?['true','false','input']:['lf','crlf','native']).includes(value),'Unsafe line-ending config');values[key]=value;
  }
  return values;
}
async function optionalGit(root,args,options) {
  try{return (await git(root,args,options)).trim();}catch(error){if(error.code===1)return null;throw error;}
}
function sourcePath(path) {
  assert.ok(path&&!path.startsWith('/')&&!path.includes('\\')&&!path.includes(':')&&path.split('/').every(p=>p&&p!=='.'&&p!=='..'),'Unsafe source path');
  return path;
}
export function replacePolicy(bytes,target=TARGET) {
  assert.equal(target,TARGET,'This preparation contract supports only native Windows x64');
  const before=Buffer.from(bytes),text=before.toString('utf8');
  assert.ok(Buffer.from(text).equals(before),'Policy must be lossless UTF-8');
  assert.equal(text.split(POLICY_EMPTY).length,2,'Exactly one empty release-policy declaration is required');
  assert.equal((text.match(/export\s+const\s+XRAY_DISABLED_PLATFORMS\b/g)??[]).length,1,'Ambiguous release policy');
  return Buffer.from(text.replace(POLICY_EMPTY,POLICY_EMPTY.replace('Object.freeze([])',`Object.freeze(["${target}"])`)));
}
async function treeFiles(root,commit) {
  return (await git(root,['ls-tree','-rz','--full-tree',commit])).split('\0').filter(Boolean).map(line=>{
    const tab=line.indexOf('\t'),[mode,type,object]=line.slice(0,tab).split(' '),path=sourcePath(line.slice(tab+1));
    assert.ok(type==='blob'&&['100644','100755'].includes(mode),'Only regular source files are accepted');
    return {path,mode,object};
  }).sort((a,b)=>a.path.localeCompare(b.path));
}
async function fileInventory(root,entries) {
  const files=[];
  for(const entry of entries) {
    const path=await noLinks(join(root,entry.path)),stat=await lstat(path);
    assert.ok(stat.isFile()&&stat.nlink===1,'Source file must not be shared by hardlink: '+entry.path);
    files.push({...entry,bytes:stat.size,sha256:digest(await readFile(path))});
  }
  return files;
}
export async function snapshotPrimary(root,expectedCommit) {
  // Environment cleanup/source freezing and failure collection run before
  // install. The native inventory's archive dependencies belong to this phase.
  const {snapshotNativeFiles}=await import('../../../../../apps/desktop/scripts/xray/workspace-native.mjs');
  root=await noLinks(root);
  assert.match(expectedCommit,/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
  const head=(await git(root,['rev-parse','HEAD'])).trim();assert.equal(head,expectedCommit,'B HEAD must be the admitted exact source');
  assert.equal((await git(root,['status','--porcelain=v1','--untracked-files=no'])).trim(),'','B tracked source must be clean');
  const files=await fileInventory(root,await treeFiles(root,head));
  return {head,tree:(await git(root,['rev-parse',head+'^{tree}'])).trim(),
    refs:(await git(root,['for-each-ref','--format=%(refname) %(objectname)'])).trim().split('\n').filter(Boolean).sort(),
    symbolicHead:await optionalGit(root,['symbolic-ref','-q','HEAD']),files,nativeFiles:await snapshotNativeFiles(root)};
}
export async function assertPrimaryUnchanged(root,before) {
  const after=await snapshotPrimary(root,before.head);assert.deepEqual(after,before,'Original B source, refs or physical native modules changed');
  return {status:'PASS_ORIGINAL_B_UNCHANGED',sourceFiles:before.files.length,nativeFiles:before.nativeFiles.length,refs:before.refs.length};
}
export async function assertIndependentObjects(root) {
  const gitRoot=await noLinks(join(root,'.git'));
  assert.ok((await lstat(gitRoot)).isDirectory(),'Private source must have its own real .git directory');
  assert.equal((await git(root,['remote'])).trim(),'','Private D must have no remote');
  for(const name of ['alternates','http-alternates']) {
    try{await lstat(join(gitRoot,'objects/info',name));assert.fail('Shared Git object alternates are forbidden');}catch(error){if(error.code!=='ENOENT')throw error;}
  }
  const pending=[join(gitRoot,'objects')];let files=0;
  while(pending.length)for(const entry of await readdir(pending.pop(),{withFileTypes:true})) {
    const path=join(entry.parentPath??entry.path,entry.name),stat=await lstat(path);
    assert.ok(!stat.isSymbolicLink(),'Private Git objects must not be links');
    if(stat.isDirectory())pending.push(path);else {assert.ok(stat.isFile()&&stat.nlink===1,'Private Git objects must not share hardlinks');files++;}
  }
  return {status:'PASS_INDEPENDENT_GIT_OBJECTS',objectFiles:files,alternates:false,remotes:[],hardlinks:false};
}
export async function assertDerivedSource(root,provenance) {
  assert.equal((await git(root,['rev-parse','HEAD'])).trim(),provenance.disabledCommit);
  assert.equal((await git(root,['status','--porcelain=v1','--untracked-files=no'])).trim(),'','D tracked source changed');
  assert.equal((await git(root,['rev-list','--parents','-n','1','HEAD'])).trim(),`${provenance.disabledCommit} ${provenance.baseCommit}`,'D must have B as its sole parent');
  assert.equal((await git(root,['diff-tree','--no-commit-id','--name-status','-r',provenance.baseCommit,'HEAD'])).trim(),'M\t'+POLICY_PATH,'D has an undeclared source difference');
  assert.equal((await treeFiles(root,'HEAD')).find(row=>row.path===POLICY_PATH)?.mode,provenance.policy.mode,'D policy mode changed');
  assert.deepEqual(await fileInventory(root,await treeFiles(root,'HEAD')),provenance.sourceFiles,'D materialized source differs from its source manifest');
  assert.equal(digest(await git(root,['diff','--no-ext-diff','--no-textconv','--binary',provenance.baseCommit,'HEAD','--',POLICY_PATH])),provenance.diffSha256);
  return assertIndependentObjects(root);
}
export async function deriveDisabledSource({sourceRoot,baseCommit,tempRoot,runId,runAttempt}) {
  sourceRoot=await noLinks(resolve(sourceRoot));tempRoot=await noLinks(resolve(tempRoot));
  assert.ok(!inRoot(sourceRoot,tempRoot)&&sourceRoot!==tempRoot,'Private D staging must be outside B');
  const original=await snapshotPrimary(sourceRoot,baseCommit);
  try {
  const policy=original.files.find(row=>row.path===POLICY_PATH);assert.ok(policy,'B policy source is missing');
  replacePolicy(await readFile(join(sourceRoot,POLICY_PATH)));
  const objectFormat=(await git(sourceRoot,['rev-parse','--show-object-format'])).trim();assert.ok(['sha1','sha256'].includes(objectFormat));
  const directory=await realpath(await mkdtemp(join(tempRoot,'m6d-'))),checkout=join(directory,'s');await mkdir(checkout);
  const marker=join(directory,'owner.json'),owner={kind:'M6_DECLARED_DISABLED_PRIVATE_SOURCE',runId,runAttempt,baseCommit,target:TARGET,nonce:randomUUID(),checkout};
  await writeFile(marker,JSON.stringify(owner,null,2)+'\n',{flag:'wx'});
  const markerSha256=digest(await readFile(marker));
  await git(checkout,['init','--object-format='+objectFormat]);
  // Mirror only safe line-ending knobs; never copy source hooks, filters, credentials or remotes.
  const lineEndings=await lineEndingConfiguration(sourceRoot);
  for(const [key,value]of Object.entries(lineEndings))await git(checkout,['config','--local',key,value]);
  await git(checkout,['-c','protocol.file.allow=always','fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules',
    '--no-auto-maintenance','--refmap=',sourceRoot,baseCommit]);
  await git(checkout,['checkout','--detach',baseCommit]);
  assert.deepEqual(await fileInventory(checkout,await treeFiles(checkout,baseCommit)),original.files,'Private B materialization differs');
  const before=await readFile(join(checkout,POLICY_PATH)),after=replacePolicy(before);await writeFile(join(checkout,POLICY_PATH),after);
  await git(checkout,['add','--',POLICY_PATH]);
  const disabledTree=(await git(checkout,['write-tree'])).trim();
  const commitEnvironment={...cleanEnvironment(),GIT_AUTHOR_NAME:'M6 disabled-policy fixture',GIT_AUTHOR_EMAIL:'m6-disabled@example.invalid',
    GIT_COMMITTER_NAME:'M6 disabled-policy fixture',GIT_COMMITTER_EMAIL:'m6-disabled@example.invalid'};
  const disabledCommit=(await git(checkout,['-c','commit.gpgSign=false','commit-tree',disabledTree,'-p',baseCommit],
    {input:'M6 declared Windows Xray disabled policy package\n',env:commitEnvironment})).trim();
  await git(checkout,['update-ref','--no-deref','HEAD',disabledCommit,baseCommit]);
  const provenance={schemaVersion:1,kind:'M6_DECLARED_DISABLED_SOURCE',status:'PASS_DECLARED_DISABLED_SOURCE',target:TARGET,baseCommit,disabledCommit,
    baseTree:original.tree,disabledTree,objectFormat,lineEndings,soleParent:baseCommit,
    policy:{path:POLICY_PATH,mode:policy.mode,beforeSha256:digest(before),afterSha256:digest(after),disabledPlatforms:[TARGET]},
    diffSha256:digest(await git(checkout,['diff','--no-ext-diff','--no-textconv','--binary',baseCommit,disabledCommit,'--',POLICY_PATH])),
    sourceFiles:await fileInventory(checkout,await treeFiles(checkout,disabledCommit)),
    staging:{directory,checkout,marker,markerSha256,cleanup:'Disposable hosted runner lifetime; no recursive deletion'},
    compatibilityResult:'NOT_EXECUTED'};
  provenance.objectIsolation=await assertDerivedSource(checkout,provenance);
  provenance.originalB=await assertPrimaryUnchanged(sourceRoot,original);
  return {provenance,original,checkout,verify:async()=>{
    const originalB=await assertPrimaryUnchanged(sourceRoot,original);
    assert.equal(digest(await readFile(await noLinks(marker))),markerSha256,'Private staging ownership changed');
    await assertDerivedSource(checkout,provenance);return originalB;
  }};
  }finally {await assertPrimaryUnchanged(sourceRoot,original);}
}
