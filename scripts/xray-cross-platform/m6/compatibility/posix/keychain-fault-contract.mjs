/** Fixed K2b protocol. No process, Keychain, filesystem or network operations. */
import assert from 'node:assert/strict';
import {posix,win32} from 'node:path';
import {validateFinal} from './keychain-fixture-contract.mjs';

export const FAULT_SCENARIO='m6-macos-keychain-recovery-faults-v1';
export const CASES=Object.freeze({
  'KF01-owner-after-seal':Object.freeze({checkpoint:'sealed.ready.before-worker',victims:Object.freeze(['owner'])}),
  'KF02-worker-native-ready':Object.freeze({checkpoint:'worker.native-ready.after-actor-journal',victims:Object.freeze(['worker'])}),
  'KF03-guardian-before-worker':Object.freeze({checkpoint:'sealed.ready.before-worker',victims:Object.freeze(['guardian'])}),
  'KF04-owner-and-guardian':Object.freeze({checkpoint:'sealed.ready.before-worker',victims:Object.freeze(['guardian','owner'])}),
});
export const FAULT_SOURCE_FILES=Object.freeze(['keychain-fault-contract.mjs','keychain-fault-contract.test.mjs',
  'keychain-fault-controller.mjs','keychain-fault-controller.test.mjs','keychain-fault-checkpoint.py',
  'keychain-fault-child.py','keychain-fault-worker.mjs','keychain-fault-admission.mjs','keychain-fault-admission.test.mjs','keychain-fault-ci.mjs','keychain-fault-ci.test.mjs',
  'keychain-fault-collect.mjs','keychain-fault-collect.test.mjs','keychain-fault-test-fixture.mjs','test_keychain_fault.py',
  'keychain-fault-intake.mjs','keychain-fault-intake.test.mjs','keychain-fault-archive.py','keychain-fault-native.mjs','keychain-fault-native.test.mjs',
  'keychain-fault-reduce.mjs','keychain-fault-reduce.test.mjs','keychain-fault-archive.mjs','keychain-fault-io.mjs','keychain-fault-collection.mjs','keychain-fault-hardening.test.mjs',
  'keychain-fault-identity.mjs','keychain-fault-identity.test.mjs']);
