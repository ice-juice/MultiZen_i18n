import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256, stable, validateIdentities, validateAcl, validateSelection, sealedPolicy, validateFinal,validateAccessTemplate,validateMemoryAccessProbe,validateTransitionAudit } from './keychain-fixture-contract.mjs';
import {validateProcessLifecycleProbe,validateRegisteredDescendantProbe,validateDetachedCleanupProbe,retainProcessLifecycleExecution} from './mac-keychain-compile.mjs';

function detachedCleanup(){
  const worker={status:'running',pid:500,ppid:100,pgid:500,uid:501,start:'5000',executable:'/fixed/python',children:[600]},
    app={...worker,pid:600,ppid:500,pgid:600,start:'6000',children:[700]},renderer={...app,pid:700,ppid:600,start:'7000',children:[]},
    initial=[worker,app,renderer],orphan={...app,ppid:1},core=actor=>Object.fromEntries(Object.entries(actor).filter(([key])=>!['status','children'].includes(key))),
    call=(actor,stderr='')=>{const stdout=JSON.stringify(actor)+'\n';return {operation:'process',pid:actor.pid,exitCode:0,stdout,stderr,
      stdoutBytes:Buffer.byteLength(stdout),stderrBytes:Buffer.byteLength(stderr),stdoutSha256:sha256(stdout),stderrSha256:sha256(stderr)};},
    calls=[...initial,...initial,renderer,orphan].map(actor=>call(actor)),finalActors=initial.map(actor=>({pid:actor.pid,status:'absent'})),
    group={operation:'owned-groups',exitCode:0,stdoutBytes:12,stderrBytes:0,stdoutSha256:'a'.repeat(64),stderrSha256:sha256(''),completeListingParsed:true,matchingActors:[]};
  const heldStderr='KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid=700 bytes=0 errno=3 expected=136 killResult=0 killErrno=0\nKEYCHAIN_FIXTURE:PROCESS_IDENTITY_UNKNOWN:0\n';
  calls.push({operation:'process',pid:700,exitCode:1,stdout:'',stderr:heldStderr,stdoutBytes:0,stderrBytes:Buffer.byteLength(heldStderr),stdoutSha256:sha256(''),stderrSha256:sha256(heldStderr)},call(orphan),call(orphan));
  for(const actor of finalActors)calls.push(call(actor,`KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid=${actor.pid} bytes=0 errno=3 expected=136 killResult=-1 killErrno=3\n`));calls.push(group);
  return {status:'PASS_NATIVE_OWNED_TREE_CLEANUP',keychainAccessed:false,productionCleanupSucceeded:true,stableWalkCount:2,initialJournalSha256:'a'.repeat(64),
    initialActors:initial,ownedGroups:[500,600],workerExit:{pid:500,returnCode:37,observation:{pid:500,status:'absent'},control:'held-Popen-EOF'},applicationAfterWorkerExit:orphan,
    signalLedger:[{actor:core(renderer),signal:'SIGTERM',planned:true,sent:true,parentAbsence:null,finalObservationIndex:6},
      {actor:core(orphan),signal:'SIGTERM',planned:true,sent:true,parentAbsence:{pid:500,status:'absent'},finalObservationIndex:7},
      {actor:core(orphan),signal:'SIGKILL',planned:true,sent:true,parentAbsence:{pid:500,status:'absent'},finalObservationIndex:10}],
    heldDescendantExit:{pid:700,noteExit:true,reapedBeforeObservation:false,observationIndex:8},applicationAfterTerm:{identity:orphan,observationIndex:9},
    finalActors,finalGroups:group,nativeCalls:calls,cleanupProcessDiagnostics:{phase:'actors-stopped',signalAttemptCount:3},
    fallback:{method:'private-EOF-only',productionStatusUnchanged:true,status:'EOF_DELIVERED'}};
}

