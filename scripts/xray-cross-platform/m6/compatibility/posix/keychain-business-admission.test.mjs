import test from 'node:test';
import assert from 'node:assert/strict';
import {join,dirname} from 'node:path';
import {mkdtemp,readFile,writeFile,rm,realpath,cp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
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
test('direct business CLI finishes module loading and rejects invalid prerequisites before native work',()=>{
  const entry=new URL('./keychain-fixture-ci.mjs',import.meta.url),nativeModule=new URL('./mac-keychain-compile.mjs',import.meta.url);
  // Stub only the hosted context assertion. Keep the actual entrypoint, its
  // CLI bootstrap and the complete admission import graph in a fresh process.
  const context={sourceCommit:'a'.repeat(64),platformKey:'darwin-'+process.arch,runId:'999',runAttempt:'1'};
  const hook=`import {registerHooks} from 'node:module';
    registerHooks({load(url,context,next){const result=next(url,context);
      if(url!==${JSON.stringify(nativeModule.href)})return result;
      const original=Buffer.from(result.source).toString(),pattern=/export function nativeContext\\(\\) \\{[\\s\\S]*?\\n\\}/;
      if(!pattern.test(original))throw Error('TEST_NATIVE_CONTEXT_NOT_FOUND');
      return {...result,source:original.replace(pattern,${JSON.stringify('export function nativeContext(){return '+JSON.stringify(context)+';}')})};}});`;
  const env={...process.env,M6_KEYCHAIN_PREREQUISITE_RUN_ID:'100',M6_KEYCHAIN_FAULT_RUN_IDS:'201,202,203,999'};
  for(const name of ['GH_TOKEN','GITHUB_TOKEN','XRAY_ENGINE_GITHUB_TOKEN','RELEASE_SUITE','M6_SINGLE_BUILD','M6_NORMAL_ATTEMPT'])delete env[name];
  const result=spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(hook),fileURLToPath(entry),'business'],
    {env,encoding:'utf8',windowsHide:true,timeout:15000,maxBuffer:65536});
  assert.ifError(result.error);assert.equal(result.signal,null);assert.equal(result.status,1,result.stderr);
  assert.doesNotMatch(result.stderr,/unsettled top-level await/);
  const failure=JSON.parse(result.stderr.trim());assert.equal(failure.status,'FAIL');assert.match(failure.error,/K3_DISTINCT_PRIOR_RUNS_REQUIRED/);
});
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
test('standard replays both same-release native proofs and binds an explicit baseline', async()=>{
  const f=await businessProtocolFixture();
  const ctx={...f.context,runId:'100',runAttempt:'2'};
  const selection=businessSelection(ctx,'100','',true,'v0.4.17');
  const run=f.apiRows.get('/repos/ice-juice/MultiZen_i18n/actions/runs/100');
  Object.assign(run,{path:'.github/workflows/release.yml',head_branch:'v0.4.18',
    head_repository:{...run.repository},status:'in_progress',conclusion:null});
  const result=await collectBusinessPrerequisites(ctx,selection,f.io);
  assert.equal(Object.keys(result.archives).length,2);
  assert.equal(result.admission.k2a.inventories[ctx.platformKey].length,3);
  const retained=local({...f,...result,context:ctx,selection});
  await verifyBusinessAdmission(ctx,retained.options);
  assert.throws(()=>businessSelection(ctx,'100','',true,'bad-tag'));
  assert.throws(()=>businessSelection(ctx,'100','201,202,203,204',true,'v0.4.17'));
  assert.throws(()=>businessSelection(ctx,'100','',true,'v0.4.17','3'));
  await assert.rejects(verifyBusinessAdmission(ctx,{...retained.options,selection:{...selection,baseline:'v0.4.16'}}));
});
test('full binds all eight isolated checks to the same producer and tag',async()=>{
  const f=await businessProtocolFixture({frozen:true});
  const result=await collectBusinessPrerequisites(f.context,f.selection,f.io);
  const retained=local({...f,...result});
  await verifyBusinessAdmission(f.context,retained.options);
  assert.equal(Object.keys(result.archives).length,10);
  f.apiRows.get('/repos/ice-juice/MultiZen_i18n/actions/runs/201').head_branch='v0.4.19';
  await assert.rejects(collectBusinessPrerequisites(f.context,f.selection,f.io),/FROZEN_FAULT_TAG_CHANGED/);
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
