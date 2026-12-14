import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {join,dirname,basename,resolve,relative} from 'node:path';
import {requireMacRuntimePass,validateCollectionIdentity,collect} from './ci.mjs';
import {here,paths,writeJson,json,hashBytes,MAX_JSON} from './mac-support.mjs';
const ctx={platformKey:'darwin-arm64',sourceCommit:'a'.repeat(64),runId:'123',runAttempt:'1'};
test('preparation PASS and startup with unknown crypto cannot become Mac B/D/B PASS',()=>{
  for(const result of ['PASS_DECLARED_DISABLED_PACKAGE_PREPARATION','RUNNING','FAIL','NOT_EXECUTED'])
    assert.throws(()=>requireMacRuntimePass({...ctx,kind:'M6_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP',result},ctx));
});
test('failure collection preserves the original freeze and requires separate Git binding for new sources',()=>{
  const original={...ctx,status:'PASS_NATIVE_IDENTITY',sourceSha256:{'old.mjs':'1'.repeat(64)}},originalHash='b'.repeat(64);
  const environment={...ctx,kind:'M6_MAC_DISABLED_ENVIRONMENT',status:'PASS_NATIVE_IDENTITY',originalEnvironmentSha256:originalHash,
    sourceSha256:{...original.sourceSha256,'new.mjs':'2'.repeat(64)},gitSourceObjects:{'old.mjs':'3'.repeat(64),'new.mjs':'4'.repeat(64)}};
  validateCollectionIdentity(environment,original,ctx,originalHash);
  for(const change of [v=>v.runAttempt='2',v=>delete v.gitSourceObjects['new.mjs'],v=>v.sourceSha256['old.mjs']='changed',v=>v.originalEnvironmentSha256='different']) {
    const value=structuredClone(environment);change(value);assert.throws(()=>validateCollectionIdentity(value,original,ctx,originalHash));
  }
});

test('full Mac source snapshot survives bounded compact writing, reading and byte-preserving collection',async t=>{
  const evidenceParent=resolve(here,'evidence');await mkdir(evidenceParent,{recursive:true});
  const evidence=await mkdtemp(join(evidenceParent,'test-source-')),owned=[evidence];
  const context={...ctx,platformKey:basename(evidence)},locations=paths(context);
  assert.equal(locations.evidence,evidence);
  t.after(async()=>{for(const directory of owned){assert.equal(basename(directory),context.platformKey);
    assert.ok(context.platformKey.startsWith('test-source-'));assert.equal(relative(dirname(directory),directory),context.platformKey);
    assert.ok([evidenceParent,resolve(here,'.runtime/upload'),resolve(here,'../posix/evidence/ci')].includes(dirname(directory)));
    await rm(directory,{recursive:true,force:true});}});
  await mkdir(dirname(locations.originalMac),{recursive:true});await mkdir(locations.originalMac);owned.push(locations.originalMac);
  const originalEnvironment={...context,status:'PASS_NATIVE_IDENTITY',sourceSha256:{'old.mjs':'1'.repeat(64)}},
    originalBytes=JSON.stringify(originalEnvironment)+'\n',originalHash=hashBytes(originalBytes),
    environment={...context,kind:'M6_MAC_DISABLED_ENVIRONMENT',status:'PASS_NATIVE_IDENTITY',originalEnvironmentSha256:originalHash,
      sourceSha256:originalEnvironment.sourceSha256,gitSourceObjects:{'old.mjs':'2'.repeat(64)}};
  await writeFile(join(locations.originalMac,'environment.json'),originalBytes);
  await writeFile(join(evidence,'original-mac-environment.json'),originalBytes);
  await writeJson(join(evidence,'environment.json'),environment);
  const files=Array.from({length:23321},(_,i)=>({path:'scripts/evidence/'+i+'/'+'x'.repeat(100)+'.json',mode:'100644',object:'a'.repeat(64),bytes:500,sha256:'b'.repeat(64)})),
    original={head:ctx.sourceCommit,tree:'c'.repeat(64),files,nativeFiles:[],refs:[]},path=join(evidence,'original-b.json');
  assert.ok(Buffer.byteLength(JSON.stringify(original,null,2)+'\n')>MAX_JSON);
  await assert.rejects(writeJson(path,original,{exclusive:true}),/EVIDENCE_JSON_TOO_LARGE:original-b.json/);
  await writeJson(path,original,{exclusive:true,compact:true});const bytes=await readFile(path);
  assert.ok(bytes.length<=MAX_JSON);assert.deepEqual(await json(path),original);
  await assert.rejects(writeJson(path,{...original,padding:'x'.repeat(MAX_JSON)},{compact:true}),/EVIDENCE_JSON_TOO_LARGE/);
  assert.deepEqual(await readFile(path),bytes,'A rejected write preserves the existing original');
  await assert.rejects(writeJson(path,original,{exclusive:true,compact:true}),{code:'EEXIST'});
  owned.push(locations.upload);await collect(context);
  const copied=await readFile(join(locations.upload,'original-b.json')),index=await json(join(locations.upload,'artifact-index.json'));
  assert.deepEqual(copied,bytes);assert.equal(index.status,'BOUNDED_REPORTS_ONLY');
  assert.deepEqual(index.files.find(row=>row.file==='original-b.json'),{file:'original-b.json',bytes:bytes.length,sha256:hashBytes(bytes)});
  const runtime=join(evidence,'runtime.json');await writeJson(runtime,{status:'NOT_EXECUTED'});
  assert.equal(await readFile(runtime,'utf8'),JSON.stringify({status:'NOT_EXECUTED'},null,2)+'\n');
  await writeFile(runtime,' '.repeat(MAX_JSON+1));await assert.rejects(json(runtime));
});
