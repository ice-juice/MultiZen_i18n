/** Production invocation guards only; native processes and Keychains are never invoked. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {assertNoIntakeCredential,fixedOwnerInvocation,authorizeNativeSignal,validateRecordedRecovery,bindAdmittedFault,readStopWitness,waitForStoppedActors} from './keychain-fault-native.mjs';
import {freshFaultConfig} from './keychain-fault-ci.mjs';
import {normalK2aRaw,protocolFixture,context,here as syntheticHere} from './keychain-fault-test-fixture.mjs';
import {join,basename} from 'node:path';
import {digest} from './mac-keychain-compile.mjs';
function fixture(caseId='KF04-owner-and-guardian'){
  const current=normalK2aRaw('darwin-x64',context.runId,context.runAttempt).graph;
  current.config.pythonExecutable='/native/python-launcher';current.config.pythonIdentity.launcher={path:'/native/python-launcher',sha256:'9'.repeat(64)};
  const config=freshFaultConfig({current,pair:{targets:{'darwin-x64':{},'darwin-arm64':{}}},manifestSha256:'7'.repeat(64),nodeSha256:'f'.repeat(64)},context,caseId),f=protocolFixture(caseId);
  Object.assign(f.checkpoint,config.fault,{context,configSha256:config.configSha256ForHooks});return {config,checkpoint:f.checkpoint,current};
}
test('owner invocation is fixed gate with fixed config and no command/path/signal options',()=>{
  const f=fixture(),call=fixedOwnerInvocation(f.config);assert.equal(call.command,f.config.pythonExecutable);assert.equal(call.args.at(-1),'gate');
  assert.equal(call.args.at(-2),f.config.runDirectory.replace(/[\\/]$/,'')+(process.platform==='win32'?'\\':'/')+'config.json');
  const bad=structuredClone(f.config);bad.runDirectory='/foreign';assert.throws(()=>fixedOwnerInvocation(bad));
  const launcher=structuredClone(f.config);launcher.pythonExecutable='/foreign/python';assert.throws(()=>fixedOwnerInvocation(launcher));
});
test('production signal gate enforces guardian then owner, no replay or unrelated PID and exact config nonce',()=>{
  const {config,checkpoint}=fixture();
  assert.deepEqual(authorizeNativeSignal(config,checkpoint,checkpoint.actors.guardian,0,10),{pid:checkpoint.actors.guardian.pid,signal:'SIGKILL'});
  assert.throws(()=>authorizeNativeSignal(config,checkpoint,checkpoint.actors.owner,0,10));
  assert.throws(()=>authorizeNativeSignal(config,checkpoint,checkpoint.actors.owner,2,10));
  assert.throws(()=>authorizeNativeSignal(config,checkpoint,checkpoint.actors.guardian,0,checkpoint.actors.guardian.pid));
  const changed=structuredClone(checkpoint);changed.nonce='0'.repeat(64);assert.throws(()=>authorizeNativeSignal(config,changed,checkpoint.actors.guardian,0,10));
});
test('execution credential inheritance and already UNKNOWN recovery are refused without actions',()=>{
  assertNoIntakeCredential({});for(const key of ['GH_TOKEN','GITHUB_TOKEN','XRAY_ENGINE_GITHUB_TOKEN'])assert.throws(()=>assertNoIntakeCredential({[key]:'synthetic'}),/CREDENTIAL/);
  const {config,current}=fixture(),result={...current.recovery,configSha256:config.configSha256ForHooks};validateRecordedRecovery(result,context,config);
  for(const mutate of [r=>r.status='FAIL_CLEANUP_UNKNOWN',r=>r.fixtureStatusModified=true,r=>r.originalConfigurationVerified=false,r=>r.cleanup.error='UNKNOWN',r=>r.runAttempt='99']){
    const bad=structuredClone(result);mutate(bad);assert.throws(()=>validateRecordedRecovery(bad,context,config));}
});
test('a self-consistent resumed config still must match this job admitted helper, Python and package bindings',()=>{
  const {config,current}=fixture(),admitted={current,manifestSha256:config.fault.admissionSha256,nodeSha256:config.fault.nodeSha256};assert.equal(bindAdmittedFault(config,admitted),true);
  for(const mutate of [c=>c.helperSha256='0'.repeat(64),c=>c.pythonIdentity.runtime.path='/other/python',c=>c.bundles[0].bundle='/other/A.app',
    c=>c.receiptSha256.a='0'.repeat(64),c=>c.context.runId='999',c=>c.sourceSha256={}]){const changed=structuredClone(config);mutate(changed);assert.throws(()=>bindAdmittedFault(changed,admitted));}
});

function stopHarness({checkpoint=true,caseId='KF01-owner-after-seal'}={}){
  const f=protocolFixture(caseId),files=new Map(),reads=[],observations=[];
  const login={path:'/original/keychain',apiPath:'/original/keychain',dev:'1',ino:'1',uid:501,mode:0o600};
  f.journal.original={userDefault:login,effectiveDefault:login,user:[login],effective:[login],common:[],system:[],dynamic:[]};let clock=0,live=true;
  const put=(name,value)=>files.set(join(f.config.runDirectory,name),Buffer.from(JSON.stringify(value)+'\n'));
  const final=structuredClone(f.journal);put('journal.json',final);put('original.json',f.journal.original);
  if(checkpoint){put('fault-checkpoint-journal.json',f.journal);f.checkpoint.journalSha256=digest(files.get(join(f.config.runDirectory,'fault-checkpoint-journal.json')));
    put('fault-checkpoint-ready.json',f.checkpoint);}
  const io={now:()=>clock,ownerPid:f.journal.owner.pid,
    readPrivate:async path=>{reads.push(basename(path));if(!files.has(path))throw Object.assign(Error('absent'),{code:'ENOENT'});return files.get(path);},
    observe:async pid=>{observations.push(pid);return live?structuredClone(pid===f.journal.owner.pid?f.journal.owner:f.journal.guardian):{pid,status:'absent'};},
    wait:async ms=>{clock+=ms;live=false;}};
  return {...f,files,reads,observations,put,io,final,setLive:value=>{live=value;},advance:ms=>{clock+=ms;}};
}
test('stop wait reads frozen checkpoint actors and never observes the live journal while guardian is restoring',async()=>{
  const h=stopHarness(),read=h.io.readPrivate;
  h.io.readPrivate=async path=>{if(basename(path)==='journal.json')assert.equal(h.observations.length,4,'no final read before both stop observations');return read(path);};
  h.io.wait=async ms=>{h.advance(ms);h.setLive(false);h.put('journal.json',{...h.final,owner:{...h.final.owner,children:[111]},guardian:{...h.final.guardian,children:[222]},actors:{'999:1':{pid:999}},ownedGroups:[999]});};
  const result=await waitForStoppedActors(h.config,syntheticHere,500,h.io);
  assert.equal(result.source,'immutable-checkpoint-journal');assert.equal(h.reads.filter(x=>x==='journal.json').length,1);
  assert.equal(h.reads.filter(x=>x==='fault-checkpoint-journal.json').length,1);
  assert.equal(h.reads.filter(x=>x==='fault-checkpoint-ready.json').length,1);
  assert.deepEqual(h.observations,[h.journal.owner.pid,h.journal.guardian.pid,h.journal.owner.pid,h.journal.guardian.pid]);
});

test('KF02 final journal preserves checkpoint actor identities and all groups while permitting recovery helpers',async()=>{
  for(const mutate of [j=>delete j.actors['50:5000'],j=>j.ownedGroups=[40],j=>j.actors['50:5000'].start='5001',
    j=>j.actors['50:5000'].uid=502,j=>j.actors['50:5000'].ppid=1,j=>j.actors['50:5000'].pgid=40,j=>j.actors['50:5000'].executable='/foreign/image']){
    const h=stopHarness({caseId:'KF02-worker-native-ready'});h.setLive(false);mutate(h.final);h.put('journal.json',h.final);
    await assert.rejects(waitForStoppedActors(h.config,syntheticHere,500,h.io),/CHECKPOINT_ACTOR_DROPPED|CHECKPOINT_GROUP_DROPPED|FAULT_ACTOR/);}
  const h=stopHarness({caseId:'KF02-worker-native-ready'});h.setLive(false);
  h.final.actors['70:7000']={...h.final.actors['50:5000'],pid:70,pgid:70,start:'7000'};h.final.ownedGroups.push(70);
  h.final.actors['40:4000'].children=[];h.put('journal.json',h.final);
  assert.equal((await waitForStoppedActors(h.config,syntheticHere,500,h.io)).source,'immutable-checkpoint-journal');
});
test('exact checkpoint and optional injection binding reject changed context, hash, nonce and actor identity without fallback',async()=>{
  for(const change of [h=>h.checkpoint.journalSha256='0'.repeat(64),h=>h.checkpoint.caseId='KF04-owner-and-guardian',
    h=>h.checkpoint.nonce='0'.repeat(64),h=>h.checkpoint.configSha256='0'.repeat(64),h=>h.checkpoint.context={...h.checkpoint.context,runId:'999'},
    h=>h.checkpoint.actors.owner={...h.checkpoint.actors.owner,start:'999'},h=>h.checkpoint.actors.guardian={...h.checkpoint.actors.guardian,executable:'/other'}]){
    const h=stopHarness();change(h);h.put('fault-checkpoint-ready.json',h.checkpoint);
    await assert.rejects(readStopWitness(h.config,syntheticHere,h.io));assert.ok(!h.reads.includes('journal.json'));assert.equal(h.observations.length,0);
  }
  const h=stopHarness(),injection={schemaVersion:1,kind:'M6_KEYCHAIN_FAULT_INJECTION',context:h.config.context,
    ...Object.fromEntries(['caseId','executionId','nonce'].map(key=>[key,h.config.fault[key]])),
    checkpointSha256:digest(h.files.get(join(h.config.runDirectory,'fault-checkpoint-ready.json'))),journalSha256:h.checkpoint.journalSha256};
  h.put('fault-injection.json',injection);assert.equal((await readStopWitness(h.config,syntheticHere,h.io)).source,'immutable-checkpoint-journal');
  for(const key of ['checkpointSha256','journalSha256','nonce']){h.put('fault-injection.json',{...injection,[key]:'0'.repeat(64)});await assert.rejects(readStopWitness(h.config,syntheticHere,h.io));}
});
test('partial or malformed checkpoint never degrades into a live-journal read',async()=>{
  for(const name of ['fault-checkpoint-ready.json','fault-checkpoint-journal.json']){
    const h=stopHarness();h.files.delete(join(h.config.runDirectory,name));await assert.rejects(readStopWitness(h.config,syntheticHere,h.io),/PAIR_INCOMPLETE/);
    assert.ok(!h.reads.includes('journal.json'));
  }
  const h=stopHarness();h.files.set(join(h.config.runDirectory,'fault-checkpoint-ready.json'),Buffer.from('{'));
  await assert.rejects(readStopWitness(h.config,syntheticHere,h.io),SyntaxError);assert.ok(!h.reads.includes('journal.json'));
});
test('early setup retains one strict initial journal only when both checkpoint files and every signal record are absent',async()=>{
  const h=stopHarness({checkpoint:false});h.setLive(false);
  assert.equal((await waitForStoppedActors(h.config,syntheticHere,500,h.io)).source,'strict-early-journal');
  assert.equal(h.reads.filter(x=>x==='journal.json').length,2,'initial witness and final state only');
  const names=['fault-injection.json','fault-release.json','fault-release-consumed.json',
    ...['owner','guardian','worker'].flatMap(role=>['fault-action-'+role+'.json','fault-stopped-'+role+'.json'])];
  for(const name of names){const bad=stopHarness({checkpoint:false});bad.put(name,{});
    await assert.rejects(readStopWitness(bad.config,syntheticHere,bad.io),/SIGNAL_WITHOUT_CHECKPOINT/);assert.ok(!bad.reads.includes('journal.json'));}
  const confirmed=stopHarness({checkpoint:false});await assert.rejects(readStopWitness(confirmed.config,syntheticHere,{...confirmed.io,checkpointConfirmed:true}),/CONFIRMED_CHECKPOINT_MISSING/);
  for(const missing of ['journal','guardian']){const bad=stopHarness({checkpoint:false});
    if(missing==='journal')bad.files.delete(join(bad.config.runDirectory,'journal.json'));else{delete bad.journal.guardian;bad.put('journal.json',bad.journal);}
    await assert.rejects(readStopWitness(bad.config,syntheticHere,bad.io));}
});
test('resumed early fallback refuses a bound case report recording checkpoint or signal confirmation',async()=>{
  const h=stopHarness({checkpoint:false}),report={schemaVersion:1,kind:'M6_MAC_KEYCHAIN_FAULT_CASE',context:h.config.context,
    caseId:h.config.fault.caseId,executionId:h.config.fault.executionId,checkpointConfirmed:false,faultObserved:false};
  const path=h.config.output.replace('fixture.json','case-report.json'),save=value=>h.files.set(path,Buffer.from(JSON.stringify(value)));
  save(report);assert.equal((await readStopWitness(h.config,syntheticHere,h.io)).source,'strict-early-journal');
  for(const change of [{checkpointConfirmed:true},{faultObserved:true},{checkpointSha256:'a'.repeat(64)},
    {injectionSha256:'a'.repeat(64)},{injections:[{}]},{context:{...report.context,runId:'999'}},{executionId:'foreign'}]){
    save({...report,...change});h.reads.length=0;await assert.rejects(readStopWitness(h.config,syntheticHere,h.io));assert.ok(!h.reads.includes('journal.json'));
  }
});
test('missing or malformed original configuration is never accepted as two equal absent values',async()=>{
  for(const change of [h=>h.files.delete(join(h.config.runDirectory,'original.json')),h=>h.put('original.json',{}),
    h=>h.put('original.json',{...h.journal.original,userDefault:null}),h=>h.put('original.json',{...h.journal.original,system:null}),
    h=>{delete h.journal.original;h.put('journal.json',h.journal);}]){
    const h=stopHarness({checkpoint:false});change(h);await assert.rejects(readStopWitness(h.config,syntheticHere,h.io));
  }
});
test('strict file-reader failures including permissions, aliases and metadata replacement propagate without retry or fallback',async()=>{
  for(const failure of ['EACCES','ELOOP','FAULT_FILE_CHANGED_WHILE_READ','FAULT_OPENED_FILE_CHANGED','FAULT_DIRECTORY_ALIAS','FAULT_DIRECTORY_UID']){
    const h=stopHarness(),error=Object.assign(Error(failure),{code:failure});let calls=0;
    h.io.readPrivate=async()=>{calls++;throw error;};await assert.rejects(readStopWitness(h.config,syntheticHere,h.io),actual=>
      actual.code===failure&&actual.message==='FAULT_STOP_READ_FAILED:witness:fault-checkpoint-ready.json:'+failure);assert.equal(calls,1);
  }
});
test('read diagnostics expose only the fixed basename, phase and bounded error label',async()=>{
  const h=stopHarness();h.setLive(false);const read=h.io.readPrivate;
  h.io.readPrivate=async path=>{if(basename(path)==='journal.json')throw Object.assign(Error('unknown contents SECRET_VALUE'),{code:'EIO'});return read(path);};
  await assert.rejects(waitForStoppedActors(h.config,syntheticHere,500,h.io),error=>
    error.message==='FAULT_STOP_READ_FAILED:final-journal:journal.json:EIO'&&!error.message.includes('SECRET_VALUE'));
});
test('alive, unknown or late stop observations cannot trigger final-state reading',async()=>{
  for(const mode of ['alive','unknown','throws','late']){const h=stopHarness();h.io.wait=async ms=>h.advance(ms);
    h.io.observe=async pid=>{h.observations.push(pid);if(mode==='late'){h.advance(501);return {pid,status:'absent'};}
      if(mode==='throws')throw Error('native unknown');if(mode==='unknown')return {pid,status:'unknown'};
      return structuredClone(pid===h.journal.owner.pid?h.journal.owner:h.journal.guardian);};
    await assert.rejects(waitForStoppedActors(h.config,syntheticHere,500,h.io),/STOP_UNKNOWN/);assert.ok(!h.reads.includes('journal.json'));
  }
});
test('one deadline includes witness reads and final reads and never resets per observation',async()=>{
  for(const slow of ['witness','final']){const h=stopHarness();h.setLive(false);const read=h.io.readPrivate;
    h.io.readPrivate=async path=>{const value=await read(path);if(slow==='witness'&&basename(path)==='fault-checkpoint-ready.json'||slow==='final'&&basename(path)==='journal.json')h.advance(501);return value;};
    await assert.rejects(waitForStoppedActors(h.config,syntheticHere,500,h.io),/STOP_UNKNOWN/);
    if(slow==='witness')assert.equal(h.observations.length,0);
  }
});
test('final actor core identity, original settings and pending launches must remain valid; child snapshots are not identities',async()=>{
  const changes=[j=>j.owner.start='999',j=>j.guardian.uid=502,j=>j.guardian.executable='/other',j=>j.owner.ppid=999,j=>j.guardian.pgid=999,
    j=>j.original={changed:true},...['workerLaunchPending','nativeHelperLaunchPending','partitionLaunchPending'].map(key=>j=>j[key]={pid:123})];
  for(const change of changes){const h=stopHarness();h.setLive(false);change(h.final);h.put('journal.json',h.final);
    await assert.rejects(waitForStoppedActors(h.config,syntheticHere,500,h.io));assert.equal(h.observations.length,2);}
});