function registeredDescendant(){
  const parent={status:'running',pid:300,ppid:100,pgid:300,uid:501,start:'3000',executable:'/fixed/python',children:[400]},
    child={...parent,pid:400,ppid:300,start:'4000',children:[]},core=actor=>Object.fromEntries(Object.entries(actor).filter(([key])=>!['status','children'].includes(key))),
    polls=[{slot:'active_fault_child',pid:300,returnCode:null}],native={phase:'bsd',pid:400,bytes:0,errno:3,expected:136,killResult:0,killErrno:0},
    first={pid:400,phase:'observe-tree',attempt:1,exitCode:1,errorLabel:'PROCESS_IDENTITY_UNKNOWN',expected:core(child),native,
      ownedPopenPolls:polls,ownedPopenPollsAfterFailure:polls},
    second={pid:400,attempt:2,exitCode:0,result:{pid:400,status:'absent'},native:{...native,killResult:-1,killErrno:3},startedMonotonic:10.2,completedMonotonic:10.3},
    observedParent=(start,end)=>({pid:300,attempt:1,exitCode:0,expected:core(parent),result:{status:'running',...core(parent)},children:[],startedMonotonic:start,completedMonotonic:end});
  return {status:'PASS_NATIVE_DESCENDANT_RECHECK',keychainAccessed:false,recheckExercised:true,registeredBeforeExit:true,journalSha256BeforeExit:'a'.repeat(64),
    parentIdentity:parent,childIdentity:child,finalParentIdentity:{...parent,children:[]},exitEvent:{pid:400,noteExit:true,reapedBeforeFirstQuery:false},
    parentReapAck:{reapedPid:400,returnCode:37},firstObservation:first,finalObservation:{...second,attempt:3},
    rechecks:[{kind:'registered-descendant',resolved:true,first,authorization:{child:core(child),parentChain:[parent]},
      parentBefore:observedParent(10.01,10.1),second,parentAfter:observedParent(10.4,10.5),startedMonotonic:10,originalDeadline:20,deadline:11,completedMonotonic:10.6}]};
}

function listedChildAbsence(){
  const value=JSON.parse(JSON.stringify(registeredDescendant()),(_key,item)=>item===300||item===400?item+1000:item),row=value.rechecks[0];
  value.registeredBeforeExit=false;value.registeredActorPidsBefore=[value.parentIdentity.pid];value.registeredActorPidsAfter=[value.parentIdentity.pid];
  for(const first of [value.firstObservation,row.first]){delete first.expected;first.parentChain=[structuredClone(value.parentIdentity)];}
  row.kind='listed-child-absence';delete row.authorization.child;row.authorization.listedPid=value.childIdentity.pid;
  return value;
}

