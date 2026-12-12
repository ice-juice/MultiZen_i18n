import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname,relative,isAbsolute,sep} from 'node:path';
import {cleanEnvironment} from '../disabled/source-variant.mjs';
import {deriveMacDisabledSource,replaceMacPolicy,assertMacDerivedSource,git,POLICY_PATH,POLICY_EMPTY,MAC_TARGETS} from './source-variant.mjs';

async function fixture(t,format) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'m6-mac-policy-'))),source=join(root,'b'),temp=join(root,'private');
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
for(const target of MAC_TARGETS)test('single declared native policy for '+target+' preserves CRLF and UTF-8',()=>{
  const raw=Buffer.from('// 中文\r\n'+POLICY_EMPTY+'\r\n');
  assert.equal(replaceMacPolicy(raw,target).toString(),raw.toString().replace('Object.freeze([])',`Object.freeze(["${target}"])`));
  assert.throws(()=>replaceMacPolicy(replaceMacPolicy(raw,target),target));
});
test('Mac policy adapter rejects non-Mac or multiple/ambiguous policy declarations',()=>{
  for(const target of ['win32-x64','linux-arm64','darwin-universal',undefined])assert.throws(()=>replaceMacPolicy(Buffer.from(POLICY_EMPTY),target));
  assert.throws(()=>replaceMacPolicy(Buffer.from(POLICY_EMPTY+'\n'+POLICY_EMPTY),'darwin-arm64'));
});
for(const [format,target]of [['sha1','darwin-x64'],['sha256','darwin-arm64']])test(format+' exact B derives a sole-parent '+target+' D without touching frozen Windows code',async t=>{
  const f=await fixture(t,format),result=await deriveMacDisabledSource({sourceRoot:f.source,tempRoot:f.temp,baseCommit:f.commit,target,runId:'321',runAttempt:'1'});
  assert.equal(result.source.target,target);assert.equal(result.source.objectFormat,format);assert.equal(result.source.soleParent,f.commit);
  assert.equal(result.source.compatibilityResult,'NOT_EXECUTED');assert.deepEqual(result.source.policy.disabledPlatforms,[target]);
  assert.equal((await git(result.checkout,['diff','--name-only',f.commit,'HEAD'])).trim(),POLICY_PATH);
  assert.equal((await readFile(join(f.source,POLICY_PATH),'utf8')).includes('Object.freeze([])'),true);await result.verify();
  await writeFile(join(result.checkout,'package.json'),'{"version":"999"}\n');await assert.rejects(()=>assertMacDerivedSource(result.checkout,result.source),/tracked source changed/);
});

test('failed private checkout preserves exit diagnostics and leaves B unchanged',async t=>{
  const f=await fixture(t,'sha256');
  await assert.rejects(git(f.source,['checkout','--detach','missing-m6-candidate'],{timeout:300000}),error=>{
    const row=error.gitFailure;
    assert.equal(row.operation,'checkout');assert.equal(row.timeoutMs,300000);
    assert.notEqual(row.code,0);assert.equal(row.killed,false);assert.equal(row.signal,null);
    assert.ok(row.stderrBytes>0);assert.match(row.stderrSha256,/^[a-f0-9]{64}$/);
    assert.match(row.stderrTail,/missing-m6-candidate/);return true;
  });
  assert.equal((await git(f.source,['rev-parse','HEAD'])).trim(),f.commit);
  assert.equal((await git(f.source,['status','--porcelain=v1','--untracked-files=no'])).trim(),'');
  await assert.rejects(git(f.source,['status'],{timeout:300001}),/Bounded Git timeout/);
});
