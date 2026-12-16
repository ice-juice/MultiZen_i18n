import test from 'node:test';
import assert from 'node:assert/strict';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {reduceFaultOriginals,verifyLeaseContinuity} from './keychain-fault-reduce.mjs';
import {PROOF_FILES} from './keychain-fault-admission.mjs';
import {freshFaultConfig} from './keychain-fault-ci.mjs';

test('only the login database inode may rotate between completed, independent leases',()=>{
  const path='/Users/runner/Library/Keychains/login.keychain-db';
  const snapshot=ino=>{
    const login={path,apiPath:path,ino,dev:'16777220',mode:420,uid:501};
    return {user:[{...login}],effective:[{...login}],userDefault:{...login},effectiveDefault:{...login},
      system:[{path:'/Library/Keychains/System.keychain',ino:'25'}],common:[],dynamic:[]};
  };
  const initial=snapshot('12888131291'),next=snapshot('12888220299');
  verifyLeaseContinuity(initial,next,501);
  assert.notDeepEqual(initial,next);
  for(const change of [x=>x.user[0].uid=0,x=>x.user[0].mode=511,x=>x.effective[0].ino='44',
    x=>x.effectiveDefault.path='/other',x=>x.system[0].ino='26',x=>x.user.push({...x.user[0]})]){
    const changed=structuredClone(next);
    change(changed);
    assert.throws(()=>verifyLeaseContinuity(initial,changed,501));
  }
});
import {RUN_ORIGINALS,EVIDENCE_ORIGINALS} from './keychain-fault-collect.mjs';
import {CASES,caseSpec} from './keychain-fault-contract.mjs';
import {normalK2aRaw,protocolFixture,recoveredReport,context,syntheticPlist,syntheticIdentityChain} from './keychain-fault-test-fixture.mjs';
import {TRANSITION_FILES} from './keychain-fault-identity.mjs';
import {digest} from './mac-keychain-compile.mjs';
import {REPOSITORY,WORKFLOW,artifactName} from './keychain-fault-intake.mjs';
function fixture(caseId){
  const current=normalK2aRaw('darwin-x64',context.runId,context.runAttempt),targets=Object.fromEntries(['darwin-x64','darwin-arm64'].map(target=>[target,normalK2aRaw(target)])),
    raw={},decoded={},json=value=>Buffer.from(JSON.stringify(value,null,2)+'\n'),put=(name,value)=>{raw[name]=json(value);};
  const apiRun={id:100,run_attempt:2,repository:{id:9,full_name:REPOSITORY},head_repository:{id:9},head_sha:context.sourceCommit,path:WORKFLOW,event:'workflow_dispatch',status:'completed'},apiArtifacts=[],artifacts={};
  for(const [index,target]of ['darwin-x64','darwin-arm64'].entries()){
    raw['intake-'+target+'.zip']=Buffer.from('PK\x03\x04 synthetic metadata '+target);const sha=digest(raw['intake-'+target+'.zip']),proof=JSON.parse(targets[target].raw['proof.json']);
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
test('four independent reducers derive only recovery qualification from exact originals',()=>{
  for(const caseId of Object.keys(CASES)){const f=fixture(caseId),result=reduceFaultOriginals(f.report,f.raw,f.decoded);assert.equal(result.status,'PASS_RECOVERY_VERIFIED');assert.equal(result.reportStatusTrusted,false);assert.equal(result.businessAcceptanceGranted,false);}
});
test('missing/rehashed/foreign run/source/artifact/unknown recovery cannot be repaired by report PASS',()=>{
  for(const mutate of [f=>delete f.raw['fault-checkpoint-journal.json'],f=>f.raw['fixture.json']=Buffer.from('{"status":"PASS"}'),
    f=>f.decoded['darwin-x64'].archiveSha256='0'.repeat(64),f=>f.decoded['darwin-arm64'].originals['fixture.json']='0'.repeat(64),
    f=>{const value=JSON.parse(f.raw['recovery.json']);value.status='FAIL_CLEANUP_UNKNOWN';f.raw['recovery.json']=Buffer.from(JSON.stringify(value));f.report.originals['recovery.json']={path:'originals/recovery.json',sha256:digest(f.raw['recovery.json']),bytes:f.raw['recovery.json'].length};},
    f=>f.report.context={...context,runId:'999'}]){
    const f=fixture('KF01-owner-after-seal');f.report.status='PASS_RECOVERY_VERIFIED';mutate(f);let result;try{result=reduceFaultOriginals(f.report,f.raw,f.decoded);}catch{continue;}assert.notEqual(result.status,'PASS_RECOVERY_VERIFIED');}
});

test('KF02 recovery must retain every checkpoint actor and group even when reduced observations are self-consistent',()=>{
  const write=(f,name,value)=>{f.raw[name]=Buffer.from(JSON.stringify(value)+'\n');f.report.originals[name]={path:'originals/'+name,sha256:digest(f.raw[name]),bytes:f.raw[name].length};};
  for(const mutate of [(journal,recovery)=>{delete journal.actors['50:5000'];recovery.actorObservations=recovery.actorObservations.filter(row=>row.pid!==50);},
    (journal,recovery)=>{journal.ownedGroups=[40];recovery.ownedGroupObservation.groups=[40];},
    journal=>journal.actors['50:5000'].ppid=30,journal=>journal.actors['50:5000'].pgid=40,
    journal=>journal.actors['50:5000'].executable='/foreign/image']){
    const f=fixture('KF02-worker-native-ready'),journal=JSON.parse(f.raw['journal.json']),recovery=JSON.parse(f.raw['recovery.json']);
    mutate(journal,recovery);write(f,'journal.json',journal);write(f,'recovery.json',recovery);
    assert.throws(()=>reduceFaultOriginals(f.report,f.raw,f.decoded),/CHECKPOINT_ACTOR_DROPPED|CHECKPOINT_GROUP_DROPPED|FAULT_ACTOR/);}
  const f=fixture('KF02-worker-native-ready'),journal=JSON.parse(f.raw['journal.json']),recovery=JSON.parse(f.raw['recovery.json']);
  const helper={...journal.actors['50:5000'],pid:70,pgid:70,ppid:20,start:'7000',children:[]};
  journal.actors['70:7000']=helper;journal.ownedGroups.push(70);journal.actors['50:5000'].children=[];
  recovery.actorObservations.push({pid:70,start:'7000',observation:{pid:70,status:'absent'}});recovery.ownedGroupObservation.groups.push(70);
  write(f,'journal.json',journal);write(f,'recovery.json',recovery);
  assert.equal(reduceFaultOriginals(f.report,f.raw,f.decoded).status,'PASS_RECOVERY_VERIFIED');
});