function processLifecycle(rechecked=true) {
  const actor={status:'running',pid:200,ppid:100,uid:501,pgid:200,start:'123456',executable:'/fixed/python'},
    expected=Object.fromEntries(Object.entries(actor).filter(([key])=>key!=='status')),
    absent={pid:200,status:'absent'},native={phase:'bsd',pid:200,bytes:0,errno:3,expected:136,killResult:-1,killErrno:3};
  const first={pid:200,attempt:1,expected,exitCode:rechecked?1:0,ownedPopenPolls:[{slot:'active_fault_child',pid:200,returnCode:null}],
    ...(rechecked?{errorLabel:'PROCESS_IDENTITY_UNKNOWN',native:{...native,killResult:0,killErrno:0},
      recheckAuthorizedBy:{slot:'active_fault_child',pid:200,returnCode:37}}:{result:absent,native})};
  const cleanupDescendant=JSON.parse(JSON.stringify(registeredDescendant()),(_key,value)=>value===300||value===400?value+500:value);
  cleanupDescendant.cleanupPhase='pre-signal-SIGKILL';cleanupDescendant.firstObservation.phase='same-actor';
  cleanupDescendant.rechecks[0].first.phase='same-actor';cleanupDescendant.rechecks[0].kind='registered-cleanup-descendant';
  return {schemaVersion:1,kind:'M6_NATIVE_PROCESS_LIFECYCLE_PROBE',status:'PASS_NATIVE_PROCESS_LIFECYCLE',keychainAccessed:false,
    timing:{maximumSeconds:30,startedMonotonic:1,deadline:31,completedMonotonic:15},
    platform:'darwin',machine:'arm64',uid:501,helperSha256:'a'.repeat(64),liveIdentity:actor,
    exitEvent:{pid:200,noteExit:true,reapedBeforeFirstQuery:false},firstObservation:first,recheckExercised:rechecked,
    rechecks:rechecked?[{first:structuredClone(first),second:{attempt:2,exitCode:0,result:absent,native}}]:[],
    ownedPolls:[{slot:'active_fault_child',pid:200,returnCode:37}],finalObservation:{attempt:3,exitCode:0,result:absent,native},
    registeredDescendant:registeredDescendant(),registeredCleanupDescendant:cleanupDescendant,listedChildAbsence:listedChildAbsence(),exitingOwnedParent:exitingOwnedParent(),detachedTreeCleanup:detachedCleanup()};
}
function exitingOwnedParent(){
  const value=JSON.parse(JSON.stringify(registeredDescendant()),(_key,item)=>item===300||item===400?item+1500:item),row=value.rechecks[0],pid=value.parentIdentity.pid;
  value.parentExitEvent={pid,noteExit:true,reapedBeforeFirstQuery:false};value.parentReturnCode=0;value.finalParentIdentity={pid,status:'absent'};
  const first={...structuredClone(row.parentAfter),phase:'parentAfter',attempt:1,exitCode:1,native:{...row.first.native,pid},
    ownedPopenPolls:[{slot:'active_fault_child',pid,returnCode:null}],startedMonotonic:10.4,completedMonotonic:10.41};delete first.result;delete first.children;
  const final={...structuredClone(row.parentAfter),phase:'parentAfter',attempt:2,result:{pid,status:'absent'},native:{...row.second.native,pid},
    ownedPopenPolls:[{slot:'active_fault_child',pid,returnCode:0}],startedMonotonic:10.45,completedMonotonic:10.5};delete final.children;
  row.parentAfter=final;row.observations=[row.parentBefore,row.second,first,final];value.parentFinalObservation=structuredClone(final);return value;
}
const processProbeExpected={helperSha256:'a'.repeat(64),uid:501,arch:'arm64'};
function shiftProbeClock(value,start){
  const shifted=JSON.parse(JSON.stringify(value),(key,item)=>typeof item==='number'&&
    (key.endsWith('Monotonic')||key==='deadline'||key==='originalDeadline')?start+(item-10):item);
  if(shifted.timing)shifted.timing.deadline=shifted.timing.startedMonotonic+30;
  return shifted;
}
function nextFloat(value,direction=1n){
  const view=new DataView(new ArrayBuffer(8));view.setFloat64(0,value);
  view.setBigUint64(0,view.getBigUint64(0)+direction);return view.getFloat64(0);
}
test('native process probe distinguishes observed recheck from a direct successful exit observation',()=>{
  for(const rechecked of [true,false])validateProcessLifecycleProbe(processLifecycle(rechecked),processProbeExpected);
});
test('native process lifecycle receipt requires owned exit/reap, exact original identity and ESRCH evidence',()=>{
  for(const change of [v=>v.keychainAccessed=true,v=>v.helperSha256='b'.repeat(64),v=>v.exitEvent.noteExit=false,
    v=>v.exitEvent.reapedBeforeFirstQuery=true,v=>v.ownedPolls[0].pid=201,v=>v.ownedPolls[0].returnCode=null,
    v=>v.firstObservation.ownedPopenPolls[0].returnCode=37,v=>v.finalObservation.native.killErrno=1,
    v=>v.finalObservation.result.status='running',v=>v.rechecks[0].second.result={status:'running',...v.firstObservation.expected,start:'reused'},
    v=>v.recheckExercised=false,v=>v.rechecks[0].second.exitCode=1,
    v=>delete v.registeredCleanupDescendant,v=>v.registeredCleanupDescendant=structuredClone(v.registeredDescendant),
    v=>v.registeredCleanupDescendant.cleanupPhase='setup',v=>v.registeredCleanupDescendant.rechecks[0].resolved=false,
    v=>v.registeredCleanupDescendant.rechecks[0].second.native.killResult=0,v=>delete v.listedChildAbsence,
    v=>v.listedChildAbsence=structuredClone(v.registeredDescendant),v=>delete v.timing,
    v=>v.timing.maximumSeconds=60,v=>v.timing.deadline=32,v=>v.timing.completedMonotonic=31,
    v=>v.timing.completedMonotonic=0,v=>v.timing.startedMonotonic=NaN,v=>delete v.exitingOwnedParent]){
    const value=processLifecycle();change(value);assert.throws(()=>validateProcessLifecycleProbe(value,processProbeExpected));
  }
});
test('registered descendant SDK receipt requires an exercised retry, live exact parent, real absence and one shared deadline',()=>{
  validateRegisteredDescendantProbe(registeredDescendant(),501);
  for(const change of [v=>v.status='PASS_NATIVE_DESCENDANT_OBSERVATION_ONLY',v=>v.recheckExercised=false,v=>v.registeredBeforeExit=false,
    v=>v.parentReapAck.reapedPid=999,v=>v.finalParentIdentity.start='reused',v=>v.rechecks[0].resolved=false,
    v=>v.firstObservation.native.errno=1,v=>v.firstObservation.native.bytes=8,v=>v.rechecks[0].second.native.killErrno=1,
    v=>v.rechecks[0].parentAfter.result.ppid=999,v=>v.rechecks[0].parentAfter.children=[400],
    v=>v.rechecks[0].authorization.child.start='999',v=>v.rechecks[0].deadline=12,v=>v.rechecks[0].originalDeadline=10.5,
    v=>v.rechecks[0].parentAfter.completedMonotonic=11.1,v=>v.rechecks[0].failure='UNKNOWN',
    v=>v.firstObservation.ownedPopenPolls[0].pid=400]){
    const value=registeredDescendant();change(value);assert.throws(()=>validateRegisteredDescendantProbe(value,501));}
});

