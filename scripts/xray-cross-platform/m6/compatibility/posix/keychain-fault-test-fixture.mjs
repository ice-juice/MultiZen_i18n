/** Synthetic protocol values only: no native observations or qualifications. */
import {join,resolve} from 'node:path';
import {caseSpec,faultLayout,FAULT_SCENARIO,BUDGETS,FAULT_SOURCE_FILES} from './keychain-fault-contract.mjs';
import {syntheticSecurity} from './keychain-business-test-fixture.mjs';
import {SCENARIO,stable,sealedPolicy} from './keychain-fixture-contract.mjs';
import {digest} from './mac-keychain-compile.mjs';
import {FIXTURE_SOURCE_FILES} from './keychain-fixture-hooks.mjs';
import {TRANSITION_OPERATIONS,transitionName,itemFromAudit} from './keychain-fault-identity.mjs';
export const root=resolve('synthetic-fault-protocol'),here=join(root,'scripts/xray-cross-platform/m6/compatibility/posix');
export const context={sourceCommit:'a'.repeat(64),platformKey:'darwin-x64',runId:'123',runAttempt:'1',arch:'x64'};
export const executionId='12345678-1234-4123-8123-123456789abc';
export function protocolFixture(caseId='KF01-owner-after-seal'){
  const spec=caseSpec(caseId),paths=faultLayout(here,context,caseId,executionId);
  const config={context,runDirectory:paths.run,output:join(paths.outputDir,'fixture.json'),keychainPath:join(paths.run,'private.keychain-db'),label:'m6-keychain-'+executionId,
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
  const checkpoint={schemaVersion:1,kind:'M6_KEYCHAIN_FAULT_CHECKPOINT',context,...config.fault,sequence:1,state:'PAUSED',monotonicDeadlineNs:'30000000001',
    configSha256:config.configSha256ForHooks,journalSha256:'e'.repeat(64),privateIdentityKnown:true,actors:workerCase?{owner,guardian,worker}:{owner,guardian},workerNativeReady:workerCase,workerActors:workerCase?[application]:[]};
  return {config,journal,checkpoint,paths};
}
export function recoveredReport(caseId){
  const f=protocolFixture(caseId),report={caseId,checkpointConfirmed:true,faultObserved:true,originalFixtureModified:false,originalFixtureStatus:'FAIL',
    sourcesUnchanged:true,guardianLossBeforeNextSideEffect:true,packagesUnchanged:true,originalConfigurationMatched:true,unregisteredActorSeen:false,
    recovery:{status:'PASS_INDEPENDENT_KEYCHAIN_RECOVERY',fixtureStatusModified:false,originalConfigurationVerified:true,privateKeychainAbsenceVerified:true,
      ownedActorsStoppedVerified:true,guardianStoppedVerified:true,cleanup:{restoreVerified:true,privateKeychainDeletionVerified:true,allOwnedActorsStopped:true}},
    injections:caseSpec(caseId).victims.map(role=>{const actor=f.checkpoint.actors[role];return {role,actor,signal:'SIGKILL',sent:true,actionMonotonicMs:2,imageSha256:'f'.repeat(64),
      before:[1,2].map(monotonicMs=>({actor:{...actor},imageSha256:'f'.repeat(64),monotonicMs,completedMonotonicMs:monotonicMs})),
      finalObservation:{actor:{...actor},imageSha256:'f'.repeat(64),monotonicMs:2},after:{pid:actor.pid,status:'absent'}};})};
  return {f,report};
}
export function k2a(platformKey){
  const {identities,original,audit}=syntheticSecurity(),identity={...context,platformKey,arch:platformKey.slice(7)},sourceSha256=Object.fromEntries(
    [...new Set([...FIXTURE_SOURCE_FILES,...FAULT_SOURCE_FILES])].map(name=>['scripts/xray-cross-platform/m6/compatibility/posix/'+name,'f'.repeat(64)]));
  audit.persistentReferenceSha256??=digest('synthetic-keychain-item-reference');
  Object.assign(audit.keychain,{apiPath:audit.keychain.path,uid:501,mode:0o600});
  const cleanup={restoreVerified:true,privateKeychainDeletionVerified:true,allOwnedActorsStopped:true,guardianObservedCompletion:true,restoredConfiguration:original};
  const fixture={...identity,status:'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_GATE',mode:'gate',scenario:SCENARIO,preprovisionedBeforeBusiness:true,
    applicationFirstSystemItemCreateCovered:false,existingLoginItemUpgradeCovered:false,developerIdNoPromptCovered:false,identities,sealedAudit:audit,
    originalKeychainConfiguration:original,nativeGate:{status:'PASS_NATIVE_FIXTURE_GATE',probes:['A','B','D','A'].map(role=>({role,status:'PASS_REAL_SAFESTORAGE',cleanup:{confirmed:true},requestCount:1,mockKeychain:false,passwordStorePresent:false})),
      denied:{status:'PASS_UNAUTHORIZED_READ_DENIED',returnedBytes:0}},policyUnchangedWhileSealed:true,cleanupErrors:[],cleanup,
    guardianEvidence:{status:'PASS_INDEPENDENT_RESTORE_OBSERVATION',cleanup},sourceSha256};
  return {fixture,environment:{...identity,status:'PASS_NATIVE_IDENTITY',sourceSha256},recovery:{...identity,status:'PASS_INDEPENDENT_KEYCHAIN_RECOVERY',fixtureStatusModified:false,
    originalConfigurationVerified:true,privateKeychainAbsenceVerified:true,ownedActorsStoppedVerified:true,guardianStoppedVerified:true,sourceSha256}};
}

export function normalK2aProof(platformKey='darwin-x64'){
  const result=k2a(platformKey),fixture=result.fixture;fixture.nativeFixtureExecuted=true;
  const run='/synthetic-runner-'+platformKey+'/normal-K2a',original=fixture.originalKeychainConfiguration,cleanup=structuredClone(fixture.cleanup),
    guardian=structuredClone(fixture.guardianEvidence),pythonIdentity={runtime:{path:'/native/python',sha256:'1'.repeat(64)}};
  const body={context:{...context,platformKey,arch:platformKey.slice(7)},runDirectory:run,keychainPath:fixture.sealedAudit.keychain.path,label:fixture.sealedAudit.label,
    bundles:fixture.identities.map(row=>({role:row.role,bundle:row.bundle,executable:row.bundle+'/Contents/MacOS/MultiZen',inventorySha256:'2'.repeat(64)})),
    uid:501,nodeExecutable:resolve('synthetic-fault-native-node'),sourceSha256:fixture.sourceSha256,receiptSha256:{a:'3'.repeat(64)},helperSha256:'4'.repeat(64),pythonIdentity};
  const config={...body,configSha256ForHooks:digest(stable(body))},sealedBytes=Buffer.from(JSON.stringify(sealedPolicy(fixture.sealedAudit))+'\n');
  const ready={status:'SEALED',scenario:SCENARIO,configSha256:config.configSha256ForHooks,sealedSha256:digest(sealedBytes),
    owner:{pid:20,start:'200',uid:501,executable:'/native/python'},guardian:{pid:30,start:'300',uid:501,executable:'/native/python'}};
  Object.assign(result.environment,{kind:'M6_MAC_KEYCHAIN_FIXTURE_ENVIRONMENT',configSha256:config.configSha256ForHooks,runDirectory:run,
    receiptSha256:config.receiptSha256,pythonIdentity,helper:{binarySha256:config.helperSha256}});
  Object.assign(result.recovery,{runDirectory:run,configSha256:config.configSha256ForHooks,helperSha256:config.helperSha256,cleanup});
  return {...result,config,ready,sealedBytes,original,cleanup,guardian};
}

export function syntheticPlist(value){
  const escape=text=>String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const xml=v=>Array.isArray(v)?'<array>'+v.map(xml).join('')+'</array>':typeof v==='object'&&v!==null?'<dict>'+Object.entries(v).map(([k,x])=>'<key>'+escape(k)+'</key>'+xml(x)).join('')+'</dict>':
    typeof v==='boolean'?(v?'<true/>':'<false/>'):typeof v==='number'?'<integer>'+v+'</integer>':'<string>'+escape(v)+'</string>';
  return Buffer.from('<?xml version="1.0" encoding="UTF-8"?><plist version="1.0">'+xml(value)+'</plist>');
}
export function normalK2aRaw(platformKey='darwin-x64',runId='100',runAttempt='2'){
  return rawNormalK2aGraph(normalK2aProof(platformKey),runId,runAttempt);
}
export function rawNormalK2aGraph(graph,runId=graph.config.context.runId,runAttempt=graph.config.context.runAttempt){
  for(const value of [graph.fixture,graph.environment,graph.recovery,graph.config.context])Object.assign(value,{runId,runAttempt});
  const {configSha256ForHooks:unused,...body}=graph.config;graph.config.configSha256ForHooks=digest(stable(body));
  graph.sealedBytes=Buffer.from(JSON.stringify(sealedPolicy(graph.fixture.sealedAudit))+'\n');graph.ready.sealedSha256=digest(graph.sealedBytes);
  for(const row of [graph.environment,graph.recovery,graph.ready])row.configSha256=graph.config.configSha256ForHooks;
  const chain=syntheticIdentityChain(graph.config,graph.fixture);graph.fixture.creationPermissions=chain.creationPermissions;
  for(const cleanup of [graph.cleanup,graph.fixture.cleanup,graph.fixture.guardianEvidence.cleanup,graph.guardian.cleanup,graph.recovery.cleanup])cleanup.creationPermissions=chain.cleanupPermissions;
  const json=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
  const raw={'fixture.json':json(graph.fixture),'environment.json':json(graph.environment),'config.json':json(graph.config),'config.plist':syntheticPlist(graph.config),
    'sealed-ready.json':json(graph.ready),'sealed.json':graph.sealedBytes,'original.json':json(graph.original),'cleanup.json':json(graph.cleanup),'guardian.json':json(graph.guardian),
    ...chain.raw};
  graph.recovery.environmentSha256=digest(raw['environment.json']);raw['recovery.json']=json(graph.recovery);
  raw['proof.json']=json({schemaVersion:1,kind:'M6_NORMAL_K2A_ORIGINALS',status:'PASS_EXPORTED_NORMAL_K2A',repository:'ice-juice/MultiZen_i18n',...graph.config.context,
    originals:Object.fromEntries(Object.entries(raw).map(([name,bytes])=>[name,digest(bytes)]))});return {raw,graph};
}
export function syntheticIdentityChain(config,fixture){
  const finalIdentity={...fixture.sealedAudit.keychain,nlink:1},initialIdentity={...finalIdentity,ino:'10',mode:0o644},
    binding={schemaVersion:1,keychainPath:config.keychainPath,uid:config.uid,configSha256:config.configSha256ForHooks,helperSha256:config.helperSha256},
    raw={'keychain-create-intent.plist':syntheticPlist({...binding,kind:'M6_PRIVATE_KEYCHAIN_CREATE_INTENT'}),
      'created-keychain.plist':syntheticPlist({...binding,kind:'M6_PRIVATE_KEYCHAIN_CREATED_IDENTITY',apiReturnedSuccess:true,identity:initialIdentity})};
  let previous={...initialIdentity,mode:0o600},parent='created-keychain.plist',item=itemFromAudit(fixture.sealedAudit);
  item={...item,acl:{...item.acl,entries:item.acl.entries.filter(row=>row.authorizations[0]!=='INTEGRITY')}};
  for(const [index,operation]of TRANSITION_OPERATIONS.entries()){
    const step=index+1,common={...binding,step,operation,previousRecordSha256:digest(raw[parent]),previousIdentity:previous},
      intent={...common,kind:'M6_PRIVATE_KEYCHAIN_TRANSITION_INTENT',...(step===1?{expectedAcl:item.acl}:{itemBefore:item}),
        ...(step===3?{expectedPartitions:fixture.identities.map(row=>'cdhash:'+row.cdhash)}:{})},name=transitionName(step),completeName=transitionName(step,true);
    raw[name]=syntheticPlist(intent);const next=step===3?finalIdentity:{...previous,ino:String(10+step)};
    const observed=step===3?itemFromAudit(fixture.sealedAudit):item;
    raw[completeName]=syntheticPlist({...common,kind:'M6_PRIVATE_KEYCHAIN_TRANSITION_COMPLETE',intentSha256:digest(raw[name]),identity:next,
      apiSucceeded:true,semanticChecksPassed:true,previousFileState:previous.ino===next.ino?'same-inode':'unlinked',itemAfter:observed,
      ...(step===2?{settingsAfter:{noTimeout:true,lockOnSleep:false}}:{})});previous=next;item=observed;parent=completeName;
  }
  const permission=identity=>({status:'PASS_EXACT_CREATED_KEYCHAIN_PERMISSIONS',createdIdentity:identity,observedMode:identity.mode,securedMode:0o600,
    keychain:Object.fromEntries(Object.entries({...identity,mode:0o600}).filter(([key])=>key!=='nlink'))});
  return {raw,initialIdentity,finalIdentity,creationPermissions:permission(initialIdentity),cleanupPermissions:permission(finalIdentity)};
}
