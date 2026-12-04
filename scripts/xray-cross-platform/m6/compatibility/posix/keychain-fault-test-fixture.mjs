/** Synthetic protocol values only: no native observations or qualifications. */
import {join,resolve} from 'node:path';
import {caseSpec,faultLayout,FAULT_SCENARIO,BUDGETS,FAULT_SOURCE_FILES} from './keychain-fault-contract.mjs';
import {syntheticSecurity} from './keychain-business-test-fixture.mjs';
import {SCENARIO} from './keychain-fixture-contract.mjs';
export const root=resolve('synthetic-fault-protocol'),here=join(root,'scripts/xray-cross-platform/m6/compatibility/posix');
export const context={sourceCommit:'a'.repeat(64),platformKey:'darwin-x64',runId:'123',runAttempt:'1',arch:'x64'};
export const executionId='12345678-1234-4123-8123-123456789abc';
export function protocolFixture(caseId='KF01-owner-after-seal'){
  const spec=caseSpec(caseId),paths=faultLayout(here,context,caseId,executionId);
  const config={context,runDirectory:paths.run,output:join(paths.outputDir,'fixture.json'),keychainPath:join(paths.run,'private.keychain-db'),
    configSha256ForHooks:'b'.repeat(64),uid:501,nodeExecutable:join(root,'node'),pythonIdentity:{runtime:{path:join(root,'python-native'),sha256:'f'.repeat(64)}},
    fault:{schemaVersion:1,scenario:FAULT_SCENARIO,caseId,executionId,nonce:'c'.repeat(64),checkpoint:spec.checkpoint,
      expectedOutcome:'RESTORATION_VERIFIED',checkpointTimeoutMs:BUDGETS.checkpointMs,victims:[...spec.victims],admissionSha256:'d'.repeat(64),
      nodeSha256:'f'.repeat(64),currentJobK2aVerified:true,twoArchitectureK2aVerified:true,businessAllowed:false}};
  const actor=(pid,ppid,executable)=>({status:'running',pid,ppid,uid:501,pgid:pid,start:String(pid*100),executable,children:[]});
  const owner=actor(20,10,config.pythonIdentity.runtime.path),guardian=actor(30,20,config.pythonIdentity.runtime.path),worker=actor(40,20,config.nodeExecutable),application=actor(50,40,join(root,'A.app/Contents/MacOS/MultiZen'));
  application.pgid=40;worker.children=[50];
  const workerCase=spec.victims.includes('worker');
  const journal={owner,guardian,ownedGroups:workerCase?[40]:[],privateIdentity:{path:config.keychainPath,dev:'1',ino:'2'},completed:['create','select-default','select-search'],intent:null,
    workerLaunchPending:null,nativeHelperLaunchPending:null,partitionLaunchPending:null,actors:workerCase?{'40:4000':worker,'50:5000':application}:{}};
  const checkpoint={schemaVersion:1,kind:'M6_KEYCHAIN_FAULT_CHECKPOINT',context,...config.fault,sequence:1,state:'PAUSED',monotonicDeadlineNs:'999999999999999999',
    configSha256:config.configSha256ForHooks,journalSha256:'e'.repeat(64),privateIdentityKnown:true,actors:workerCase?{owner,guardian,worker}:{owner,guardian},workerNativeReady:workerCase,workerActors:workerCase?[application]:[]};
  return {config,journal,checkpoint,paths};
}
export function recoveredReport(caseId){
  const f=protocolFixture(caseId),report={caseId,checkpointConfirmed:true,faultObserved:true,originalFixtureModified:false,originalFixtureStatus:'FAIL',
    sourcesUnchanged:true,guardianLossBeforeNextSideEffect:true,packagesUnchanged:true,originalConfigurationMatched:true,unregisteredActorSeen:false,
    recovery:{status:'PASS_INDEPENDENT_KEYCHAIN_RECOVERY',fixtureStatusModified:false,originalConfigurationVerified:true,privateKeychainAbsenceVerified:true,
      ownedActorsStoppedVerified:true,guardianStoppedVerified:true,cleanup:{restoreVerified:true,privateKeychainDeletionVerified:true,allOwnedActorsStopped:true}},
    injections:caseSpec(caseId).victims.map(role=>{const actor=f.checkpoint.actors[role];return {role,actor,signal:'SIGKILL',sent:true,actionMonotonicMs:2,imageSha256:'f'.repeat(64),
      before:[1,2].map(monotonicMs=>({actor:{...actor},imageSha256:'f'.repeat(64),monotonicMs})),after:{pid:actor.pid,status:'absent'}};})};
  return {f,report};
}
export function k2a(platformKey){
  const {identities,original,audit}=syntheticSecurity(),identity={...context,platformKey,arch:platformKey.slice(7)},sourceSha256=Object.fromEntries(
    ['mac-keychain-fixture.c','mac-keychain-lease.py',...FAULT_SOURCE_FILES].map(name=>['scripts/xray-cross-platform/m6/compatibility/posix/'+name,'f'.repeat(64)]));
  const cleanup={restoreVerified:true,privateKeychainDeletionVerified:true,allOwnedActorsStopped:true,guardianObservedCompletion:true,restoredConfiguration:original};
  const fixture={...identity,status:'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_GATE',mode:'gate',scenario:SCENARIO,preprovisionedBeforeBusiness:true,
    applicationFirstSystemItemCreateCovered:false,existingLoginItemUpgradeCovered:false,developerIdNoPromptCovered:false,identities,sealedAudit:audit,
    originalKeychainConfiguration:original,nativeGate:{status:'PASS_NATIVE_FIXTURE_GATE',probes:['A','B','D','A'].map(role=>({role,status:'PASS_REAL_SAFESTORAGE',cleanup:{confirmed:true},requestCount:1,mockKeychain:false,passwordStorePresent:false})),
      denied:{status:'PASS_UNAUTHORIZED_READ_DENIED',returnedBytes:0}},policyUnchangedWhileSealed:true,cleanupErrors:[],cleanup,
    guardianEvidence:{status:'PASS_INDEPENDENT_RESTORE_OBSERVATION',cleanup},sourceSha256};
  return {fixture,environment:{...identity,status:'PASS_NATIVE_IDENTITY',sourceSha256},recovery:{...identity,status:'PASS_INDEPENDENT_KEYCHAIN_RECOVERY',fixtureStatusModified:false,
    originalConfigurationVerified:true,privateKeychainAbsenceVerified:true,ownedActorsStoppedVerified:true,guardianStoppedVerified:true,sourceSha256}};
}
