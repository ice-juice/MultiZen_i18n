/** Entire local state machine uses in-memory files/actors; no production native adapter exists. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {join,dirname} from 'node:path';
import {runFaultFramework,collectFaultOriginals} from './keychain-fault-ci.mjs';
import {CASES,BUDGETS} from './keychain-fault-contract.mjs';
import {protocolFixture,recoveredReport,context} from './keychain-fault-test-fixture.mjs';
import {digest} from './mac-keychain-compile.mjs';
function harness(caseId){
  const f=protocolFixture(caseId),normal=structuredClone(f.config);delete normal.fault;
  const original={user:[{path:'/original/keychain'}]},admission={current:{fixture:{...context,status:'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_GATE'},config:normal,original},
    pair:{targets:{'darwin-x64':{},'darwin-arm64':{}}},manifestSha256:'d'.repeat(64),nodeSha256:'f'.repeat(64)};
  const files=new Map(),actors=new Map(),calls=[];let config,clock=0,originalFixture;
  const put=(path,value)=>files.set(path,Buffer.from(JSON.stringify(value)+'\n'));
  const read=async path=>{if(!files.has(path))throw Object.assign(Error('missing'),{code:'ENOENT'});return files.get(path);};
  const exclusive=async(path,bytes)=>{assert.equal(files.has(path),false);files.set(path,Buffer.from(bytes));};
  const io={now:()=>clock,admit:async()=>admission,
    prepareFresh:async value=>{config=value;calls.push('prepare');put(join(config.runDirectory,'config.json'),config);},
    verifySources:async()=>{calls.push('sources');},verifyPackages:async()=>{calls.push('packages');},
    launchOwner:async value=>{
      assert.equal(value,config);calls.push('launch');
      put(join(config.runDirectory,'original.json'),original);
      f.journal.privateIdentity.path=config.keychainPath;
      for(const actor of [f.journal.owner,f.journal.guardian,...Object.values(f.journal.actors)])actors.set(actor.pid,actor);
      const checkpoint={...f.checkpoint,context:config.context,...config.fault,configSha256:config.configSha256ForHooks};
      put(join(config.runDirectory,'journal.json'),f.journal);checkpoint.journalSha256=digest(files.get(join(config.runDirectory,'journal.json')));
      put(join(config.runDirectory,'fault-checkpoint-ready.json'),checkpoint);
    },
    controller:()=>({now:()=>clock,hostMonotonicNs:()=>1n,wait:async ms=>{clock+=ms;},ownerExited:async()=>false,
      readPrivate:read,writeExclusive:exclusive,controllerActor:async()=>({status:'running',pid:10,ppid:1,pgid:10,uid:501}),
      observe:async pid=>structuredClone(actors.get(pid)??{status:'absent',pid}),hashImage:async()=> 'f'.repeat(64),
      groupActors:async()=>[...actors.values()].filter(actor=>actor.pgid===40),verifySources:io.verifySources,verifyPackages:io.verifyPackages,
      killExact:async(actor,guard)=>{calls.push('kill:'+actor.pid);actors.delete(actor.pid);return {sent:true,actionMonotonicMs:clock,finalObservation:{actor,imageSha256:guard.imageSha256,monotonicMs:clock}};}}),
    waitStopped:async(_config,ms,options)=>{assert.ok(ms>0&&ms<=BUDGETS.guardianMs);assert.equal(options.checkpointConfirmed,true,'confirmed injection must require the immutable witness');calls.push('stopped');actors.clear();
      const ownerKilled=CASES[caseId].victims.includes('owner');put(config.output,{status:ownerKilled?'RUNNING':'FAIL',
        error:caseId==='KF03-guardian-before-worker'?'GUARDIAN_LOST_BEFORE_SIDE_EFFECT':'FAULT_INJECTION_CONFIRMED',nativeGate:{probes:[]}});
      originalFixture=Buffer.from(files.get(config.output));},
    readPrivate:read,writeExclusive:exclusive,
    recover:async(_config,ms)=>{assert.ok(ms>0&&ms<=BUDGETS.recoveryMs);assert.equal(actors.size,0);calls.push('recover');
      const result=recoveredReport(caseId).report.recovery;result.cleanup.restoredConfiguration=original;return result;},
    originalMatches:(a,b)=>JSON.stringify(a)===JSON.stringify(b),haltAccount:async()=>{calls.push('halt');}};
  io.reduce=async(_config,report)=>({status:report.status,restoreVerified:report.status==='PASS_RECOVERY_VERIFIED',reportStatusTrusted:false});
  return {io,files,calls,getConfig:()=>config,getOriginal:()=>originalFixture};
}
test('all four simulated complete cases preserve original FAIL/RUNNING and scope success to actual recovery',async()=>{
  for(const caseId of Object.keys(CASES)){
    const h=harness(caseId),report=await runFaultFramework(context,caseId,h.io);
    assert.equal(report.status,'PASS_RECOVERY_VERIFIED');assert.equal(report.businessAcceptanceGranted,false);assert.equal(report.publicationAuthorized,false);
    assert.equal(report.writeIntentApiWindowsCovered,false);assert.ok(h.calls.indexOf('stopped')<h.calls.indexOf('recover'));
    assert.deepEqual(h.files.get(h.getConfig().output),h.getOriginal());assert.ok(!h.calls.includes('halt'));
  }
});
test('independent UNKNOWN halts the account once and does not rewrite or qualify the original fixture',async()=>{
  const h=harness('KF04-owner-and-guardian');h.io.recover=async()=>({status:'FAIL_CLEANUP_UNKNOWN',fixtureStatusModified:false});
  const report=await runFaultFramework(context,'KF04-owner-and-guardian',h.io);
  assert.equal(report.status,'FAIL_RECOVERY_UNKNOWN');assert.equal(report.restoreVerified,false);assert.equal(h.calls.filter(x=>x==='halt').length,1);
  assert.deepEqual(h.files.get(h.getConfig().output),h.getOriginal());
});
test('a recovery adapter that changes the original fixture cannot manufacture PASS',async()=>{
  const h=harness('KF01-owner-after-seal'),recover=h.io.recover;
  h.io.recover=async(...args)=>{const value=await recover(...args);h.files.set(h.getConfig().output,Buffer.from('{"status":"PASS"}\n'));return value;};
  const report=await runFaultFramework(context,'KF01-owner-after-seal',h.io);assert.equal(report.status,'FAIL_RECOVERY_UNKNOWN');
  assert.equal(report.originalFixtureModified,true);assert.equal(h.calls.filter(x=>x==='halt').length,1);
  assert.deepEqual(h.files.get(join(h.getConfig().runDirectory,'fixture-before-recovery.json')),h.getOriginal());
  assert.equal(report.originalFixtureSha256,digest(h.getOriginal()));
});
test('later collection takes recovery originals absent at first collection without rewriting earlier run UNKNOWN',async()=>{
  const h=harness('KF04-owner-and-guardian');h.io.recover=async()=>{throw Error('RECOVERY_NOT_STARTED_BEFORE_ENTRY_EXIT');};
  await runFaultFramework(context,'KF04-owner-and-guardian',h.io);const config=h.getConfig(),casePath=config.output.replace('fixture.json','case-report.json'),prior=Buffer.from(h.files.get(casePath));
  const recovery=Buffer.from('{"status":"PASS_INDEPENDENT_KEYCHAIN_RECOVERY","fixtureStatusModified":false}\n');
  h.files.set(config.output.replace('fixture.json','recovery.json'),recovery);
  h.io.writeExclusive=async(path,bytes)=>{if(h.files.has(path))assert.deepEqual(h.files.get(path),Buffer.from(bytes));else h.files.set(path,Buffer.from(bytes));};
  h.io.writeCollection=h.io.writeExclusive;
  h.io.reduce=async(_config,report)=>{assert.equal(report.originals['recovery.json'].sha256,digest(recovery));return {status:'PASS_RECOVERY_VERIFIED',restoreVerified:true};};
  await collectFaultOriginals(context,config,h.io);assert.deepEqual(h.files.get(casePath),prior);
  assert.deepEqual(h.files.get(join(dirname(config.output),'originals/recovery.json')),recovery);
  assert.ok(h.files.has(config.output.replace('fixture.json','collection.json')));
});