export const BUDGETS=Object.freeze({caseMs:900000,checkpointMs:30000,signalObservationMs:10000,guardianMs:120000,recoveryMs:300000});
export const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hash=value=>assert.match(value,/^[a-f0-9]{64}$/);
export const pathTools=path=>path.startsWith('/')?posix:win32;
export function validateFaultContext(context){
  hash(context.sourceCommit);assert.ok(['darwin-x64','darwin-arm64'].includes(context.platformKey));assert.equal(context.arch,context.platformKey.slice(7));
  for(const name of ['runId','runAttempt'])assert.match(context[name],/^[1-9][0-9]*$/);return context;
}
export function caseSpec(caseId){assert.ok(Object.hasOwn(CASES,caseId),'FIXED_FAULT_CASE_REQUIRED');return CASES[caseId];}
export function sameContext(value,context){for(const key of ['sourceCommit','platformKey','runId','runAttempt',...(context.arch?['arch']:[])])assert.equal(value[key],context[key],'FAULT_CONTEXT_CHANGED:'+key);}
export function faultLayout(here,context,caseId,executionId){
  caseSpec(caseId);assert.match(executionId,UUID);validateFaultContext(context);
  const path=pathTools(here),runParent=path.join(here,'.runtime/keychain-fault',context.platformKey,caseId),run=path.join(runParent,executionId);
  return {runParent,run,outputDir:path.join(here,'evidence/keychain-fault',context.platformKey,caseId,executionId)};
}
export function validateFaultConfig(config,here){
  const fault=config.fault;assert.equal(fault?.schemaVersion,1);assert.equal(fault.scenario,FAULT_SCENARIO);
  const spec=caseSpec(fault.caseId);assert.match(fault.executionId,UUID);assert.match(fault.nonce,/^[a-f0-9]{64}$/);
  const paths=faultLayout(here,config.context,fault.caseId,fault.executionId),path=pathTools(here);
  assert.equal(config.runDirectory,paths.run);assert.equal(config.output,path.join(paths.outputDir,'fixture.json'));
  assert.equal(config.keychainPath,path.join(paths.run,'private.keychain-db'));assert.equal(fault.checkpoint,spec.checkpoint);
  assert.equal(config.label,'m6-keychain-'+fault.executionId,'FAULT_FIXED_LABEL_REQUIRED');
  assert.equal(fault.expectedOutcome,'RESTORATION_VERIFIED');assert.equal(fault.checkpointTimeoutMs,BUDGETS.checkpointMs);
  assert.deepEqual(fault.victims,spec.victims);hash(fault.admissionSha256);assert.equal(fault.currentJobK2aVerified,true);
  assert.equal(fault.twoArchitectureK2aVerified,true);assert.equal(fault.businessAllowed,false);
  hash(fault.nodeSha256);
  assert.ok(Number.isSafeInteger(config.uid)&&config.uid>0);assert.equal(pathTools(config.nodeExecutable).resolve(config.nodeExecutable),config.nodeExecutable);
  return {spec,paths};
}
export function exactActor(actual,expected){
  assert.equal(actual.status,'running','FAULT_ACTOR_NOT_RUNNING');
  for(const field of ['pid','uid','ppid','pgid'])assert.ok(Number.isSafeInteger(actual[field])&&actual[field]>=(field==='uid'?0:1),'FAULT_ACTOR_INTEGER_REQUIRED');
  assert.ok(actual.pid>1);assert.match(actual.start,/^[1-9][0-9]*$/);
  for(const field of ['pid','start','uid','executable'])assert.equal(actual[field],expected[field],'FAULT_ACTOR_IDENTITY_CHANGED:'+field);
  for(const field of ['ppid','pgid'])if(expected[field]!==undefined)assert.equal(actual[field],expected[field],'FAULT_ACTOR_RELATION_CHANGED:'+field);
  assert.equal(pathTools(actual.executable).resolve(actual.executable),actual.executable,'FAULT_ACTOR_CANONICAL_IMAGE_REQUIRED');
  return actual;
}
function exactRegisteredActor(actual,registered){
  exactActor(registered,registered); // All six journal identity fields are mandatory.
  return exactActor(actual,registered);
}
export function validateCheckpoint(checkpoint,config,journal,here){
  const {spec}=validateFaultConfig(config,here);sameContext(checkpoint.context,config.context);
  assert.equal(checkpoint.kind,'M6_KEYCHAIN_FAULT_CHECKPOINT');assert.equal(checkpoint.schemaVersion,1);
  for(const field of ['caseId','executionId','nonce','checkpoint'])assert.equal(checkpoint[field],config.fault[field]);
  assert.equal(checkpoint.sequence,1);assert.equal(checkpoint.state,'PAUSED');assert.equal(checkpoint.configSha256,config.configSha256ForHooks);
  hash(checkpoint.journalSha256);assert.equal(checkpoint.privateIdentityKnown,true);
  assert.ok(journal.privateIdentity&&journal.completed.includes('create')&&journal.completed.includes('select-search'),'FAULT_SEALED_LEASE_REQUIRED');
  assert.equal(journal.privateIdentity.path,config.keychainPath,'FAULT_PRIVATE_IDENTITY_PATH');
  for(const name of ['dev','ino'])assert.match(journal.privateIdentity[name],/^[1-9][0-9]*$/,'FAULT_PRIVATE_IDENTITY_REQUIRED');
  assert.ok(!journal.intent&&!journal.workerLaunchPending&&!journal.nativeHelperLaunchPending&&!journal.partitionLaunchPending,'FAULT_UNREGISTERED_ACTOR_UNKNOWN');
  exactActor(checkpoint.actors.owner,journal.owner);exactActor(checkpoint.actors.guardian,journal.guardian);
  assert.equal(journal.owner.uid,config.uid);assert.equal(journal.guardian.uid,config.uid);
  assert.equal(journal.owner.executable,config.pythonIdentity.runtime.path);assert.equal(journal.guardian.executable,config.pythonIdentity.runtime.path);
  assert.notEqual(journal.owner.pid,journal.guardian.pid);
  assert.deepEqual(Object.keys(checkpoint.actors).sort(),(spec.victims.includes('worker')?['owner','guardian','worker']:['owner','guardian']).sort());
  assert.equal(checkpoint.workerNativeReady,spec.victims.includes('worker'));
  if(!spec.victims.includes('worker'))assert.deepEqual(checkpoint.workerActors,[]);
  if(spec.victims.includes('worker')){
    const worker=checkpoint.actors.worker;assert.ok(worker);exactRegisteredActor(worker,journal.actors[worker.pid+':'+worker.start]);
    assert.equal(worker.executable,config.nodeExecutable);assert.equal(worker.uid,config.uid);assert.equal(worker.ppid,journal.owner.pid);
    assert.ok(journal.ownedGroups.includes(worker.pgid),'FAULT_WORKER_GROUP_NOT_JOURNALED');
    assert.ok(checkpoint.workerNativeReady===true&&checkpoint.workerActors.length>0,'FAULT_REAL_WORKER_READY_REQUIRED');
    assert.ok(checkpoint.workerActors.length<=128,'FAULT_WORKER_TREE_LIMIT');
    const tree=new Map([[worker.pid,worker]]);
    for(const actor of checkpoint.workerActors){exactRegisteredActor(actor,journal.actors[actor.pid+':'+actor.start]);
      assert.equal(actor.uid,config.uid);assert.ok(!tree.has(actor.pid),'FAULT_WORKER_TREE_DUPLICATE');tree.set(actor.pid,actor);}
    const pending=[worker],seen=new Set();
    while(pending.length){const parent=pending.pop();assert.ok(!seen.has(parent.pid),'FAULT_WORKER_TREE_DUPLICATE');seen.add(parent.pid);
      assert.ok(Array.isArray(parent.children),'FAULT_WORKER_CHILDREN_REQUIRED');
      for(const pid of parent.children){const child=tree.get(pid);assert.ok(child&&pid!==worker.pid,'FAULT_WORKER_TREE_UNKNOWN');
        assert.equal(child.ppid,parent.pid,'FAULT_WORKER_TREE_RELATION_CHANGED');pending.push(child);}}
    assert.equal(seen.size,tree.size,'FAULT_WORKER_TREE_NOT_CLOSED');
    assert.equal(worker.pgid,worker.pid,'FAULT_WORKER_GROUP_LEADER_UNKNOWN');
    for(const actor of tree.values()){
      assert.ok(journal.ownedGroups.includes(actor.pgid),'FAULT_WORKER_GROUP_NOT_JOURNALED');
      const leader=tree.get(actor.pgid);assert.ok(leader&&leader.pid===leader.pgid,'FAULT_WORKER_GROUP_LEADER_UNKNOWN');}
  }
  return spec.victims.map(role=>({role,actor:checkpoint.actors[role]}));
}
export function validatePreservedCheckpointActors(checkpointJournal,finalJournal){
  for(const [key,actor]of Object.entries(checkpointJournal.actors)){
    assert.ok(finalJournal.actors[key],'FAULT_CHECKPOINT_ACTOR_DROPPED');exactRegisteredActor(finalJournal.actors[key],actor);}
  for(const group of checkpointJournal.ownedGroups)assert.ok(finalJournal.ownedGroups.includes(group),'FAULT_CHECKPOINT_GROUP_DROPPED');
}
export function validateSignalObservations(actor,observations,imageSha256,actionMonotonicMs=observations.at(-1)?.monotonicMs){
  hash(imageSha256);assert.equal(observations.length,2,'TWO_ACTION_TIME_OBSERVATIONS_REQUIRED');
  for(const row of observations){exactActor(row.actor,actor);assert.equal(row.imageSha256,imageSha256);assert.ok(Number.isFinite(row.monotonicMs));
    assert.ok(Number.isFinite(row.completedMonotonicMs)&&row.completedMonotonicMs>=row.monotonicMs&&row.completedMonotonicMs-row.monotonicMs<=1000,'FAULT_KERNEL_OBSERVATION_TOO_SLOW');}
  assert.ok(observations[1].monotonicMs>=observations[0].monotonicMs&&observations[1].monotonicMs-observations[0].monotonicMs<=5000,'FAULT_OBSERVATIONS_NOT_FRESH');
  assert.ok(Number.isFinite(actionMonotonicMs)&&actionMonotonicMs>=observations[1].monotonicMs&&actionMonotonicMs-observations[1].monotonicMs<=1000,'FAULT_ACTION_OBSERVATION_STALE');
}
export function actorStopped(observed,original){
  assert.equal(observed.pid,original.pid);
  return observed.status==='absent'||observed.status==='running'&&typeof observed.start==='string'&&observed.start!==original.start;
}
export function validateK2aPair(bundle,sourceCommit,requiredSources){
  assert.equal(bundle.kind,'M6_TWO_ARCHITECTURE_K2A_ADMISSION');assert.equal(bundle.schemaVersion,1);assert.equal(bundle.sourceCommit,sourceCommit);
  assert.deepEqual(Object.keys(bundle.targets).sort(),['darwin-arm64','darwin-x64']);
  for(const [platformKey,proof]of Object.entries(bundle.targets)){
    const {fixture,environment,recovery}=proof;assert.equal(fixture.platformKey,platformKey);assert.equal(fixture.sourceCommit,sourceCommit);
    assert.equal(fixture.arch,platformKey.slice(7));
    assert.equal(fixture.mode,'gate');assert.equal(fixture.status,'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_GATE');validateFinal(fixture);
    sameContext(environment,fixture);sameContext(recovery,fixture);assert.equal(environment.status,'PASS_NATIVE_IDENTITY');
    assert.equal(recovery.status,'PASS_INDEPENDENT_KEYCHAIN_RECOVERY');assert.equal(recovery.fixtureStatusModified,false);
    for(const field of ['originalConfigurationVerified','privateKeychainAbsenceVerified','ownedActorsStoppedVerified','guardianStoppedVerified'])assert.equal(recovery[field],true);
    assert.deepEqual(fixture.sourceSha256,environment.sourceSha256);assert.deepEqual(fixture.sourceSha256,recovery.sourceSha256);
    const names=requiredSources??['mac-keychain-fixture.c','mac-keychain-lease.py',...FAULT_SOURCE_FILES].map(name=>'scripts/xray-cross-platform/m6/compatibility/posix/'+name);
    for(const path of names){hash(fixture.sourceSha256[path]);
      assert.equal(environment.sourceSha256[path],fixture.sourceSha256[path]);assert.equal(recovery.sourceSha256[path],fixture.sourceSha256[path]);
      assert.equal(bundle.targets['darwin-x64'].fixture.sourceSha256[path],fixture.sourceSha256[path],'K2A_CANDIDATE_IMPLEMENTATION_CHANGED');
    }
  }
  return true;
}
export function classifyFaultResult(report){
  const spec=caseSpec(report.caseId);
  const result={caseId:report.caseId,status:'FAIL_RECOVERY_UNKNOWN',restoreVerified:false,businessAcceptanceGranted:false,publicationAuthorized:false,
    writeIntentApiWindowsCovered:false,negativeUnknownCountsAsRestoration:false};
  if(!report.faultObserved||!report.checkpointConfirmed)return {...result,status:'FAIL_INJECTION_NOT_CONFIRMED'};
  assert.equal(report.originalFixtureModified,false);assert.ok(['FAIL','RUNNING'].includes(report.originalFixtureStatus),'FAULT_ORIGINAL_PASS_REFUSED');
  assert.deepEqual(report.injections.map(x=>x.role),spec.victims);
  for(const row of report.injections){assert.equal(row.signal,'SIGKILL');assert.equal(row.sent,true);assert.ok(Number.isFinite(row.actionMonotonicMs));validateSignalObservations(row.actor,row.before,row.imageSha256,row.actionMonotonicMs);
    const last=row.finalObservation;exactActor(last.actor,row.actor);assert.equal(last.imageSha256,row.imageSha256);
    assert.ok(Number.isFinite(last.monotonicMs)&&row.actionMonotonicMs>=last.monotonicMs&&row.actionMonotonicMs-last.monotonicMs<=1000,'FAULT_FINAL_OBSERVATION_STALE');
    assert.ok(actorStopped(row.after,row.actor),'FAULT_VICTIM_NOT_CONFIRMED_STOPPED');}
  const recovery=report.recovery;
  if(recovery?.status!=='PASS_INDEPENDENT_KEYCHAIN_RECOVERY'||recovery.fixtureStatusModified!==false)return result;
  for(const key of ['originalConfigurationVerified','privateKeychainAbsenceVerified','ownedActorsStoppedVerified','guardianStoppedVerified'])if(recovery[key]!==true)return result;
  if(recovery.cleanup?.restoreVerified!==true||recovery.cleanup?.privateKeychainDeletionVerified!==true||recovery.cleanup?.allOwnedActorsStopped!==true||recovery.cleanup.error)return result;
  if(report.packagesUnchanged!==true||report.originalConfigurationMatched!==true||report.unregisteredActorSeen!==false||report.sourcesUnchanged!==true)return result;
  if(report.caseId==='KF03-guardian-before-worker'&&report.guardianLossBeforeNextSideEffect!==true)return result;
  return {...result,status:'PASS_RECOVERY_VERIFIED',restoreVerified:true};
}
