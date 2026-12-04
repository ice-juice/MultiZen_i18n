import test from 'node:test';
import assert from 'node:assert/strict';
import {join,dirname} from 'node:path';
import {mkdtemp,readFile,writeFile,rm,realpath,cp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {BUSINESS_CASES,FAULT_STEPS,businessSelection,validateFaultRun,validateFaultJobs,selectFaultArtifacts,noBusinessToken} from './keychain-business-prerequisites.mjs';
import {decodeBusinessFaultArtifact} from './keychain-business-artifact.mjs';
import {collectBusinessPrerequisites,verifyBusinessAdmission,intakeBusinessPrerequisites,businessAdmissionDirectory,admissionBinding,verifyBusinessClosure} from './keychain-business-admission.mjs';
import {prepareFixtureDirectory} from './keychain-fixture-ci.mjs';
import {businessProtocolFixture,admittedProtocolFixture,zipFixture,writeSyntheticBusinessClosure} from './keychain-business-admission-test-fixture.mjs';
import {ROOT_REFS,validateProofShape} from './keychain-business-gate.mjs';
import {PROOF_FILES} from './keychain-fault-admission.mjs';
import {digest} from './mac-keychain-compile.mjs';
import {githubTransport} from './keychain-fault-intake.mjs';
const json=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
let complete;
const example=async()=>complete??=await admittedProtocolFixture();
function local(f){const directory=businessAdmissionDirectory(f.context),files=new Map([[join(directory,'admission.json'),json(f.admission)],...Object.entries(f.archives).map(([name,bytes])=>[join(directory,name),bytes])]);
  return {files,options:{env:{},selection:f.selection,freeze:f.io.freeze,read:async(path,max)=>{assert.ok(files.has(path),path);const bytes=files.get(path);assert.ok(bytes.length<=max);return bytes;}}};}

test('K3 recomputes two normal and eight real nested ZIP/XML fault artifacts without execution or network',async()=>{
  const f=await example(),l=local(f),result=await verifyBusinessAdmission(f.context,l.options);
  assert.equal(Object.keys(f.archives).length,10);assert.equal(Object.keys(result.admission.faults).length,4);
  assert.equal(result.admissionSha256,digest(json(f.admission)));assert.equal(result.admission.publicationAuthorized,false);
});
test('K3 selection requires ordered four distinct completed prior runs',()=>{
  const ctx={sourceCommit:'a'.repeat(64),platformKey:'darwin-x64',arch:'x64',runId:'999',runAttempt:'1'};
  assert.equal(businessSelection(ctx,'100','201,202,203,204').faults[BUSINESS_CASES[0]],'201');
  for(const ids of ['201,202,203','201,202,203,204,205','201,201,203,204','100,202,203,204','201,202,203,999','0,202,203,204','201,202,203, 204'])assert.throws(()=>businessSelection(ctx,'100',ids));
});
test('K3 run/job/step/artifact metadata rejects wrong identity, failed originals and changed attempts',async()=>{
  const f=await example(),caseId=BUSINESS_CASES[0],base='/repos/ice-juice/MultiZen_i18n/actions/runs/201',run=f.apiRows.get(base),jobs=f.apiRows.get(base+'/attempts/1/jobs?per_page=100&page=1').jobs,
    rows=f.apiRows.get(base+'/artifacts?per_page=100&page=1').artifacts;
  for(const mutate of [x=>x.repository.full_name='foreign/repo',x=>x.head_repository.id=10,x=>x.head_sha='b'.repeat(64),x=>x.path='.github/workflows/foreign.yml',
    x=>x.head_branch='ci/xray-keychain-fault/100/'+BUSINESS_CASES[1],x=>x.status='in_progress',x=>x.conclusion='failure',x=>x.run_attempt=0]){
    const changed=structuredClone(run);mutate(changed);assert.throws(()=>validateFaultRun(changed,f.context,f.selection,caseId));}
  for(const mutate of [x=>x.pop(),x=>x.push(x[0]),x=>x[0].run_attempt=2,x=>x[0].head_sha='b'.repeat(64),x=>x[0].conclusion='failure',
    x=>x[0].steps[0].conclusion='skipped',x=>x[0].steps[0].name=FAULT_STEPS[1],x=>x[0].name='PRODUCT darwin-x64']){
    const changed=structuredClone(jobs);mutate(changed);assert.throws(()=>validateFaultJobs(changed,f.context,run,caseId));}
  for(const mutate of [x=>x.pop(),x=>x.push(x[0]),x=>x[0].expired=true,x=>x[0].digest='invalid',x=>x[0].workflow_run.head_sha='b'.repeat(64),x=>x[0].size_in_bytes=97*1024*1024]){
    const changed=structuredClone(rows);mutate(changed);assert.throws(()=>selectFaultArtifacts(changed,f.context,run,caseId));}
});
test('K3 refuses original FAIL even with successful collection, unknown recovery, aliases and extra files',async()=>{
  const f=await example(),sample=f.faultFiles[600],prefix=sample.report.executionId+'/',ctx=sample.report.context;
  for(const mutate of [files=>{const r=JSON.parse(files[prefix+'case-report.json']);r.status='FAIL_RECOVERY_UNKNOWN';files[prefix+'case-report.json']=json(r);},
    files=>{files[prefix+'originals/recovery.json']=json({status:'FAIL_CLEANUP_UNKNOWN'});},files=>files[prefix+'unapproved.json']=json({}),
    files=>files[prefix+'originals/private.keychain-db']=Buffer.from('refuse'),files=>delete files[prefix+'originals/keychain-03-partition-complete.plist']]){
    const files={...sample.files};mutate(files);await assert.rejects(decodeBusinessFaultArtifact(zipFixture(files),{context:ctx,caseId:BUSINESS_CASES[0],k2aRunId:'100'}));}
  for(const options of [{rename:name=>'../'+name},{mode:0o120777},{rename:()=>prefix+'fixture.json'}])await assert.rejects(decodeBusinessFaultArtifact(zipFixture(sample.files,options),{context:ctx,caseId:BUSINESS_CASES[0],k2aRunId:'100'}));
  await assert.rejects(decodeBusinessFaultArtifact(sample.bytes,{context:ctx,caseId:BUSINESS_CASES[0],k2aRunId:'101'}));
});
test('K3 local replay rejects changed archive/source/current run/selection and tokens',async()=>{
  const f=await example();
  {const l=local(f),name=[...l.files.keys()].find(x=>x.endsWith('.zip'));l.files.set(name,Buffer.from('changed'));await assert.rejects(verifyBusinessAdmission(f.context,l.options));}
  {const l=local(f);l.options.freeze=async names=>Object.fromEntries(names.map(name=>[name,'0'.repeat(64)]));await assert.rejects(verifyBusinessAdmission(f.context,l.options));}
  await assert.rejects(verifyBusinessAdmission({...f.context,runId:'1000'},local(f).options));
  await assert.rejects(verifyBusinessAdmission(f.context,{...local(f).options,selection:{...f.selection,k2aRunId:'101'}}));
  for(const name of ['GH_TOKEN','GITHUB_TOKEN','XRAY_ENGINE_GITHUB_TOKEN']){assert.throws(()=>noBusinessToken({[name]:'token'}));await assert.rejects(verifyBusinessAdmission(f.context,{...local(f).options,env:{[name]:'token'}}));}
});
test('K3 intake rejects download digest mismatch and late rerun before any persisted admission',async()=>{
  const f=await example();let writes=0;
  await assert.rejects(intakeBusinessPrerequisites(f.context,f.selection,{...f.io,archive:async()=>Buffer.from('wrong'),mkdir:async()=>writes++,write:async()=>writes++}));assert.equal(writes,0);
  let visits=0;await assert.rejects(collectBusinessPrerequisites(f.context,f.selection,{...f.io,api:async path=>{const value=await f.io.api(path);
    if(path.endsWith('/runs/201')&&++visits>1)value.run_attempt=2;return value;}}),/K3_API_STATE_CHANGED_DURING_INTAKE/);
});
test('business admission precedes evidence directory and lease creation; standalone normal gate remains independent',async()=>{
  const f=await example();let created=0;
  await assert.rejects(prepareFixtureDirectory('business',f.context,{verify:async()=>{throw Error('MISSING_K3_ADMISSION');},make:async()=>created++}),/MISSING_K3_ADMISSION/);assert.equal(created,0);
  const normal=await prepareFixtureDirectory('gate',f.context,{verify:async()=>{throw Error('must not be called');},make:async()=>created++,list:async()=>[]});assert.equal(created,1);assert.equal(normal.businessPrerequisites,undefined);
  const admitted=await verifyBusinessAdmission(f.context,local(f).options),business=await prepareFixtureDirectory('business',f.context,{verify:async()=>admitted,make:async()=>created++,list:async()=>[]});
  assert.deepEqual(business.businessPrerequisites,admissionBinding(admitted));
  await assert.rejects(prepareFixtureDirectory('business',f.context,{verify:async()=>admitted,make:async()=>{},list:async()=>['fixture.json']}),/FRESH_FIXTURE_EVIDENCE_REQUIRED/);
});
test('archive bound extension preserves GET-only API credentials and strips credentials on storage redirect',async()=>{
  const calls=[],transport=githubTransport('synthetic-token',async(url,options)=>{calls.push({url,options});return calls.length===1?{status:302,headers:new Map([['location','https://example.blob.core.windows.net/fault.zip?signature=synthetic']])}:{status:200,body:(async function*(){yield Buffer.from('zip');})()};});
  assert.equal((await transport.archive(7,96*1024*1024)).toString(),'zip');assert.ok(calls.every(x=>x.options.method==='GET'));
  assert.equal(calls[0].options.headers.Authorization,'Bearer synthetic-token');assert.equal(calls[1].options.headers.Authorization,undefined);
  await assert.rejects(transport.archive(7,97*1024*1024),/GITHUB_ARCHIVE_BOUND/);
});
test('K3 closure binds all current business and identity originals, relocates, and preserves the exact legacy proof shape',async()=>{
  const parent=await realpath(tmpdir()),directory=await realpath(await mkdtemp(join(parent,'k3-closure-')));
  try{
    const f=await writeSyntheticBusinessClosure(join(directory,'original')),result=await verifyBusinessClosure(f.context,f.options);
    assert.equal(result.closure.publicationAuthorized,false);assert.equal(Object.keys(result.closure.identityOriginals).length,PROOF_FILES.length);
    assert.equal(ROOT_REFS.length,10);validateProofShape(f.proof);
    const copy=join(directory,'relocated');await cp(join(directory,'original'),copy,{recursive:true});
    const options={...f.options,directory:join(copy,'admission'),businessDirectory:join(copy,'business-proof')};
    assert.deepEqual((await verifyBusinessClosure(f.context,options)).closure,result.closure);
    for(const [path,transform]of [
      [join(options.directory,'closure.json'),value=>({...value,admissionSha256:'0'.repeat(64)})],
      [join(options.businessDirectory,'raw/config.json'),value=>({...value,businessPrerequisites:{}})],
      [join(options.directory,'identity/keychain-03-partition-complete.plist'),()=>Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict/></plist>')],
      [join(options.directory,'identity/recovery.json'),value=>({...value,status:'FAIL_CLEANUP_UNKNOWN'})]]){
      const original=await readFile(path),changed=path.endsWith('.plist')?transform():json(transform(JSON.parse(original)));
      await writeFile(path,changed);await assert.rejects(verifyBusinessClosure(f.context,options));await writeFile(path,original);
    }
  }finally{assert.equal(dirname(directory),parent);await rm(directory,{recursive:true,force:true});}
});
