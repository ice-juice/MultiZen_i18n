/** All fixtures are synthetic metadata; no native command or Keychain is used. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {writeSyntheticProof} from './keychain-business-test-fixture.mjs';
import {readProofBundle,validateBusinessEvidence,inputHashes,BUSINESS_GATE_STATUS} from './keychain-business-gate.mjs';
const withFixture=async(work,options={})=>{const dir=await mkdtemp(join(tmpdir(),'m6-keychain-business-contract-'));try{return await work(await writeSyntheticProof(dir,options));}finally{await rm(dir,{recursive:true,force:true});}};
const validate=f=>validateBusinessEvidence(f.proof,f.raw,inputHashes(f.proof),f.sources);
test('both native target schemas bind eighteen original audits and two complete business reports after recovery',async()=>{
  for(const platformKey of ['darwin-x64','darwin-arm64'])await withFixture(async f=>{
    assert.equal(f.gate.status,BUSINESS_GATE_STATUS);assert.deepEqual(f.gate.auditCounts,{roundtrip:10,disabled:8});
    assert.deepEqual(f.gate.stageCounts,{roundtrip:4,disabled:3});assert.notEqual(f.gate.configSha256,f.gate.configFileSha256);
    assert.equal(f.gate.inputSha256.business.disabled.gateReport,f.proof.business.disabled.gateReport.sha256);
    for(const field of ['applicationFirstSystemItemCreateCovered','existingLoginItemUpgradeCovered','developerIdNoPromptCovered','installerSemverValidationComplete','publicationAuthorized'])assert.equal(f.gate[field],false);
    const reread=await readProofBundle(f.directory,f.proof);assert.deepEqual(validateBusinessEvidence(f.proof,reread,inputHashes(f.proof),f.sources),f.gate);
  },{platformKey});
});
test('fixture FAIL plus recovery PASS and a K2-only gate never become business acceptance',async()=>{
  for(const mutation of [v=>v.status='FAIL',v=>v.mode='gate',v=>v.business.pop(),v=>v.nativeGate.status='FAIL'])
    await withFixture(f=>assert.throws(()=>validate(f)),{includeGate:false,mutate:(name,value)=>{if(name==='fixture.json')mutation(value);}});
});
test('shared release fixtures bind caller context and exact six-field B before generating any raw hash edges',async()=>{
  const subject=Object.fromEntries(['executableSha256','appAsarSha256','runtimeManifestSha256','coreSha256','hostSha256','packagedSqliteSha256'].map((key,index)=>[key,String(index+1).repeat(64)]));
  await withFixture(f=>{
    assert.equal(f.gate.sourceCommit,'b'.repeat(64));assert.equal(f.gate.runId,'9876');assert.equal(f.gate.runAttempt,'3');
    for(const [key,value]of Object.entries(subject))assert.equal(f.raw.admissionReports.b[key],value);
    assert.deepEqual(validate(f),f.gate);
  },{context:{sourceCommit:'b'.repeat(64),runId:'9876',runAttempt:'3'},subject});
});
test('unknown restoration, live original actors, changed run/source or missing recovery fail closed',async()=>{
  for(const mutation of [v=>v.status='NOT_REQUIRED',v=>v.cleanup.restoreVerified=false,v=>v.fixtureStatusModified=true,
    v=>v.guardianStoppedVerified=false,v=>v.guardianFinalObservation={pid:101,status:'running',start:'1001'},
    v=>v.environmentSha256='f'.repeat(64),v=>v.runAttempt='9',v=>v.sourceSha256={'foreign.mjs':'f'.repeat(64)}])
    await withFixture(f=>assert.throws(()=>validate(f)),{includeGate:false,mutate:(name,value)=>{if(name==='recovery.json')mutation(value);}});
});
test('rehashed audit metadata still needs the exact original sealed ACL and identity',async()=>{
  for(const mutation of [v=>v.acl.entries[1].subject.payload.Partitions.push('apple-tool:'),v=>v.itemCount=2,
    v=>v.snapshot.userDefault={path:'/login.keychain-db'},v=>v.keychain.ino='other'])
    await withFixture(f=>assert.throws(()=>validate(f)),{includeGate:false,mutate:(name,value)=>{if(name==='roundtrip/audit-4.json')mutation(value);}});
});
test('missing reordered duplicate or unbound hooks cannot be replaced by report PASS',async()=>{
  for(const mutation of [v=>v.keychainFixture.stageAudits.pop(),v=>v.keychainFixture.stageAudits.reverse(),
    v=>v.keychainFixture.stageAudits[1].auditReport.path=v.keychainFixture.stageAudits[0].auditReport.path,
    v=>v.keychainFixture.configSha256='f'.repeat(64),v=>delete v.keychainFixture,v=>v.keychainFixture.applicationFirstSystemItemCreateCovered=true])
    await withFixture(f=>assert.throws(()=>validate(f)),{includeGate:false,mutate:(name,value)=>{if(name==='disabled/runtime.json')mutation(value);}});
});
test('original business traffic, ciphertext, signature, account and command log gates remain mandatory',async()=>{
  const edits=[['roundtrip/runtime.json',v=>v.stages[3].requests[0].xrayPeerRequests=0],
    ['disabled/runtime.json',v=>v.stages[1].requests[0].errorCode='TIMEOUT'],
    ['disabled/runtime.json',v=>v.stages[0].account.homeSha256='f'.repeat(64)],
    ['disabled/runtime.json',v=>v.stages[2].signatureAfter.status='FAIL'],
    ['disabled/commands.json',v=>v.pop()],['disabled/commands.json',v=>v[2].log.sha256='f'.repeat(64)],
    ['disabled/gate.json',v=>v.runtimeSha256='f'.repeat(64)],['fixture.json',v=>v.business[0].reportSha256='f'.repeat(64)],
    ['d-preparation.json',v=>v.source.soleParent='f'.repeat(64)],['d-preparation.json',v=>v.source.status='FAIL'],['audit-final-business.json',v=>v.itemCount=2]];
  for(const [file,mutation]of edits)await withFixture(f=>assert.throws(()=>validate(f)),{includeGate:false,mutate:(name,value)=>{if(name===file)mutation(value);}});
});
test('bundle reader rejects changed raw bytes, wrapper traversal and absent audit files',async()=>{
  await withFixture(async f=>{
    const path=join(f.directory,f.proof.fixtureReport.path);const bytes=await readFile(path);await writeFile(path,Buffer.concat([bytes,Buffer.from(' ')]));
    await assert.rejects(readProofBundle(f.directory,f.proof),/RETAINED_RAW_BYTES_CHANGED/);
    await writeFile(path,bytes);f.proof.configFile.path='../outside.json';await assert.rejects(readProofBundle(f.directory,f.proof));
  });
});