test('listed child SDK receipt proves fresh absence without adopting an unregistered identity',()=>{
  validateRegisteredDescendantProbe(listedChildAbsence(),501,{listed:true});
  for(const change of [v=>v.registeredBeforeExit=true,v=>v.registeredActorPidsBefore.push(v.childIdentity.pid),
    v=>v.registeredActorPidsAfter.push(v.childIdentity.pid),v=>v.firstObservation.expected={pid:v.childIdentity.pid},
    v=>v.rechecks[0].authorization.child=v.childIdentity,v=>v.rechecks[0].authorization.listedPid=999,
    v=>v.rechecks[0].second.expected=v.childIdentity,v=>v.rechecks[0].second.result.status='running',
    v=>v.rechecks[0].second.native.killResult=0,v=>v.rechecks[0].parentAfter.children=[v.childIdentity.pid],
    v=>v.rechecks[0].parentBefore.result.start='reused',v=>v.rechecks[0].deadline=12]){
    const value=listedChildAbsence();change(value);assert.throws(()=>validateRegisteredDescendantProbe(value,501,{listed:true}));}
});

test('one-second native deadlines survive floating point cancellation without accepting the next representable extension',()=>{
  // Captured native values cross the binary exponent boundary at 256 seconds.
  assert.equal(255.0442315+1,256.0442315);assert.ok(256.0442315-255.0442315>1);
  for(const start of [255.0442315,511.012345,1023.9]){
    const value=shiftProbeClock(listedChildAbsence(),start),row=value.rechecks[0];
    assert.equal(row.deadline,start+1);validateRegisteredDescendantProbe(value,501,{listed:true});
    for(const change of [r=>r.deadline=nextFloat(start+1),r=>r.originalDeadline=nextFloat(start+1,-1n),
      r=>r.deadline=start,r=>r.completedMonotonic=r.deadline]){
      const changed=structuredClone(value);change(changed.rechecks[0]);
      assert.throws(()=>validateRegisteredDescendantProbe(changed,501,{listed:true}));
    }
    row.originalDeadline=start+0.75;row.deadline=row.originalDeadline;
    validateRegisteredDescendantProbe(value,501,{listed:true});
  }
});

test('exiting owned parent probe requires preserved unknown, exact held poll and fresh native absence',()=>{
  validateRegisteredDescendantProbe(exitingOwnedParent(),501,{parentExit:true});
  for(const change of [v=>v.parentExitEvent.reapedBeforeFirstQuery=true,v=>v.parentReturnCode=null,
    v=>v.rechecks[0].observations[2].native.killResult=-1,v=>v.rechecks[0].observations[2].ownedPopenPolls[0].returnCode=0,
    v=>v.rechecks[0].parentAfter.ownedPopenPolls[0].pid=999,v=>v.rechecks[0].parentAfter.native.killErrno=0,
    v=>v.parentFinalObservation.native.killResult=0,v=>v.finalParentIdentity.status='running',
    v=>v.rechecks[0].observations.pop(),v=>v.rechecks[0].parentAfter.completedMonotonic=11]){
    const value=exitingOwnedParent();change(value);assert.throws(()=>validateRegisteredDescendantProbe(value,501,{parentExit:true}));}
});

