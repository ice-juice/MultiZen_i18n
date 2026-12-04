import test from 'node:test';
import assert from 'node:assert/strict';
import {intakeK2a,githubTransport,validateRun,selectArtifacts,validateExport,artifactName,REPOSITORY,WORKFLOW} from './keychain-fault-intake.mjs';
import {context,normalK2aRaw} from './keychain-fault-test-fixture.mjs';
import {digest} from './mac-keychain-compile.mjs';
export function intakeHarness(){
  const runId='100',attempt='2',run={id:100,run_attempt:2,repository:{id:9,full_name:REPOSITORY},head_repository:{id:9},head_sha:context.sourceCommit,path:WORKFLOW,event:'workflow_dispatch',status:'completed'},
    targets=['darwin-x64','darwin-arm64'],raw=Object.fromEntries(targets.map(target=>[target,normalK2aRaw(target).raw])),archives=Object.fromEntries(targets.map(target=>[target,Buffer.from('synthetic original zip '+target)]));
  const artifacts=targets.map((target,index)=>({id:500+index,name:artifactName(target,attempt),expired:false,size_in_bytes:archives[target].length,digest:'sha256:'+digest(archives[target]),workflow_run:{id:100,head_sha:context.sourceCommit}}));
  let saved;const calls=[];
  const io={api:async path=>{calls.push(path);return path.includes('/artifacts?')?{total_count:artifacts.length,artifacts}:structuredClone(run);},
    archive:async id=>archives[targets[id-500]],unpack:async(_id,_attempt,target)=>raw[target],
    freeze:async names=>Object.fromEntries(names.map(name=>[name,'f'.repeat(64)])),persist:async(...args)=>{saved=args;}};
  return {runId,attempt,run,raw,archives,artifacts,io,calls,saved:()=>saved};
}
test('intake authenticates one completed exact run/attempt and original two-target graph before persistence',async()=>{
  const h=intakeHarness(),result=await intakeK2a(context,h.runId,h.io);assert.equal(result.status,'PASS_AUTHENTICATED_K2A_INTAKE');
  assert.equal(result.prerequisiteRunAttempt,'2');assert.equal(result.sourceCommit,context.sourceCommit);assert.equal(h.saved().length,3);
  assert.ok(h.calls.includes('/repos/'+REPOSITORY+'/actions/runs/100/attempts/2'));assert.equal(h.calls.filter(path=>path.endsWith('/100')).length,2);
  const pushed=intakeHarness();pushed.run.event='push';assert.equal((await intakeK2a(context,pushed.runId,pushed.io)).status,'PASS_AUTHENTICATED_K2A_INTAKE');
});
test('wrong repository/SHA/attempt/digest/platform/missing originals and UNKNOWN never persist intake',async()=>{
  for(const mutate of [h=>h.run.repository.full_name='other/repository',h=>h.run.head_repository.id=10,h=>h.run.event='pull_request',h=>h.run.head_sha='b'.repeat(64),h=>h.run.status='in_progress',h=>h.run.path='other.yml',
    h=>h.artifacts[0].expired=true,h=>h.artifacts[0].digest='sha256:'+'0'.repeat(64),h=>h.artifacts.push({...h.artifacts[0]}),
    h=>delete h.raw['darwin-arm64']['recovery.json'],h=>h.raw['darwin-arm64']['fixture.json']=Buffer.from('{"status":"FAIL"}'),
    h=>h.io.freeze=async names=>Object.fromEntries(names.map(name=>[name,'0'.repeat(64)]))]){
    const h=intakeHarness();mutate(h);await assert.rejects(intakeK2a(context,h.runId,h.io));assert.equal(h.saved(),undefined);
  }
  const h=intakeHarness(),api=h.io.api;let count=0;h.io.api=async path=>{const row=await api(path);if(path.endsWith('/100')&&++count===2)row.run_attempt=3;return row;};
  await assert.rejects(intakeK2a(context,h.runId,h.io));assert.equal(h.saved(),undefined);
  for(const id of ['0','-1','../100','100;echo',''])await assert.rejects(intakeK2a(context,id,h.io));
});
test('GET credential stays on api.github.com; signed artifact redirect receives no Authorization',async()=>{
  const calls=[],transport=githubTransport('synthetic-intake-token',async(url,options)=>{calls.push({url,options});
    if(url.endsWith('/zip'))return new Response(null,{status:302,headers:{location:'https://owned.blob.core.windows.net/fixed/archive?sig=ephemeral'}});
    return new Response(url.includes('.blob.')?Buffer.from('zip'):JSON.stringify({ok:true}),{status:200});});
  await transport.api('/repos/'+REPOSITORY+'/actions/runs/100');await transport.archive(500);
  assert.ok(calls.every(row=>row.options.method==='GET'));assert.equal(calls[0].options.headers.Authorization,'Bearer synthetic-intake-token');
  assert.equal(calls[2].options.headers.Authorization,undefined);assert.equal(calls[2].options.redirect,'error');
  const malicious=githubTransport('synthetic',async()=>new Response(null,{status:302,headers:{location:'https://evil.example/steal'}}));
  await assert.rejects(malicious.archive(500),/HOST_REFUSED/);
});
