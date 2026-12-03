import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname,relative,isAbsolute,sep} from 'node:path';
import {cleanEnvironment} from '../disabled/source-variant.mjs';
import {deriveLinuxDisabledSource,replaceLinuxPolicy,assertLinuxDerivedSource,git,POLICY_PATH,POLICY_EMPTY,LINUX_TARGETS} from './source-variant.mjs';

async function fixture(t,format) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'m6-linux-policy-'))),source=join(root,'b'),temp=join(root,'private');
  t.after(async()=>{const suffix=relative(await realpath(tmpdir()),root);assert.ok(suffix&&!isAbsolute(suffix)&&suffix!=='..'&&!suffix.startsWith('..'+sep));await rm(root,{recursive:true,force:true});});
  await mkdir(source);await mkdir(temp);await git(source,['init','--object-format='+format]);await git(source,['config','core.autocrlf','false']);
  await mkdir(dirname(join(source,POLICY_PATH)),{recursive:true});await writeFile(join(source,POLICY_PATH),'// unchanged 中文\n'+POLICY_EMPTY+'\n');
  await writeFile(join(source,'package.json'),'{"version":"0.4.6"}\n');await writeFile(join(source,'.gitignore'),'node_modules/\n');
  await git(source,['add','.']);const tree=(await git(source,['write-tree'])).trim();
  const env={...cleanEnvironment(),GIT_AUTHOR_NAME:'fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',GIT_COMMITTER_NAME:'fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid'};
  const commit=(await git(source,['commit-tree',tree],{input:'B\n',env})).trim();await git(source,['update-ref','HEAD',commit]);
  await mkdir(join(source,'node_modules'));await writeFile(join(source,'node_modules/sentinel.node'),'native bytes stay in B');
  return {source,temp,commit};
}
for(const target of LINUX_TARGETS)test('single declared native policy for '+target+' preserves CRLF and UTF-8',()=>{
  const raw=Buffer.from('// 中文\r\n'+POLICY_EMPTY+'\r\n');
  assert.equal(replaceLinuxPolicy(raw,target).toString(),raw.toString().replace('Object.freeze([])',`Object.freeze(["${target}"])`));
  assert.throws(()=>replaceLinuxPolicy(replaceLinuxPolicy(raw,target),target));
});
test('Linux policy adapter rejects non-Linux or multiple/ambiguous policy declarations',()=>{
  for(const target of ['win32-x64','darwin-arm64','linux-universal',undefined])assert.throws(()=>replaceLinuxPolicy(Buffer.from(POLICY_EMPTY),target));
  assert.throws(()=>replaceLinuxPolicy(Buffer.from(POLICY_EMPTY+'\n'+POLICY_EMPTY),'linux-arm64'));
});
for(const [format,target]of [['sha1','linux-x64'],['sha256','linux-arm64']])test(format+' exact B derives a sole-parent '+target+' D without touching frozen Windows code',async t=>{
  const f=await fixture(t,format),result=await deriveLinuxDisabledSource({sourceRoot:f.source,tempRoot:f.temp,baseCommit:f.commit,target,runId:'321',runAttempt:'1'});
  assert.equal(result.source.target,target);assert.equal(result.source.objectFormat,format);assert.equal(result.source.soleParent,f.commit);
  assert.equal(result.source.compatibilityResult,'NOT_EXECUTED');assert.deepEqual(result.source.policy.disabledPlatforms,[target]);
  assert.equal((await git(result.checkout,['diff','--name-only',f.commit,'HEAD'])).trim(),POLICY_PATH);
  assert.equal((await readFile(join(f.source,POLICY_PATH),'utf8')).includes('Object.freeze([])'),true);await result.verify();
  await writeFile(join(result.checkout,'package.json'),'{"version":"999"}\n');await assert.rejects(()=>assertLinuxDerivedSource(result.checkout,result.source),/tracked source changed/);
});