test('late owned exit requires bounded polls of the same child and one deadline through native readback',()=>{
  const fixture=()=>{const value=processLifecycle(),first=value.firstObservation;
    first.ownedPopenPollsAfterFailure=structuredClone(first.ownedPopenPolls);
    first.ownedExitWait={pid:200,slot:'active_fault_child',exitObserved:true,startedMonotonic:10,deadline:11,originalDeadline:30,completedMonotonic:10.1,
      attempts:[{pid:200,slot:'active_fault_child',attempt:1,returnCode:null,observedMonotonic:10.05},
        {pid:200,slot:'active_fault_child',attempt:2,returnCode:37,observedMonotonic:10.1}]};
    Object.assign(value.rechecks[0],{first:structuredClone(first),startedMonotonic:10.1,deadline:11,completedMonotonic:10.2});return value;};
  validateProcessLifecycleProbe(fixture(),processProbeExpected);
  for(const change of [v=>v.firstObservation.ownedExitWait.pid=999,v=>v.firstObservation.ownedExitWait.exitObserved=false,
    v=>v.firstObservation.ownedExitWait.attempts[1].returnCode=null,v=>v.firstObservation.ownedExitWait.deadline=12,
    v=>v.firstObservation.ownedExitWait.attempts[1].observedMonotonic=11,v=>v.rechecks[0].deadline=12,
    v=>v.firstObservation.ownedExitWait.attempts.push(...Array(4).fill({}))]){
    const value=fixture();change(value);value.rechecks[0].first=structuredClone(value.firstObservation);
    assert.throws(()=>validateProcessLifecycleProbe(value,processProbeExpected));
  }
  for(const start of [255.0442315,511.012345,1023.9]){
    const value=shiftProbeClock(fixture(),start);validateProcessLifecycleProbe(value,processProbeExpected);
    for(const change of [w=>w.deadline=nextFloat(start+1),w=>w.originalDeadline=nextFloat(start+1,-1n)]){
      const changed=structuredClone(value);change(changed.firstObservation.ownedExitWait);
      changed.rechecks[0].first=structuredClone(changed.firstObservation);
      changed.rechecks[0].deadline=changed.firstObservation.ownedExitWait.deadline;
      assert.throws(()=>validateProcessLifecycleProbe(changed,processProbeExpected));
    }
    const wait=value.firstObservation.ownedExitWait;wait.originalDeadline=start+0.75;wait.deadline=wait.originalDeadline;
    value.rechecks[0].first=structuredClone(value.firstObservation);value.rechecks[0].deadline=wait.deadline;
    validateProcessLifecycleProbe(value,processProbeExpected);
  }
});
test('detached cleanup receipt rejects unproven ownership, reparenting, signals, absence and fallback-only success',()=>{
  validateDetachedCleanupProbe(detachedCleanup(),501);
  for(const change of [v=>v.productionCleanupSucceeded=false,v=>v.status='FAIL_NATIVE_OWNED_TREE_CLEANUP',v=>v.stableWalkCount=1,
    v=>v.initialActors[1].ppid=999,v=>v.ownedGroups=[500],v=>v.signalLedger[1].parentAbsence=null,v=>v.signalLedger[0].sent=false,
    v=>v.signalLedger[0].actor.start='reused',v=>v.signalLedger[1].finalObservationIndex=6,v=>v.finalActors[1].status='unknown',
    v=>v.finalGroups.matchingActors=[{pid:600,pgid:600,uid:501}],v=>v.nativeCalls[0].stdout='{}',v=>v.fallback.status='UNKNOWN',
    v=>v.heldDescendantExit.noteExit=false,v=>v.heldDescendantExit.reapedBeforeObservation=true,v=>v.heldDescendantExit.observationIndex=10,
    v=>v.applicationAfterTerm.observationIndex=10,v=>v.applicationAfterTerm.identity.start='reused',
    v=>v.signalLedger[2].signal='SIGTERM',v=>v.signalLedger[2].actor.pid=700,v=>v.nativeCalls[8].exitCode=0]){
    const value=detachedCleanup();change(value);assert.throws(()=>validateDetachedCleanupProbe(value,501));}
});
test('compile artifact retains structured failed probe and exact output bindings before rejecting it',()=>{
  for(const code of [0,1]){
    const value=processLifecycle();value.status='FAIL_NATIVE_PROCESS_LIFECYCLE';value.detachedTreeCleanup.status='FAIL_NATIVE_OWNED_TREE_CLEANUP';
    value.detachedTreeCleanup.productionCleanupSucceeded=false;value.detachedTreeCleanup.error='NATIVE_HELPER_FAILED_process_1';
    value.detachedTreeCleanup.cleanupProcessDiagnostics={phase:'post-signal-SIGTERM-wait',actor:{pid:700},
      processObservations:[{pid:700,native:{phase:'bsd',errno:3,killResult:0}}]};
    const report={},stdout=JSON.stringify(value),stderr='';
    assert.throws(()=>retainProcessLifecycleExecution(report,{code,stdout,stderr},processProbeExpected));
    assert.equal(report.processLifecycleProbe.status,'FAIL_NATIVE_PROCESS_LIFECYCLE');
    assert.deepEqual(report.processLifecycleProbe.detachedTreeCleanup,value.detachedTreeCleanup);
    assert.deepEqual(report.processLifecycleExecution,{code,stdoutBytes:Buffer.byteLength(stdout),stderrBytes:0,stdoutSha256:sha256(stdout),stderrSha256:sha256(stderr)});
  }
});
const identities = ['A','B','D'].map((role,i) => { const cdhash = String(i+1).repeat(40), requirementHex = 'abcd' + String(i+1).repeat(8);
  return { role, bundle: '/owned/'+role+'.app', signatureValid: true, adHoc: true, identifier: 'com.multizen.desktop', cdhash,
    requirementHex, requirementSha256: sha256(Buffer.from(requirementHex,'hex')), requirementText: `cdhash H"${cdhash}"` }; });
