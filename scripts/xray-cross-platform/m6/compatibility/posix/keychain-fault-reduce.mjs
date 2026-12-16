/** Recompute qualification from exact original bytes. Never consumes case-report.status as evidence. */
import assert from 'node:assert/strict';
import {readFile,lstat} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {digest} from './mac-keychain-compile.mjs';
import {decodeFaultOriginals,parseMetadataPlist} from './keychain-fault-archive.mjs';
import {TRANSITION_FILES,validateCreationChain} from './keychain-fault-identity.mjs';
import {stable,validateAudit,sealedPolicy} from './keychain-fixture-contract.mjs';
import {PROOF_FILES,proofGraph,validateProofGraph} from './keychain-fault-admission.mjs';
import {validateRun,selectArtifacts,validateExport,REPOSITORY} from './keychain-fault-intake.mjs';
import {RUN_ORIGINALS,EVIDENCE_ORIGINALS} from './keychain-fault-collect.mjs';
import {FIXTURE_SOURCE_FILES} from './keychain-fixture-hooks.mjs';
import {validateFaultConfig,validateCheckpoint,validatePreservedCheckpointActors,validateK2aPair,sameContext,pathTools,classifyFaultResult,caseSpec,actorStopped,UUID} from './keychain-fault-contract.mjs';
// macOS can atomically rewrite the user's login database between two closed
// leases. Only this cross-lease comparison allows a new inode. Every recovery
// must still reproduce its own original configuration exactly.
export function verifyLeaseContinuity(previous, current, uid) {
  const normalize = snapshot => {
    const result = structuredClone(snapshot);
    const ids = new Set();
    for (const key of ['user','effective','userDefault','effectiveDefault']) {
      const values = Array.isArray(result[key]) ? result[key] : [result[key]];
      for (const row of values) {
        if (row?.path !== '/Users/runner/Library/Keychains/login.keychain-db') continue;
        assert.equal(row.apiPath,row.path);
        assert.equal(row.uid,uid);
        assert.match(row.ino,/^[1-9][0-9]*$/);
        ids.add(row.ino);
        delete row.ino;
      }
    }
    assert.ok(ids.size <= 1,'INCONSISTENT_LOGIN_KEYCHAIN_IDENTITY');
    return result;
  };
  assert.deepEqual(normalize(previous),normalize(current),'KEYCHAIN_CONFIGURATION_CHANGED_BETWEEN_LEASES');
}
export function reduceFaultOriginals(report,raw,decodedArchives){
  const allowed=new Set([...RUN_ORIGINALS,...EVIDENCE_ORIGINALS]);assert.deepEqual(Object.keys(report.originals).sort(),[...allowed].sort());
  for(const [name,ref]of Object.entries(report.originals)){
    assert.ok(allowed.has(name));if(ref.status==='NOT_GENERATED'){assert.equal(ref.reason,'ABSENT_AT_COLLECTION');assert.equal(raw[name],undefined);continue;}
    assert.equal(ref.path,'originals/'+name);assert.ok(Buffer.isBuffer(raw[name]));assert.equal(digest(raw[name]),ref.sha256,'FAULT_RAW_DIGEST_CHANGED:'+name);assert.equal(raw[name].length,ref.bytes);
  }
  const bytes=name=>{assert.ok(Buffer.isBuffer(raw[name]),'FAULT_REQUIRED_ORIGINAL_MISSING:'+name);return raw[name];},json=name=>JSON.parse(bytes(name));
  const config=json('config.json'),path=pathTools(config.projectRoot),here=path.join(config.projectRoot,'scripts/xray-cross-platform/m6/compatibility/posix');
  validateFaultConfig(config,here);const {configSha256ForHooks,...body}=config;assert.equal(digest(stable(body)),configSha256ForHooks);
  for(const name of ['config.json','config.plist','fixture.json','keychain-create-intent.plist','created-keychain.plist',...TRANSITION_FILES])assert.equal(digest(bytes(name)),decodedArchives._localPlists[name],'FAULT_PLIST_ORIGINAL_CHANGED');
  assert.equal(report.schemaVersion,1);assert.equal(report.kind,'M6_MAC_KEYCHAIN_FAULT_CASE');sameContext(report.context,config.context);
  assert.equal(report.caseId,config.fault.caseId);assert.equal(report.executionId,config.fault.executionId);assert.equal(report.expectedOutcome,'RESTORATION_VERIFIED');
  const manifest=json('intake-admission.json');assert.equal(digest(bytes('intake-admission.json')),config.fault.admissionSha256);assert.equal(manifest.repository,REPOSITORY);
  const attempt=validateRun(manifest.apiRun,config.context.sourceCommit,manifest.prerequisiteRunId);assert.equal(attempt,manifest.prerequisiteRunAttempt);
  assert.equal(manifest.runApiSha256,digest(JSON.stringify(manifest.apiRun)));const artifacts=selectArtifacts(manifest.apiArtifacts,manifest.prerequisiteRunId,attempt,config.context.sourceCommit);
  const pair={schemaVersion:1,kind:'M6_TWO_ARCHITECTURE_K2A_ADMISSION',sourceCommit:config.context.sourceCommit,targets:{}};
  for(const target of ['darwin-x64','darwin-arm64']){
    const decoded=decodedArchives[target],archive=bytes('intake-'+target+'.zip');assert.equal(digest(archive),artifacts[target].digest.slice(7));
    assert.equal(decoded.archiveSha256,digest(archive));assert.equal(decoded.proofSha256,manifest.artifacts[target].proofSha256);
    assert.deepEqual(decoded.originals,manifest.targets[target]);const proofRaw={};
    for(const name of PROOF_FILES){proofRaw[name]=bytes('prerequisite-'+target+'-'+name);assert.equal(digest(proofRaw[name]),decoded.originals[name]);}
    proofRaw['proof.json']=Buffer.from(JSON.stringify(decoded.proof));pair.targets[target]=validateExport(proofRaw,{sourceCommit:config.context.sourceCommit,platformKey:target,arch:target.slice(7),runId:manifest.prerequisiteRunId,runAttempt:attempt});
  }
  const names=FIXTURE_SOURCE_FILES.map(name=>'scripts/xray-cross-platform/m6/compatibility/posix/'+name);validateK2aPair(pair,config.context.sourceCommit,names);
  const currentRaw=Object.fromEntries(PROOF_FILES.map(name=>[name,bytes('k2a-'+name)])),current=validateProofGraph(proofGraph(currentRaw),config.context.sourceCommit,config.context.platformKey);
  sameContext(current.fixture,config.context);assert.equal(current.recovery.environmentSha256,digest(currentRaw['environment.json']));
  for(const key of ['bundles','sourceSha256','helperSha256','pythonExecutable','pythonIdentity','nodeExecutable','uid'])assert.deepEqual(config[key],current.config[key],'FAULT_CURRENT_JOB_BINDING_CHANGED:'+key);
  for(const name of names)assert.equal(config.sourceSha256[name],pair.targets[config.context.platformKey].fixture.sourceSha256[name]);
  const admission=json('admission.json');sameContext(admission.context,config.context);assert.equal(admission.manifestSha256,config.fault.admissionSha256);
  assert.deepEqual(admission.currentOriginalSha256,Object.fromEntries(PROOF_FILES.map(name=>[name,digest(currentRaw[name])])));
  const beforePackages=json('packages-before.json'),afterPackages=json('packages-after.json');assert.deepEqual(beforePackages,admission.packages);assert.deepEqual(afterPackages,beforePackages);
  assert.deepEqual(Object.keys(beforePackages).sort(),['A','B','D']);for(const row of config.bundles){assert.equal(beforePackages[row.role].evidence.bundleInventorySha256,row.inventorySha256);
    const signature=beforePackages[row.role].signature;assert.equal(signature.status,'PASS_MAC_ADHOC_SIGNATURE');
    if(row.role==='A'){assert.equal(signature.verified,true);assert.equal(signature.adHoc,true);}else{assert.deepEqual(signature.checks.map(item=>item.role),['bundle','core','host']);assert.ok(signature.checks.every(item=>item.verified===true&&item.adHoc===true));}}
  const actionPackages=json('packages-at-checkpoint.json');assert.deepEqual(Object.keys(actionPackages).sort(),['A','B','D']);
  for(const row of config.bundles){assert.equal(actionPackages[row.role].executableSha256,beforePackages[row.role].evidence.executableSha256);assert.match(actionPackages[row.role].executableSha256,/^[a-f0-9]{64}$/);
    assert.equal(actionPackages[row.role].signatureVerified,true);assert.equal(actionPackages[row.role].completeInventorySha256,row.inventorySha256);}
  for(const name of ['sources-before.json','sources-after.json'])assert.deepEqual(json(name),config.sourceSha256);
  const checkpoint=json('fault-checkpoint-ready.json'),journal=json('fault-checkpoint-journal.json');validateCheckpoint(checkpoint,config,journal,here);
  assert.equal(checkpoint.journalSha256,digest(bytes('fault-checkpoint-journal.json')));
  const injection=json('fault-injection.json');sameContext(injection.context,config.context);assert.equal(injection.caseId,config.fault.caseId);
  assert.equal(injection.executionId,config.fault.executionId);assert.equal(injection.nonce,config.fault.nonce);
  assert.equal(injection.checkpointSha256,digest(bytes('fault-checkpoint-ready.json')));assert.equal(injection.journalSha256,checkpoint.journalSha256);
  for(const row of injection.injections){assert.deepEqual(row.actor,checkpoint.actors[row.role]);assert.equal(row.imageSha256,row.role==='worker'?config.fault.nodeSha256:config.pythonIdentity.runtime.sha256);
    assert.deepEqual(json('fault-stopped-'+row.role+'.json'),row);const intent=json('fault-action-'+row.role+'.json');assert.equal(intent.signal,'SIGKILL');assert.deepEqual(intent.actor,row.actor);assert.deepEqual(intent.before,row.before);}
  const ack=json('fault-release.json');assert.equal(ack.kind,'M6_KEYCHAIN_FAULT_RELEASE');assert.equal(ack.action,'INJECTION_CONFIRMED');
  for(const key of ['caseId','executionId','nonce','checkpoint','sequence','journalSha256'])assert.equal(ack[key],checkpoint[key]);
  assert.equal(ack.checkpointSha256,digest(bytes('fault-checkpoint-ready.json')));assert.equal(ack.injectionSha256,digest(bytes('fault-injection.json')));
  const fixture=json('fixture.json');sameContext(fixture,config.context);assert.equal(fixture.mode,'gate');assert.equal(fixture.preprovisionedBeforeBusiness,true);assert.equal(fixture.nativeFixtureExecuted,true);
  validateCreationChain(config,raw,parseMetadataPlist,parseMetadataPlist(bytes('created-keychain.plist')).identity,
    {identities:fixture.identities,sealedAudit:fixture.sealedAudit,journalIdentity:journal.privateIdentity,permissions:json('cleanup.json').creationPermissions});
  const original=json('original.json');
  verifyLeaseContinuity(current.original,original,config.uid);
  assert.deepEqual(fixture.identities,current.fixture.identities);validateAudit(fixture.sealedAudit,fixture.identities,original,config.keychainPath,config.label);
  assert.deepEqual(json('sealed.json'),sealedPolicy(fixture.sealedAudit));const sealedReady=json('sealed-ready.json');assert.equal(sealedReady.configSha256,config.configSha256ForHooks);
  assert.equal(sealedReady.sealedSha256,digest(bytes('sealed.json')));assert.deepEqual(sealedReady.owner,journal.owner);assert.deepEqual(sealedReady.guardian,journal.guardian);
  assert.deepEqual(bytes('fixture-before-recovery.json'),bytes('fixture.json'),'FAULT_ORIGINAL_FIXTURE_CHANGED');assert.deepEqual(fixture.sourceSha256,config.sourceSha256);
  assert.deepEqual(fixture.originalKeychainConfiguration,original);
  const finalJournal=json('journal.json');assert.deepEqual(finalJournal.owner,journal.owner);assert.deepEqual(finalJournal.guardian,journal.guardian);
  if(config.fault.caseId==='KF02-worker-native-ready')validatePreservedCheckpointActors(journal,finalJournal);
  assert.ok(!finalJournal.intent&&!finalJournal.workerLaunchPending&&!finalJournal.nativeHelperLaunchPending&&!finalJournal.partitionLaunchPending);
  const recovery=json('recovery.json'),environment=json('environment.json');sameContext(recovery,config.context);sameContext(environment,config.context);
  assert.equal(recovery.configSha256,config.configSha256ForHooks);assert.equal(recovery.helperSha256,config.helperSha256);assert.equal(recovery.environmentSha256,digest(bytes('environment.json')));
  assert.deepEqual(recovery.sourceSha256,config.sourceSha256);assert.deepEqual(json('cleanup.json'),recovery.cleanup);assert.deepEqual(recovery.cleanup.restoredConfiguration,original);
  for(const [actor,observed]of [[journal.owner,recovery.ownerObservation],[journal.guardian,recovery.guardianObservation],[journal.guardian,recovery.guardianFinalObservation]])assert.ok(actorStopped(observed,actor));
  const actors=Object.values(finalJournal.actors);assert.equal(recovery.actorObservations.length,actors.length);
  assert.deepEqual(recovery.ownedGroupObservation.groups,[...new Set(finalJournal.ownedGroups)].sort((a,b)=>a-b));assert.equal(recovery.ownedGroupObservation.completeListingParsed,true);
  assert.deepEqual(recovery.ownedGroupObservation.matchingActors,[]);assert.match(recovery.ownedGroupObservation.listingSha256,/^[a-f0-9]{64}$/);
  for(const actor of actors){const rows=recovery.actorObservations.filter(row=>row.pid===actor.pid&&row.start===actor.start);assert.equal(rows.length,1);assert.ok(actorStopped(rows[0].observation,actor));}
  const caseId=config.fault.caseId;
  if(!caseSpec(caseId).victims.includes('owner')){const consumed=json('fault-release-consumed.json');assert.equal(consumed.checkpointSha256,ack.checkpointSha256);assert.equal(consumed.injectionSha256,ack.injectionSha256);}
  if(caseId==='KF01-owner-after-seal'||caseId==='KF02-worker-native-ready'){
    const guardian=json('guardian.json');assert.equal(guardian.status,caseId==='KF01-owner-after-seal'?'OWNER_EXITED_RECOVERY_ONLY':'PASS_INDEPENDENT_RESTORE_OBSERVATION');
    assert.equal(guardian.cleanup.restoreVerified,true);assert.equal(guardian.cleanup.privateKeychainDeletionVerified,true);
  }else assert.equal(raw['guardian.json'],undefined,'FAULT_KILLED_GUARDIAN_REPORT_FORGED');
  if(caseId==='KF02-worker-native-ready'){const worker=json('probe-0-A.json'),ready=json('fault-worker-ready.json');assert.equal(worker.status,'PAUSED_NATIVE_APPLICATION');
    assert.equal(worker.requestCount,1);assert.equal(worker.storage.available,true);assert.equal(worker.storage.roundtrip,true);assert.equal(worker.businessDataSaved,false);
    assert.equal(ready.nonce,config.fault.nonce);assert.equal(ready.configSha256,config.configSha256ForHooks);}
  const recomputed=classifyFaultResult({caseId,checkpointConfirmed:true,faultObserved:true,originalFixtureModified:false,originalFixtureStatus:fixture.status,
    injections:injection.injections,recovery,packagesUnchanged:true,sourcesUnchanged:true,originalConfigurationMatched:true,unregisteredActorSeen:false,
    guardianLossBeforeNextSideEffect:fixture.error==='GUARDIAN_LOST_BEFORE_SIDE_EFFECT'&&fixture.nativeGate?.probes?.length===0});
  return {...recomputed,kind:'M6_INDEPENDENT_FAULT_REDUCTION',schemaVersion:1,context:config.context,executionId:config.fault.executionId,
    reportStatusTrusted:false,originalsSha256:digest(stable(report.originals))};
}
/** Offline verifier reads only one fixed evidence tree; no account/package/helper/process operations. */
export async function verifyCollected(target,caseId,executionId){
  assert.ok(['darwin-x64','darwin-arm64'].includes(target));caseSpec(caseId);assert.match(executionId,UUID);
  const here=dirname(fileURLToPath(import.meta.url)),folder=join(here,'evidence/keychain-fault',target,caseId,executionId);
  const read=async path=>{const info=await lstat(path);assert.ok(info.isFile()&&!info.isSymbolicLink()&&info.nlink===1&&info.size>0&&info.size<=24*1024*1024);return readFile(path);};
  let report;try{report=JSON.parse(await read(join(folder,'collection.json')));}catch(error){if(error.code!=='ENOENT')throw error;report=JSON.parse(await read(join(folder,'case-report.json')));}
  const raw={};for(const [name,ref]of Object.entries(report.originals)){assert.ok([...RUN_ORIGINALS,...EVIDENCE_ORIGINALS].includes(name));if(ref.path){assert.equal(ref.path,'originals/'+name);raw[name]=await read(join(folder,'originals',name));}}
  const decoded=await decodeFaultOriginals(raw);return reduceFaultOriginals(report,raw,decoded);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))try{
  const [mode,target,caseId,executionId,...extra]=process.argv.slice(2);assert.equal(mode,'verify');assert.deepEqual(extra,[]);
  const result=await verifyCollected(target,caseId,executionId);console.log(JSON.stringify(result));assert.equal(result.status,'PASS_RECOVERY_VERIFIED');
}catch(error){console.error(JSON.stringify({status:'FAIL_INDEPENDENT_FAULT_REDUCTION',error:String(error.message).slice(0,160)}));process.exitCode=1;}
