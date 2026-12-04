/** Simulated I/O only. These tests never signal, launch an application or access Keychains. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {digest} from './mac-keychain-compile.mjs';
import {CASES,BUDGETS} from './keychain-fault-contract.mjs';
import {controlCheckpoint} from './keychain-fault-controller.mjs';
import {protocolFixture,here,context} from './keychain-fault-test-fixture.mjs';
import {admitFault} from './keychain-fault-admission.mjs';
import {main,parseFaultArguments,runFaultFramework} from './keychain-fault-ci.mjs';
function harness(caseId){
  const f=protocolFixture(caseId),files=new Map(),writes=[],signals=[],events=[];let clock=0,host=1n;
  const put=(name,value)=>files.set(join(f.paths.run,name),Buffer.from(JSON.stringify(value)+'\n'));
  f.checkpoint.journalSha256=digest(Buffer.from(JSON.stringify(f.journal)+'\n'));put('journal.json',f.journal);put('fault-checkpoint-ready.json',f.checkpoint);
  const actors=new Map([f.journal.owner,f.journal.guardian,...Object.values(f.journal.actors)].map(actor=>[actor.pid,structuredClone(actor)]));
  const missing=()=>Object.assign(Error('missing'),{code:'ENOENT'});
  const io={now:()=>clock,hostMonotonicNs:()=>host,wait:async ms=>{clock+=ms;},ownerExited:async()=>false,
    readPrivate:async path=>{if(!files.has(path))throw missing();return files.get(path);},
    writeExclusive:async(path,bytes)=>{assert.equal(files.has(path),false,'EXCLUSIVE_FILE_ALREADY_EXISTS');files.set(path,Buffer.from(bytes));writes.push(path);},
    controllerActor:async()=>({status:'running',pid:10,ppid:1,pgid:10,uid:501,start:'1000',executable:'/controller'}),
    observe:async pid=>structuredClone(actors.get(pid)??{status:'absent',pid}),hashImage:async()=> 'f'.repeat(64),
    groupActors:async groups=>[...actors.values()].filter(actor=>groups.includes(actor.pgid)),
    verifySources:async()=>{events.push('source-check');},verifyPackages:async()=>{events.push('package-check');},
    killExact:async(actor,guard)=>{signals.push(actor.pid);events.push('SIGKILL');actors.delete(actor.pid);return {sent:true,actionMonotonicMs:clock,finalObservation:{actor,imageSha256:guard.imageSha256,monotonicMs:clock}};}};
  return {f,io,files,writes,signals,events,put,actors,setClock:value=>{clock=value;},setHost:value=>{host=value;}};
}
test('all four fixed checkpoint controllers record exact intended signals and confirmed stops',async()=>{
  for(const caseId of Object.keys(CASES)){
    const h=harness(caseId),result=await controlCheckpoint(h.f.config,here,h.io,BUDGETS.caseMs);
    assert.equal(result.faultObserved,true);assert.deepEqual(result.injections.map(row=>row.role),CASES[caseId].victims);
    assert.deepEqual(h.signals,CASES[caseId].victims.map(role=>h.f.checkpoint.actors[role].pid));
    assert.deepEqual(h.files.get(join(h.f.paths.run,'journal.json')),h.files.get(join(h.f.paths.run,'fault-checkpoint-journal.json')));
    const ack=JSON.parse(h.files.get(join(h.f.paths.run,'fault-release.json')));assert.equal(ack.nonce,h.f.config.fault.nonce);assert.equal(ack.sequence,1);
    assert.equal(ack.injectionSha256,digest(h.files.get(join(h.f.paths.run,'fault-injection.json'))));
    assert.ok(h.events.indexOf('package-check')<h.events.indexOf('SIGKILL'));
  }
});
test('unknown/reused PID, changed source/config/journal, expiry and controller group reject before any signal',async()=>{
  const mutations=[
    h=>h.actors.set(20,{...h.actors.get(20),start:'2001'}),h=>h.actors.set(20,{...h.actors.get(20),status:'unknown'}),
    h=>h.actors.set(20,{...h.actors.get(20),executable:'/other/python'}),h=>h.actors.set(20,{...h.actors.get(20),uid:502}),
    h=>h.io.hashImage=async()=> '0'.repeat(64),h=>h.io.verifySources=async()=>{throw Error('SOURCE_CHANGED');},
    h=>h.io.verifyPackages=async()=>{throw Error('PACKAGE_CHANGED');},
    h=>h.f.config.fault.nonce='0'.repeat(64),h=>h.put('journal.json',{...h.f.journal,intent:'create'}),
    h=>h.setHost(999999999999999999n),h=>h.io.controllerActor=async()=>({...h.f.journal.owner,pid:90})
  ];
  for(const mutate of mutations){const h=harness('KF01-owner-after-seal');mutate(h);await assert.rejects(controlCheckpoint(h.f.config,here,h.io,BUDGETS.caseMs));assert.deepEqual(h.signals,[]);}
});
test('KF02 rejects a newly observed application descendant absent from the durable tree',async()=>{
  const h=harness('KF02-worker-native-ready');h.actors.get(50).children=[61];
  await assert.rejects(controlCheckpoint(h.f.config,here,h.io,BUDGETS.caseMs),/UNREGISTERED_DESCENDANT/);assert.deepEqual(h.signals,[]);
  const unknown=harness('KF02-worker-native-ready');unknown.actors.set(60,{...unknown.f.journal.actors['50:5000'],pid:60,start:'6000'});
  await assert.rejects(controlCheckpoint(unknown.f.config,here,unknown.io,BUDGETS.caseMs));assert.deepEqual(unknown.signals,[]);
});
test('signal success alone and permanently UNKNOWN exit observation never produce release',async()=>{
  for(const unknown of [false,true]){const h=harness('KF01-owner-after-seal');
    h.io.killExact=async(actor,guard)=>{h.signals.push(actor.pid);if(unknown)h.actors.set(actor.pid,{pid:actor.pid,status:'unknown'});
      return {sent:true,actionMonotonicMs:h.io.now(),finalObservation:{actor,imageSha256:guard.imageSha256,monotonicMs:h.io.now()}};};
    await assert.rejects(controlCheckpoint(h.f.config,here,h.io,BUDGETS.caseMs),/STOP_NOT_CONFIRMED/);
    assert.equal(h.signals.length,1);assert.ok(!h.files.has(join(h.f.paths.run,'fault-release.json')));
  }
});

test('KF02 scans the separate application group and rejects reparenting or missing edges without signals',async()=>{
  for(const mutate of [h=>h.actors.get(50).ppid=30,h=>h.actors.get(40).children=[],
    h=>h.actors.set(61,{...h.actors.get(50),pid:61,start:'6100'}),
    h=>{const observe=h.io.observe;let reads=0;h.io.observe=async pid=>{const actor=await observe(pid);
      if(pid===50&&++reads===3)actor.start='5001';return actor;};}]){
    const h=harness('KF02-worker-native-ready');mutate(h);
    await assert.rejects(controlCheckpoint(h.f.config,here,h.io,BUDGETS.caseMs));assert.deepEqual(h.signals,[]);}
  const h=harness('KF02-worker-native-ready'),groups=[];
  const scan=h.io.groupActors;h.io.groupActors=async requested=>{groups.push([...requested]);return scan(requested);};
  await controlCheckpoint(h.f.config,here,h.io,BUDGETS.caseMs);
  assert.ok(groups.length>=2&&groups.every(row=>row.includes(40)&&row.includes(50)));assert.deepEqual(h.signals,[40]);
  const foreign=harness('KF02-worker-native-ready'),actor={...foreign.actors.get(50),pid:61,ppid:20,start:'6100'};
  foreign.actors.set(61,actor);foreign.f.journal.actors['61:6100']=actor;foreign.put('journal.json',foreign.f.journal);
  foreign.f.checkpoint.journalSha256=digest(foreign.files.get(join(foreign.f.paths.run,'journal.json')));foreign.put('fault-checkpoint-ready.json',foreign.f.checkpoint);
  await assert.rejects(controlCheckpoint(foreign.f.config,here,foreign.io,BUDGETS.caseMs),/FAULT_GROUP_ACTOR_OUTSIDE_WORKER_TREE/);
  assert.deepEqual(foreign.signals,[]);
});
test('duplicate checkpoint collection/replayed action is refused without a second signal',async()=>{
  const h=harness('KF03-guardian-before-worker');await controlCheckpoint(h.f.config,here,h.io,BUDGETS.caseMs);
  await assert.rejects(controlCheckpoint(h.f.config,here,h.io,BUDGETS.caseMs));assert.equal(h.signals.length,1);
});
test('stalled observations share the absolute case budget and never reach the signal adapter',async()=>{
  const h=harness('KF01-owner-after-seal');h.io.observe=async()=>new Promise(()=>{});
  await assert.rejects(controlCheckpoint(h.f.config,here,h.io,20),/FAULT_CASE_TIMEOUT/);assert.deepEqual(h.signals,[]);
});
test('slow kernel observations retain their real start time and cannot be refreshed by a later image hash',async()=>{
  const h=harness('KF01-owner-after-seal'),observe=h.io.observe;
  h.io.observe=async pid=>{const actor=await observe(pid);h.setClock(h.io.now()+1100);return actor;};
  await assert.rejects(controlCheckpoint(h.f.config,here,h.io,BUDGETS.caseMs),/OBSERVATION_TOO_SLOW/);assert.deepEqual(h.signals,[]);
});
test('missing cross-architecture originals refuse before package/lease execution; malformed CLI never reaches native context',async()=>{
  let calls=0;
  await assert.rejects(admitFault(context,here,{read:async()=>{throw Error('ADMISSION_ORIGINALS_ABSENT');},freeze:async()=>{calls++;},inspect:async()=>{calls++;}}),/ADMISSION_ORIGINALS_ABSENT/);
  await assert.rejects(runFaultFramework(context,'KF01-owner-after-seal',{now:()=>0,admit:async()=>{throw Error('K2A_NOT_ADMITTED');},prepareFresh:async()=>{calls++;},launchOwner:async()=>{calls++;}}),/K2A_NOT_ADMITTED/);
  assert.equal(calls,0);await assert.rejects(main(['run','--pid','5']));
  for(const argv of [['run','--pid','5'],['run','--case','shell'],['run','--case','KF01-owner-after-seal','--signal','SIGTERM'],['run','--path','/tmp']])assert.throws(()=>parseFaultArguments(argv));
});
