/** Synthetic protocol states only. Never signals a real process. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {join,resolve} from 'node:path';
import {CASES,FAULT_SCENARIO,BUDGETS,caseSpec,faultLayout,validateFaultConfig,validateCheckpoint,validateSignalObservations,
  actorStopped,validateK2aPair,classifyFaultResult} from './keychain-fault-contract.mjs';
import {protocolFixture,recoveredReport,k2a,root,context} from './keychain-fault-test-fixture.mjs';
const here=join(root,'scripts/xray-cross-platform/m6/compatibility/posix');

test('only four fixed cases, exact fresh layouts and sealed registered actors are admitted',()=>{
  assert.equal(Object.keys(CASES).length,4);
  for(const id of Object.keys(CASES)){const f=protocolFixture(id);validateFaultConfig(f.config,here);assert.equal(validateCheckpoint(f.checkpoint,f.config,f.journal,here).length,CASES[id].victims.length);}
  for(const id of ['shell','../KF01','KF01-owner-after-seal;kill'])assert.throws(()=>caseSpec(id));
  for(const mutate of [f=>f.config.runDirectory=join(root,'outside'),f=>f.config.fault.businessAllowed=true,f=>f.config.fault.twoArchitectureK2aVerified=false,
    f=>f.journal.privateIdentity=null,f=>f.journal.workerLaunchPending={pid:40},f=>f.checkpoint.sequence=2,f=>f.checkpoint.nonce='0'.repeat(64),
    f=>f.checkpoint.actors.owner={...f.journal.owner,start:'reused'},f=>f.config.fault.victims=['unowned']]){
    const f=protocolFixture();mutate(f);assert.throws(()=>validateCheckpoint(f.checkpoint,f.config,f.journal,here));
  }
  const f=protocolFixture('KF02-worker-native-ready');delete f.journal.actors['50:5000'];assert.throws(()=>validateCheckpoint(f.checkpoint,f.config,f.journal,here));
});
test('signal authorization requires two fresh exact kernel and image-byte observations',()=>{
  const actor=protocolFixture().journal.owner,good=[10,20].map(monotonicMs=>({actor:{...actor},imageSha256:'a'.repeat(64),monotonicMs,completedMonotonicMs:monotonicMs}));
  validateSignalObservations(actor,good,'a'.repeat(64));
  for(const mutate of [rows=>rows.pop(),rows=>rows[1].actor.start='reused',rows=>rows[1].actor.uid=502,
    rows=>rows[1].actor.executable=join(root,'similar-python'),rows=>rows[1].imageSha256='b'.repeat(64),rows=>rows[1].monotonicMs=9000]){
    const bad=structuredClone(good);mutate(bad);assert.throws(()=>validateSignalObservations(actor,bad,'a'.repeat(64)));
  }
  assert.equal(actorStopped({pid:actor.pid,status:'running',start:actor.start},actor),false);
  assert.equal(actorStopped({pid:actor.pid,status:'unknown'},actor),false);
});

test('KF02 accepts distinct owned live group leaders only inside the complete exact worker tree',()=>{
  const f=protocolFixture('KF02-worker-native-ready'),application=f.checkpoint.workerActors[0];
  const renderer={...application,pid:60,ppid:50,start:'6000',children:[]};application.children=[60];
  f.journal.actors['60:6000']=renderer;f.checkpoint.workerActors.push(renderer);
  assert.notEqual(application.pgid,f.checkpoint.actors.worker.pgid);
  assert.equal(validateCheckpoint(f.checkpoint,f.config,f.journal,here)[0].actor.pid,40);
  for(const mutate of [g=>g.journal.ownedGroups.splice(1),g=>g.checkpoint.workerActors[0].pgid=99,
    g=>{g.journal.ownedGroups.push(99);g.checkpoint.workerActors[0].pgid=99;},
    g=>g.checkpoint.workerActors[1].ppid=30,g=>g.checkpoint.actors.worker.children=[],
    g=>g.checkpoint.workerActors[0].children=[],g=>g.checkpoint.workerActors[0].children=[60,60],
    g=>g.checkpoint.workerActors[1].children=[40],g=>g.checkpoint.workerActors.push(g.checkpoint.workerActors[0]),
    g=>{const reused={...g.checkpoint.workerActors[0],start:'5001'};g.journal.actors['50:5001']=reused;g.checkpoint.workerActors.push(reused);},
    g=>delete g.journal.actors['60:6000'],g=>g.checkpoint.workerActors[1].uid=502,
    g=>{g.journal.actors['50:5000']={...g.journal.actors['50:5000']};delete g.journal.actors['50:5000'].pgid;},
    g=>{g.journal.actors['40:4000']={...g.journal.actors['40:4000']};delete g.journal.actors['40:4000'].ppid;}]){
    const bad=structuredClone(f);mutate(bad);assert.throws(()=>validateCheckpoint(bad.checkpoint,bad.config,bad.journal,here));}
});
test('fault evidence never upgrades the original fixture or UNKNOWN into recovery/business PASS',()=>{
  for(const id of Object.keys(CASES)){const {report}=recoveredReport(id),result=classifyFaultResult(report);
    assert.equal(result.status,'PASS_RECOVERY_VERIFIED');assert.equal(result.businessAcceptanceGranted,false);assert.equal(result.writeIntentApiWindowsCovered,false);}
  for(const mutate of [r=>r.recovery.status='FAIL_CLEANUP_UNKNOWN',r=>r.recovery.cleanup.privateKeychainDeletionVerified=false,
    r=>r.unregisteredActorSeen=true,r=>r.packagesUnchanged=false,r=>r.originalConfigurationMatched=false]){
    const {report}=recoveredReport('KF01-owner-after-seal');mutate(report);const result=classifyFaultResult(report);assert.equal(result.status,'FAIL_RECOVERY_UNKNOWN');assert.equal(result.restoreVerified,false);
  }
  const {report}=recoveredReport('KF03-guardian-before-worker');report.originalFixtureModified=true;assert.throws(()=>classifyFaultResult(report));
  report.originalFixtureModified=false;report.faultObserved=false;assert.equal(classifyFaultResult(report).status,'FAIL_INJECTION_NOT_CONFIRMED');
});
test('both architecture normal K2a proofs must exist and pass before a fault lease can be prepared',()=>{
  const pair={schemaVersion:1,kind:'M6_TWO_ARCHITECTURE_K2A_ADMISSION',sourceCommit:context.sourceCommit,
    targets:{'darwin-x64':k2a('darwin-x64'),'darwin-arm64':k2a('darwin-arm64')}};
  assert.equal(validateK2aPair(pair,context.sourceCommit),true);
  for(const mutate of [p=>delete p.targets['darwin-arm64'],p=>p.targets['darwin-arm64'].fixture.status='FAIL',
    p=>p.targets['darwin-x64'].fixture.nativeGate.status='NOT_EXECUTED',p=>p.targets['darwin-arm64'].recovery.originalConfigurationVerified=false,
    p=>p.targets['darwin-x64'].fixture.sourceCommit='b'.repeat(64)]){const bad=structuredClone(pair);mutate(bad);assert.throws(()=>validateK2aPair(bad,context.sourceCommit));}
});