const prompt = { kind: 'PROMPT', slots: [{word:3},{data:'0000000000000000'},{data:'4100'}] };
const threshold = rows => ({kind:'THRESHOLD',slots:[{word:1},{word:1},{word:rows.length+1}, ...rows.map(x=>({list:{kind:'CODE_SIGNATURE',requirementValid:true,signatureTypeSupported:true,
  slots:[{word:2},{word:1},{data:'11'.repeat(20)},{data:'2f4100'},{data:x.requirementHex}]}})), {list:prompt}]});
const acl = () => ({owner:{delegate:false,subject:threshold([])},entries:[{delegate:false,authorizations:['DECRYPT'],subject:threshold(identities)},
  {delegate:false,authorizations:['PARTITION_ID'],subject:{kind:'PARTITION',slots:[],payload:{Partitions:identities.map(x=>'cdhash:'+x.cdhash)}}}]});
test('partition transition verifies exact item and ACL before default/search selection and never treats it as a sealed audit',()=>{
  const config={keychainPath:'/owned/private.keychain-db',label:'m6-keychain-fixture',uid:501};
  const base={passwordDataRead:false,itemCount:1,legacyItemCount:0,service:'MultiZen Safe Storage',account:'MultiZen Key',label:config.label,
    keychain:{path:config.keychainPath,apiPath:config.keychainPath,uid:501,mode:0o600},persistentReferenceSha256:'a'.repeat(64),acl:acl()};
  validateTransitionAudit(base,identities,config);
  for(const mutate of [v=>v.passwordDataRead=true,v=>v.itemCount=2,v=>v.legacyItemCount=1,v=>v.label='foreign',
    v=>v.keychain.path='/foreign',v=>v.keychain.uid=502,v=>v.keychain.mode=0o644,v=>delete v.persistentReferenceSha256,
    v=>v.acl.entries[1].subject.payload.Partitions.push('apple-tool:'),v=>v.acl.entries[0].authorizations=['ANY']]) {
    const value=structuredClone(base);mutate(value);assert.throws(()=>validateTransitionAudit(value,identities,config));
  }
  const changed={...base,persistentReferenceSha256:'b'.repeat(64)};
  assert.notEqual(stable(sealedPolicy(base)),stable(sealedPolicy(changed)),'sealed persistent identity may not drift');
});
function template(probe=false) {
  const narrowed=acl(),partitionIds=(probe?[identities[0]]:identities).map(x=>'cdhash:'+x.cdhash);
  if(probe){narrowed.entries[0].subject=threshold([identities[0],identities[0],identities[0]]);narrowed.entries[1].subject.payload.Partitions=partitionIds;}
  return {status:probe?'PASS_MEMORY_ACCESS_TEMPLATE_ONLY':'PASS_EXACT_NATIVE_ACCESS_TEMPLATE',productIdentitiesTested:!probe,keychainCreated:false,
    ownerUnchanged:true,unlimitedEncryptRemoved:true,decryptOnly:true,exactPartitionList:true,partitionIds,...(probe?{selfCdhash:identities[0].cdhash}:{}),initialComponents:[
      {index:0,role:'owner',appsNull:false,appCount:0,rightsMask:1,promptFlags:0},
      {index:1,role:'remove-encrypt',appsNull:true,appCount:0,rightsMask:2,promptFlags:0},
      {index:2,role:'limited',appsNull:false,appCount:3,rightsMask:252,promptFlags:0}],acl:narrowed};
}
test('the prompt-only owner and DECRYPT rights are preserved with exactly the three product partitions',()=>{
  validateAccessTemplate(template(),identities);
  for(const mutate of [v=>v.initialComponents[0].appsNull=true,v=>v.initialComponents[0].appCount=3,v=>v.initialComponents[2].appCount=0,
    v=>v.initialComponents[2].appsNull=true,v=>v.initialComponents[2].rightsMask|=256,v=>v.initialComponents[1].role='owner',
    v=>v.initialComponents[0].promptFlags=1,v=>v.ownerUnchanged=false,v=>v.acl.entries.push(v.acl.entries[0]),
    v=>v.acl.entries[0].authorizations=['ANY'],v=>v.acl.entries[0].subject.slots[3].list.slots[4].data=identities[1].requirementHex,
    v=>v.acl.owner.subject=threshold([identities[0]]),v=>v.acl.entries.pop(),v=>v.exactPartitionList=false,
    v=>v.acl.entries[1].subject.payload.Partitions.push('apple-tool:'),v=>v.partitionIds=['cdhash:'+'0'.repeat(40)]]) {
    const value=template();mutate(value);assert.throws(()=>validateAccessTemplate(value,identities));
  }
  const unseeded=template();unseeded.acl.entries=unseeded.acl.entries.slice(0,1);
  assert.throws(()=>validateAccessTemplate(unseeded,identities),'The updater command cannot create a missing partition entry');
});
test('early memory-only API probing uses explicit self references and never grants product identity or K2 acceptance',()=>{
  const value=template(true);assert.deepEqual(validateMemoryAccessProbe(value),{status:'PASS_MEMORY_ACCESS_TEMPLATE_ONLY',productIdentitiesTested:false,keychainCreated:false});
  assert.throws(()=>validateAccessTemplate(value,identities));
  for(const mutate of [v=>v.productIdentitiesTested=true,v=>v.keychainCreated=true,v=>v.status='PASS_NATIVE_FIXTURE_GATE',
    v=>v.acl.entries[0].subject.slots[4].list.slots[4].data=identities[1].requirementHex,v=>v.acl.owner.subject.kind='ANY',
    v=>v.acl.entries.pop(),v=>v.partitionIds.push('apple-tool:'),v=>v.selfCdhash='0'.repeat(40)]) {
    const bad=template(true);mutate(bad);assert.throws(()=>validateMemoryAccessProbe(bad));
  }
});
test('normalized fixture digests use fixed ASCII key order independent of ICU locale',()=>{
  const value={'a_path':4,'a-path':3,'Z/path':2,'A/path':1,'nested':{'z':2,'A':1}};
  assert.equal(stable(value),'{"A/path":1,"Z/path":2,"a-path":3,"a_path":4,"nested":{"A":1,"z":2}}');
});
test('accept exact native DR and partition identities and reject broad requirements',()=>{
  validateIdentities(identities); validateAcl(acl(),identities);
  const bad=structuredClone(identities);bad[0].requirementText='identifier "com.multizen.desktop"'; assert.throws(()=>validateIdentities(bad));
});
test('reject extra trusted identity, legacy-only signed subject, ANY rights and broad partitions',()=>{
  for(const mutate of [x=>x.entries[0].subject.slots.splice(3,0,x.entries[0].subject.slots[3]),
    x=>x.entries[0].subject.slots[3].list.slots.pop(),x=>x.entries[0].authorizations.push('ANY'),
    x=>x.entries[0].authorizations=[],x=>x.entries[1].subject.payload.Partitions.push('apple-tool:'),
    x=>x.owner.subject={kind:'ANY',slots:[]}]) {const x=acl();mutate(x);assert.throws(()=>validateAcl(x,identities));}
});
test('effective lookup accounts for common and rejects preceding dynamic or changed default',()=>{
  const privateItem={path:'/owned/test.keychain-db',dev:'1',ino:'2'}, common={path:'/Library/System.keychain',dev:'1',ino:'3'};
  const original={common:[common],system:[common]}, current={dynamic:[],common:[common],system:[common],user:[privateItem],effective:[privateItem,common],userDefault:privateItem,effectiveDefault:privateItem};
  validateSelection(current,original,privateItem.path);
  assert.throws(()=>validateSelection({...current,dynamic:[common]},original,privateItem.path));
  assert.throws(()=>validateSelection({...current,effective:[privateItem]},original,privateItem.path));
  assert.throws(()=>validateSelection({...current,userDefault:common},original,privateItem.path));
});
test('policy comparison excludes OS integrity bookkeeping but includes permissions',()=>{
  const a={acl:acl(),itemCount:1,legacyItemCount:0};const b=structuredClone(a);
  b.acl.entries.push({delegate:false,authorizations:['INTEGRITY'],subject:{kind:'INTEGRITY',slots:[{data:'ffff'}]}});
  assert.deepEqual(sealedPolicy(a),sealedPolicy(b));b.acl.entries[0].authorizations=['ANY'];assert.notDeepEqual(sealedPolicy(a),sealedPolicy(b));
});
test('missing restoration, unknown cleanup, retries, absent denial and a bypass cannot pass',()=>{
  const privateItem={path:'/owned/private.keychain-db'},login={path:'/login.keychain-db'},original={dynamic:[],common:[],system:[],user:[login],effective:[login],userDefault:login,effectiveDefault:login};
  const sealedAudit={passwordDataRead:false,itemCount:1,legacyItemCount:0,service:'MultiZen Safe Storage',account:'MultiZen Key',label:'m6-test',
    keychain:privateItem,firstMatchKeychain:privateItem,snapshot:{...original,user:[privateItem],effective:[privateItem],userDefault:privateItem,effectiveDefault:privateItem},acl:acl(),
    nativeSettings:{noTimeout:true,lockOnSleep:false,exitCode:0,rawTextSha256:'a'.repeat(64)}};
  const cleanup={restoreVerified:true,privateKeychainDeletionVerified:true,allOwnedActorsStopped:true,guardianObservedCompletion:true,restoredConfiguration:original};
  const good={scenario:'m6-macos-preprovisioned-private-keychain-v1',preprovisionedBeforeBusiness:true,identities,
    applicationFirstSystemItemCreateCovered:false,existingLoginItemUpgradeCovered:false,developerIdNoPromptCovered:false,mode:'gate',
    nativeGate:{status:'PASS_NATIVE_FIXTURE_GATE',probes:['A','B','D','A'].map(role=>({role,status:'PASS_REAL_SAFESTORAGE',cleanup:{confirmed:true},requestCount:1,mockKeychain:false,passwordStorePresent:false})),
      denied:{returnedBytes:0,status:'PASS_UNAUTHORIZED_READ_DENIED'}},policyUnchangedWhileSealed:true,cleanupErrors:[],
    cleanup,originalKeychainConfiguration:original,sealedAudit,guardianEvidence:{status:'PASS_INDEPENDENT_RESTORE_OBSERVATION',cleanup}};
  validateFinal(good);
  for(const mutate of [x=>delete x.cleanup.restoreVerified,x=>x.cleanup.allOwnedActorsStopped=null,x=>x.cleanup.guardianObservedCompletion=false,
    x=>x.nativeGate.probes[0].requestCount=2,x=>x.nativeGate.denied.returnedBytes=24,x=>x.nativeGate.probes[0].mockKeychain=true,
    x=>x.applicationFirstSystemItemCreateCovered=true,x=>x.cleanupErrors.push('unknown'),x=>x.policyUnchangedWhileSealed=false,
    x=>x.sealedAudit.nativeSettings.lockOnSleep=true,x=>x.cleanup.restoredConfiguration={},x=>delete x.guardianEvidence]) {
    const bad=structuredClone(good);mutate(bad);assert.throws(()=>validateFinal(bad));
  }
  const business={...good,mode:'business',business:[{name:'roundtrip',exitCode:0,fixtureHooksVerified:true},{name:'disabled',exitCode:0,fixtureHooksVerified:true}]};
  validateFinal(business);business.business[0].fixtureHooksVerified=false;assert.throws(()=>validateFinal(business));
});
