/** Fixed fault controller. Native I/O is supplied only by the prerequisite-gated entry. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {BUDGETS,validateCheckpoint,validateFaultConfig,exactActor,actorStopped,validateSignalObservations} from './keychain-fault-contract.mjs';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
export async function controlCheckpoint(config,here,io,caseDeadline){
  const {paths,spec}=validateFaultConfig(config,here),remaining=()=>{const left=caseDeadline-io.now();assert.ok(left>0,'FAULT_CASE_TIMEOUT');return left;};
  const originalIo=io;io={...io};
  for(const name of ['readPrivate','writeExclusive','ownerExited','wait','controllerActor','observe','groupActors','verifySources','verifyPackages','hashImage','killExact']){
    io[name]=async(...args)=>{let timer;try{return await Promise.race([Promise.resolve().then(()=>originalIo[name](...args)),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('FAULT_CASE_TIMEOUT')),remaining());})]);}finally{clearTimeout(timer);}};
  }
  let readyBytes;const readyDeadline=io.now()+Math.min(300000,remaining());
  while(io.now()<readyDeadline){
    try{readyBytes=await io.readPrivate(join(paths.run,'fault-checkpoint-ready.json'));break;}catch(error){if(error.code!=='ENOENT')throw error;}
    if(await io.ownerExited())throw Error('FAULT_OWNER_EXITED_BEFORE_CHECKPOINT');
    await io.wait(25);
  }
  assert.ok(readyBytes,'FAULT_CHECKPOINT_NOT_REACHED');
  const ready=JSON.parse(readyBytes),journalPath=join(paths.run,'journal.json'),journalBytes=await io.readPrivate(journalPath),journal=JSON.parse(journalBytes);
  const victims=validateCheckpoint(ready,config,journal,here);assert.equal(digest(journalBytes),ready.journalSha256);
  assert.deepEqual(await io.readPrivate(journalPath),journalBytes,'FAULT_JOURNAL_NOT_STABLE');
  assert.match(ready.monotonicDeadlineNs,/^[1-9][0-9]*$/);
  assert.ok(BigInt(ready.monotonicDeadlineNs)-io.hostMonotonicNs()<=31000000000n,'FAULT_MONOTONIC_ORIGIN_NOT_SHARED');
  const pauseAlive=()=>assert.ok(BigInt(ready.monotonicDeadlineNs)-io.hostMonotonicNs()>1000000000n,'FAULT_BARRIER_EXPIRED');
  pauseAlive();
  const controller=await io.controllerActor();assert.equal(controller.status,'running');assert.equal(controller.uid,config.uid);
  for(const actor of [journal.owner,journal.guardian,...Object.values(journal.actors)]){
    assert.notEqual(controller.pid,actor.pid,'FAULT_CONTROLLER_IS_VICTIM');assert.notEqual(controller.pgid,actor.pgid,'FAULT_CONTROLLER_IN_OWNED_GROUP');}
  // Freeze the original bytes at the barrier; recovery may subsequently change journal.json.
  await io.writeExclusive(join(paths.run,'fault-checkpoint-journal.json'),journalBytes);
  await io.verifySources();await io.verifyPackages();
  const checkTree=async()=>{
    for(const actor of ready.workerActors??[])exactActor(await io.observe(actor.pid),actor);
    const groupActors=await io.groupActors(journal.ownedGroups??[]);
    if(!spec.victims.includes('worker'))assert.deepEqual(groupActors,[],'FAULT_HELPER_STILL_RUNNING_AT_SEALED_CHECKPOINT');
    for(const actor of groupActors){
      exactActor(actor,journal.actors[actor.pid+':'+actor.start]??{});
      if(ready.actors.worker)assert.ok([ready.actors.worker,...ready.workerActors].some(saved=>saved.pid===actor.pid),'FAULT_GROUP_ACTOR_OUTSIDE_WORKER_TREE');
    }
    if(ready.actors.worker){const current=await io.observe(ready.actors.worker.pid);exactActor(current,ready.actors.worker);
      const saved=new Set(ready.workerActors.map(actor=>actor.pid));for(const pid of current.children??[])assert.ok(saved.has(pid),'FAULT_UNREGISTERED_CHILD_UNKNOWN');
      assert.deepEqual([...current.children].sort((a,b)=>a-b),[...ready.actors.worker.children].sort((a,b)=>a-b),'FAULT_WORKER_TREE_CHANGED');
      for(const actor of ready.workerActors){const current=await io.observe(actor.pid);exactActor(current,actor);
        for(const pid of current.children??[])assert.ok(saved.has(pid),'FAULT_UNREGISTERED_DESCENDANT_UNKNOWN');
        assert.deepEqual([...current.children].sort((a,b)=>a-b),[...actor.children].sort((a,b)=>a-b),'FAULT_WORKER_TREE_CHANGED');}}
  };
  await checkTree();
  const injections=[],checkpointSha256=digest(readyBytes);
  for(const {role,actor}of victims){
    remaining();pauseAlive();assert.deepEqual(await io.readPrivate(journalPath),journalBytes,'FAULT_JOURNAL_CHANGED_BEFORE_SIGNAL');
    assert.deepEqual(await io.readPrivate(join(paths.run,'fault-checkpoint-ready.json')),readyBytes,'FAULT_CHECKPOINT_CHANGED');
    await io.verifySources();await checkTree();
    const imageSha256=role==='worker'?config.fault.nodeSha256:config.pythonIdentity.runtime.sha256,before=[];
    for(let index=0;index<2;index++){
      const imageHash=await io.hashImage(actor.executable);assert.equal(imageHash,imageSha256,'FAULT_IMAGE_BYTES_CHANGED');
      const monotonicMs=io.now(),observed=await io.observe(actor.pid);exactActor(observed,actor);
      before.push({actor:observed,imageSha256:imageHash,monotonicMs,completedMonotonicMs:io.now()});
    }
    // Persist intent BEFORE the action; it is never sufficient evidence of injection.
    await io.writeExclusive(join(paths.run,'fault-action-'+role+'.json'),JSON.stringify({role,actor,signal:'SIGKILL',before,checkpointSha256})+'\n');
    validateSignalObservations(actor,before,imageSha256,io.now());pauseAlive();remaining();
    const signal=await io.killExact(actor,{before,imageSha256,checkpointSha256}); // Fixed SIGKILL after a fresh kernel observation inside adapter.
    assert.equal(signal.sent,true);exactActor(signal.finalObservation.actor,actor);
    validateSignalObservations(actor,before,imageSha256,signal.actionMonotonicMs);
    const row={role,actor,signal:'SIGKILL',sent:true,imageSha256,before,actionMonotonicMs:signal.actionMonotonicMs,finalObservation:signal.finalObservation};
    const stopDeadline=io.now()+Math.min(BUDGETS.signalObservationMs,remaining());
    do{try{row.after=await io.observe(actor.pid);}catch{row.after={pid:actor.pid,status:'unknown'};}
      assert.ok(io.now()<=stopDeadline,'FAULT_STOP_OBSERVATION_DEADLINE');if(actorStopped(row.after,actor))break;if(row.after.status==='running')exactActor(row.after,actor);await io.wait(25);}while(io.now()<stopDeadline);
    assert.ok(actorStopped(row.after,actor),'FAULT_VICTIM_STOP_NOT_CONFIRMED');injections.push(row);
    await io.writeExclusive(join(paths.run,'fault-stopped-'+role+'.json'),JSON.stringify(row)+'\n');
  }
  assert.deepEqual(injections.map(row=>row.role),spec.victims);
  const injection={schemaVersion:1,kind:'M6_KEYCHAIN_FAULT_INJECTION',context:config.context,caseId:config.fault.caseId,
    executionId:config.fault.executionId,nonce:config.fault.nonce,checkpointSha256,journalSha256:ready.journalSha256,injections};
  const injectionBytes=Buffer.from(JSON.stringify(injection,null,2)+'\n');await io.writeExclusive(join(paths.run,'fault-injection.json'),injectionBytes);
  const ack={schemaVersion:1,kind:'M6_KEYCHAIN_FAULT_RELEASE',caseId:ready.caseId,executionId:ready.executionId,nonce:ready.nonce,
    checkpoint:ready.checkpoint,sequence:1,checkpointSha256,journalSha256:ready.journalSha256,injectionSha256:digest(injectionBytes),action:'INJECTION_CONFIRMED'};
  await io.writeExclusive(join(paths.run,'fault-release.json'),JSON.stringify(ack)+'\n');
  return {checkpointConfirmed:true,faultObserved:true,checkpointSha256,injectionSha256:ack.injectionSha256,injections,unregisteredActorSeen:false};
}
