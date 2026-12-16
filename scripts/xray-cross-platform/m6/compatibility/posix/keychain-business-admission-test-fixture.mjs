/** Synthetic ZIP/XML protocol fixtures; no native observations. */
import {crc32} from 'node:zlib';
import assert from 'node:assert/strict';
import {dirname,resolve,join} from 'node:path';
import {mkdir,readFile,writeFile,realpath} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {reduceFaultOriginals} from './keychain-fault-reduce.mjs';
import {PROOF_FILES} from './keychain-fault-admission.mjs';
import {freshFaultConfig} from './keychain-fault-ci.mjs';
import {RUN_ORIGINALS,EVIDENCE_ORIGINALS} from './keychain-fault-collect.mjs';
import {CASES,caseSpec} from './keychain-fault-contract.mjs';
import {normalK2aRaw,rawNormalK2aGraph,protocolFixture,recoveredReport,context as defaultContext,syntheticPlist,syntheticIdentityChain} from './keychain-fault-test-fixture.mjs';
import {TRANSITION_FILES} from './keychain-fault-identity.mjs';
import {digest} from './mac-keychain-compile.mjs';
import {REPOSITORY,WORKFLOW,RELEASE_WORKFLOW,artifactName} from './keychain-fault-intake.mjs';
import {BUSINESS_CASES,BUSINESS_TARGETS,FAULT_WORKFLOW,FROZEN_WORKFLOW,FAULT_STEPS,businessArtifactName} from './keychain-business-prerequisites.mjs';
import {decodeFaultOriginals} from './keychain-fault-archive.mjs';
import {collectBusinessPrerequisites,verifyBusinessAdmission,admissionBinding,recomputeBusinessClosure,verifyBusinessClosure} from './keychain-business-admission.mjs';
import {writeSyntheticProof} from './keychain-business-test-fixture.mjs';
import {FIXTURE_SOURCE_FILES} from './keychain-fixture-hooks.mjs';
function normalFixture(context,target,runId='100',runAttempt='2',sources){
  const graph=normalK2aRaw(target,runId,runAttempt).graph;
  for(const row of [graph.fixture,graph.environment,graph.recovery,graph.config.context])row.sourceCommit=context.sourceCommit;
  if(sources)for(const row of [graph.config,graph.fixture,graph.environment,graph.recovery])row.sourceSha256=sources;
  return rawNormalK2aGraph(graph,runId,runAttempt);
}
export function faultOriginals(caseId,{context: selectedContext,sourceSha256,producer}={}){
  const context=selectedContext??defaultContext;
  const current=normalFixture(context,context.platformKey,context.runId,context.runAttempt,sourceSha256),targets=Object.fromEntries(['darwin-x64','darwin-arm64'].map(target=>[target,normalFixture(context,target,'100','2',sourceSha256)])),
    raw={},decoded={},json=value=>Buffer.from(JSON.stringify(value,null,2)+'\n'),put=(name,value)=>{raw[name]=json(value);};
  const apiRun={id:100,run_attempt:2,repository:{id:9,full_name:REPOSITORY},head_repository:{id:9},head_sha:context.sourceCommit,path:WORKFLOW,event:'workflow_dispatch',status:'completed'},apiArtifacts=[],artifacts={};
  if (producer) Object.assign(apiRun,producer);
  for(const [index,target]of ['darwin-x64','darwin-arm64'].entries()){
    raw['intake-'+target+'.zip']=zipFixture(targets[target].raw);const sha=digest(raw['intake-'+target+'.zip']),proof=JSON.parse(targets[target].raw['proof.json']);
    decoded[target]={archiveSha256:sha,proofSha256:digest(targets[target].raw['proof.json']),proof,originals:proof.originals};
    artifacts[target]={id:500+index,name:artifactName(target,'2'),sha256:sha,proofSha256:decoded[target].proofSha256};
    apiArtifacts.push({id:500+index,name:artifactName(target,'2'),expired:false,size_in_bytes:raw['intake-'+target+'.zip'].length,digest:'sha256:'+sha,workflow_run:{id:100,head_sha:context.sourceCommit}});
    for(const name of PROOF_FILES)raw['prerequisite-'+target+'-'+name]=targets[target].raw[name];
  }
  const manifest={schemaVersion:1,kind:'M6_TWO_ARCHITECTURE_K2A_ORIGINALS',status:'PASS_AUTHENTICATED_K2A_INTAKE',repository:REPOSITORY,sourceCommit:context.sourceCommit,
    prerequisiteRunId:'100',prerequisiteRunAttempt:'2',apiRun,apiArtifacts,runApiSha256:digest(JSON.stringify(apiRun)),artifacts,
    targets:Object.fromEntries(Object.entries(targets).map(([target,value])=>[target,JSON.parse(value.raw['proof.json']).originals]))};
  put('intake-admission.json',manifest);
  const config=freshFaultConfig({current:current.graph,pair:{targets:{'darwin-x64':targets['darwin-x64'].graph,'darwin-arm64':targets['darwin-arm64'].graph}},
    manifestSha256:digest(raw['intake-admission.json']),nodeSha256:'f'.repeat(64)},context,caseId);
  config.projectRoot=resolve(dirname(fileURLToPath(import.meta.url)),'../../../../..');
  // Bind projectRoot before recalculating config digest; production configs already carry it.
  const {configSha256ForHooks:unused,...body}=config;config.configSha256ForHooks=digest((awaitStable(body)));
  const f=protocolFixture(caseId),journal=f.journal,cp=f.checkpoint;
  const audit=structuredClone(current.graph.fixture.sealedAudit),privateId={...audit.keychain,path:config.keychainPath,apiPath:config.keychainPath};
  audit.keychain=privateId;audit.firstMatchKeychain=privateId;audit.label=config.label;
  for(const key of ['user','effective'])audit.snapshot[key]=[privateId];for(const key of ['userDefault','effectiveDefault'])audit.snapshot[key]=privateId;
  for(const actor of [journal.owner,journal.guardian])actor.executable=config.pythonIdentity.runtime.path;
  if(journal.actors['40:4000'])journal.actors['40:4000'].executable=config.nodeExecutable;
  journal.privateIdentity=privateId;
  Object.assign(cp,config.fault,{context,configSha256:config.configSha256ForHooks});put('fault-checkpoint-journal.json',journal);cp.journalSha256=digest(raw['fault-checkpoint-journal.json']);put('fault-checkpoint-ready.json',cp);
  const injections=caseSpec(caseId).victims.map(role=>{const actor=cp.actors[role],before=[1,2].map(monotonicMs=>({actor,imageSha256:role==='worker'?config.fault.nodeSha256:config.pythonIdentity.runtime.sha256,monotonicMs,completedMonotonicMs:monotonicMs}));
    const row={role,actor,signal:'SIGKILL',sent:true,imageSha256:before[0].imageSha256,before,actionMonotonicMs:2,
      finalObservation:{actor,imageSha256:before[0].imageSha256,monotonicMs:2},after:{status:'absent',pid:actor.pid}};
    put('fault-action-'+role+'.json',{role,actor,signal:'SIGKILL',before,checkpointSha256:digest(raw['fault-checkpoint-ready.json'])});put('fault-stopped-'+role+'.json',row);return row;});
  put('fault-injection.json',{context,caseId,executionId:config.fault.executionId,nonce:config.fault.nonce,checkpointSha256:digest(raw['fault-checkpoint-ready.json']),journalSha256:cp.journalSha256,injections});
  const ack={schemaVersion:1,kind:'M6_KEYCHAIN_FAULT_RELEASE',action:'INJECTION_CONFIRMED',...Object.fromEntries(['caseId','executionId','nonce','checkpoint','sequence','journalSha256'].map(key=>[key,cp[key]])),
    checkpointSha256:digest(raw['fault-checkpoint-ready.json']),injectionSha256:digest(raw['fault-injection.json'])};put('fault-release.json',ack);
  if(!caseSpec(caseId).victims.includes('owner'))put('fault-release-consumed.json',{checkpointSha256:ack.checkpointSha256,injectionSha256:ack.injectionSha256});
  put('config.json',config);raw['config.plist']=syntheticPlist(config);
  const original=current.graph.original,recovery={...current.graph.recovery,configSha256:config.configSha256ForHooks,runDirectory:config.runDirectory,
    ownedGroupObservation:{groups:journal.ownedGroups,completeListingParsed:true,matchingActors:[],listingSha256:'a'.repeat(64)},
    ownerObservation:{pid:journal.owner.pid,status:'absent'},guardianObservation:{pid:journal.guardian.pid,status:'absent'},guardianFinalObservation:{pid:journal.guardian.pid,status:'absent'},
    actorObservations:Object.values(journal.actors).map(actor=>({pid:actor.pid,start:actor.start,observation:{pid:actor.pid,status:'absent'}}))};
  const environment={...current.graph.environment,configSha256:config.configSha256ForHooks,runDirectory:config.runDirectory};put('environment.json',environment);recovery.environmentSha256=digest(raw['environment.json']);
  put('recovery.json',recovery);put('cleanup.json',recovery.cleanup);put('original.json',original);put('journal.json',journal);
  put('sealed.json',sealedPolicy(audit));put('sealed-ready.json',{status:'SEALED',configSha256:config.configSha256ForHooks,sealedSha256:digest(raw['sealed.json']),owner:journal.owner,guardian:journal.guardian});
  const chain=syntheticIdentityChain(config,{...current.graph.fixture,sealedAudit:audit});Object.assign(raw,chain.raw);recovery.cleanup.creationPermissions=chain.cleanupPermissions;
  put('cleanup.json',recovery.cleanup);put('recovery.json',recovery);
  put('fixture.json',{...current.graph.fixture,sealedAudit:audit,creationPermissions:chain.creationPermissions,mode:'gate',status:caseSpec(caseId).victims.includes('owner')?'RUNNING':'FAIL',
    error:caseId==='KF03-guardian-before-worker'?'GUARDIAN_LOST_BEFORE_SIDE_EFFECT':'FAULT_INJECTION_CONFIRMED',nativeGate:{status:'NOT_EXECUTED',probes:[]}});
  raw['fixture-before-recovery.json']=raw['fixture.json'];
  decoded._localPlists=Object.fromEntries(['config.json','config.plist','fixture.json','keychain-create-intent.plist','created-keychain.plist',...TRANSITION_FILES].map(name=>[name,digest(raw[name])]));
  if(caseId==='KF01-owner-after-seal'||caseId==='KF02-worker-native-ready')put('guardian.json',{status:caseId==='KF01-owner-after-seal'?'OWNER_EXITED_RECOVERY_ONLY':'PASS_INDEPENDENT_RESTORE_OBSERVATION',cleanup:recovery.cleanup});
  if(caseId==='KF02-worker-native-ready'){put('probe-0-A.json',{status:'PAUSED_NATIVE_APPLICATION',requestCount:1,storage:{available:true,roundtrip:true},businessDataSaved:false});put('fault-worker-ready.json',{nonce:config.fault.nonce,configSha256:config.configSha256ForHooks});}
  const packages=Object.fromEntries(config.bundles.map(row=>[row.role,{evidence:{bundleInventorySha256:row.inventorySha256,executableSha256:'a'.repeat(64)},signature:{status:'PASS_MAC_ADHOC_SIGNATURE',
    ...(row.role==='A'?{verified:true,adHoc:true}:{checks:['bundle','core','host'].map(role=>({role,verified:true,adHoc:true}))})}}]));
  for(const name of ['packages-before.json','packages-after.json'])put(name,packages);for(const name of ['sources-before.json','sources-after.json'])put(name,config.sourceSha256);
  put('packages-at-checkpoint.json',Object.fromEntries(config.bundles.map(row=>[row.role,{executableSha256:'a'.repeat(64),signatureVerified:true,completeInventorySha256:row.inventorySha256}])));
  for(const name of PROOF_FILES)raw['k2a-'+name]=current.raw[name];put('admission.json',{context,manifestSha256:config.fault.admissionSha256,
    currentOriginalSha256:Object.fromEntries(PROOF_FILES.map(name=>[name,digest(current.raw[name])])),packages});
  const report={schemaVersion:1,kind:'M6_MAC_KEYCHAIN_FAULT_CASE',context,caseId,executionId:config.fault.executionId,expectedOutcome:'RESTORATION_VERIFIED',status:'IGNORE_THIS_STATUS',originals:{}};
  for(const name of [...RUN_ORIGINALS,...EVIDENCE_ORIGINALS])report.originals[name]=raw[name]?{path:'originals/'+name,sha256:digest(raw[name]),bytes:raw[name].length}:{status:'NOT_GENERATED',reason:'ABSENT_AT_COLLECTION'};
  return {raw,report,decoded};
}
import {stable as awaitStable,sealedPolicy} from './keychain-fixture-contract.mjs';
export function zipFixture(raw,{rename=name=>name,mode=0o100600}={}){
  const locals=[],centrals=[];let offset=0;
  for(const [name,bytes]of Object.entries(raw)){
    const filename=Buffer.from(rename(name)),local=Buffer.alloc(30),central=Buffer.alloc(46),crc=crc32(bytes);
    local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt32LE(crc,14);local.writeUInt32LE(bytes.length,18);local.writeUInt32LE(bytes.length,22);local.writeUInt16LE(filename.length,26);
    central.writeUInt32LE(0x02014b50);central.writeUInt16LE(0x0314,4);central.writeUInt16LE(20,6);central.writeUInt32LE(crc,16);central.writeUInt32LE(bytes.length,20);central.writeUInt32LE(bytes.length,24);
    central.writeUInt16LE(filename.length,28);central.writeUInt32LE((mode<<16)>>>0,38);central.writeUInt32LE(offset,42);locals.push(local,filename,bytes);centrals.push(central,filename);offset+=local.length+filename.length+bytes.length;
  }
  const directory=Buffer.concat(centrals),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(Object.keys(raw).length,8);end.writeUInt16LE(Object.keys(raw).length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...locals,directory,end]);
}
export async function faultArchive(caseId,context,sourceSha256,producer){
  const f=faultOriginals(caseId,{context,sourceSha256,producer}),decoded=await decodeFaultOriginals(f.raw),result=reduceFaultOriginals(f.report,f.raw,decoded);
  assert.equal(result.status,'PASS_RECOVERY_VERIFIED');
  Object.assign(f.report,{status:result.status,checkpointConfirmed:true,faultObserved:true,originalFixtureModified:false,restoreVerified:true,
    businessAcceptanceGranted:false,publicationAuthorized:false,writeIntentApiWindowsCovered:false,independentReduction:result});
  const json=value=>Buffer.from(JSON.stringify(value,null,2)+'\n'),files={};
  for(const name of EVIDENCE_ORIGINALS)files[name]=f.raw[name];
  files['case-report.json']=json(f.report);files['collection.json']=json(f.report);files['reduction.json']=json(result);
  for(const [name,ref]of Object.entries(f.report.originals))if(ref.path)files['originals/'+name]=f.raw[name];
  const packed=Object.fromEntries(Object.entries(files).map(([name,bytes])=>[f.report.executionId+'/'+name,bytes]));
  return {...f,files:packed,bytes:zipFixture(packed),decoded};
}
export async function businessProtocolFixture({context:providedContext={},sourceSha256:providedSources,frozen=false}={}){
  const context={...defaultContext,runId:'999',...providedContext},selection={k2aRunId:'100',faults:Object.fromEntries(BUSINESS_CASES.map((name,i)=>[name,String(201+i)]))},apiRows=new Map(),downloads=new Map(),faultFiles={};
  const sourceSha256=providedSources??normalK2aRaw().graph.config.sourceSha256;
  const run=(id,attempt=1,extra={})=>({id:Number(id),run_attempt:attempt,repository:{id:9,full_name:REPOSITORY},head_repository:{id:9},head_sha:context.sourceCommit,
    path:WORKFLOW,event:'workflow_dispatch',status:'completed',conclusion:'success',...extra});
  const putRun=value=>{const path='/repos/'+REPOSITORY+'/actions/runs/'+value.id;apiRows.set(path,value);apiRows.set(path+'/attempts/'+value.run_attempt,value);return path;};
  const normal=run(100,2),base=putRun(normal),normalRows=[];
  if(frozen){
    Object.assign(normal,{path:RELEASE_WORKFLOW,head_branch:'v0.4.18',head_repository:{...normal.repository},status:'in_progress',conclusion:null});
    selection.producerAttempt='2';
    Object.assign(context,{runId:'100',runAttempt:'2'});
  }
  for(const [i,target]of BUSINESS_TARGETS.entries()){
    const bytes=zipFixture(normalFixture(context,target,'100','2',sourceSha256).raw),id=500+i;downloads.set(id,bytes);
    normalRows.push({id,name:artifactName(target,2),expired:false,size_in_bytes:bytes.length,digest:'sha256:'+digest(bytes),workflow_run:{id:100,head_sha:context.sourceCommit}});
  }
  apiRows.set(base+'/artifacts?per_page=100&page=1',{total_count:2,artifacts:normalRows});
  for(const [i,caseId]of BUSINESS_CASES.entries()){
    const value=run(selection.faults[caseId],1,{path:FAULT_WORKFLOW,event:'push',head_branch:'ci/xray-keychain-fault/100/'+caseId}),path=putRun(value),jobs=[],artifacts=[];
    if(frozen) Object.assign(value,{path:FROZEN_WORKFLOW,event:'workflow_dispatch',head_branch:normal.head_branch,display_title:`release-100-2-${caseId}`});
    for(const [j,target]of BUSINESS_TARGETS.entries()){
      const ctx={...context,platformKey:target,arch:target.slice(7),runId:String(value.id),runAttempt:String(value.run_attempt)};
      const f=await faultArchive(caseId,ctx,sourceSha256,frozen ? normal : undefined),id=600+i*2+j;
      downloads.set(id,f.bytes);faultFiles[id]=f;
      jobs.push({id:900+i*2+j,run_id:value.id,run_attempt:1,head_sha:context.sourceCommit,name:(frozen?'':'KEYCHAIN FAULT / ')+'PRODUCT '+target,status:'completed',conclusion:'success',
        steps:FAULT_STEPS.map((name,index)=>({name,number:index+1,status:'completed',conclusion:'success'}))});
      artifacts.push({id,name:businessArtifactName(target,caseId,1),expired:false,size_in_bytes:f.bytes.length,digest:'sha256:'+digest(f.bytes),workflow_run:{id:value.id,head_sha:context.sourceCommit}});
    }
    apiRows.set(path+'/attempts/1/jobs?per_page=100&page=1',{total_count:2,jobs});apiRows.set(path+'/artifacts?per_page=100&page=1',{total_count:2,artifacts});
  }
  const io={api:async path=>{assert.ok(apiRows.has(path),path);return structuredClone(apiRows.get(path));},archive:async id=>{assert.ok(downloads.has(id));return downloads.get(id);},
    freeze:async names=>Object.fromEntries(names.map(name=>{assert.ok(sourceSha256[name],name);return [name,sourceSha256[name]];}))};
  return {context,selection,apiRows,downloads,faultFiles,sourceSha256,io};
}
export async function admittedProtocolFixture(){const fixture=await businessProtocolFixture();return {...fixture,...await collectBusinessPrerequisites(fixture.context,fixture.selection,fixture.io)};}
/** Materialize the actual fixed graphs for producer/retention tests; never native evidence. */
export async function writeSyntheticBusinessClosure(directory,{context:providedContext={},sourceSha256,subject,candidate,platformKey=providedContext.platformKey??'darwin-x64'}={}){
  directory=resolve(directory);await mkdir(directory,{recursive:true});directory=await realpath(directory);
  const here=dirname(fileURLToPath(import.meta.url)),sources={...sourceSha256};
  for(const name of FIXTURE_SOURCE_FILES){const key='scripts/xray-cross-platform/m6/compatibility/posix/'+name,hash=digest(await readFile(join(here,name)));
    if(sourceSha256)assert.equal(sources[key],hash,'SYNTHETIC_K3_SOURCE_MUST_MATCH_EXECUTING_MODULE');else sources[key]=hash;}
  const f=await businessProtocolFixture({context:{...providedContext,platformKey,arch:platformKey.slice(7)},sourceSha256:sources}),result=await collectBusinessPrerequisites(f.context,f.selection,f.io),
    admissionDirectory=join(directory,'admission'),businessDirectory=join(directory,'business-proof'),identityDirectory=join(admissionDirectory,'identity'),json=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
  await mkdir(join(admissionDirectory,'archives'),{recursive:true});await mkdir(identityDirectory);
  for(const [name,bytes]of Object.entries(result.archives))await writeFile(join(admissionDirectory,name),bytes);
  await writeFile(join(admissionDirectory,'admission.json'),json(result.admission));
  const options={directory:admissionDirectory,businessDirectory,read:async(path,max)=>{const bytes=await readFile(path);assert.ok(bytes.length>0&&bytes.length<=max);return bytes;},
    freeze:f.io.freeze,env:{},selection:f.selection},admitted=await verifyBusinessAdmission(f.context,options);
  let config,chain;
  const business=await writeSyntheticProof(businessDirectory,{context:f.context,platformKey,sourceSha256:sources,subject,candidate,mutate:(name,value)=>{
    if(name==='config.json'){value.businessPrerequisites=admissionBinding(admitted);const {configSha256ForHooks:unused,...body}=value;value.configSha256ForHooks=digest(awaitStable(body));config=value;}
    if(name==='fixture.json'){
      // Existing business fixture already supplies every strict ACL and native probe assertion.
      chain=syntheticIdentityChain(config,value);value.creationPermissions=chain.creationPermissions;
      value.cleanup.creationPermissions=chain.cleanupPermissions;value.guardianEvidence.cleanup.creationPermissions=chain.cleanupPermissions;
    }
    if(name==='recovery.json')value.cleanup.creationPermissions=chain.cleanupPermissions;
  }});
  const identity={};for(const [name,field]of Object.entries({'config.json':'configFile','environment.json':'environmentReport','fixture.json':'fixtureReport','recovery.json':'recoveryReport',
    'sealed-ready.json':'sealedReadyReport','sealed.json':'sealedPolicyReport','original.json':'originalConfigurationReport'}))identity[name]=await readFile(join(businessDirectory,business.proof[field].path));
  identity['config.plist']=syntheticPlist(config);identity['cleanup.json']=json(business.values['fixture.json'].cleanup);identity['guardian.json']=json(business.values['fixture.json'].guardianEvidence);Object.assign(identity,chain.raw);
  for(const [name,bytes]of Object.entries(identity))await writeFile(join(identityDirectory,name),bytes);
  const closure=await recomputeBusinessClosure(f.context,options);await writeFile(join(admissionDirectory,'closure.json'),json(closure));await verifyBusinessClosure(f.context,options);
  return {...business,directory,admissionDirectory,businessDirectory,context:f.context,sources,closure,admission:result.admission,selection:f.selection,options};
}
