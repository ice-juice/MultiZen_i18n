/** Early SDK/ABI/metadata probe; never creates, unlocks, edits or selects a Keychain. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve, relative } from 'node:path';
import { machine } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {validateMemoryAccessProbe} from './keychain-fixture-contract.mjs';
const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../../..');
export const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
export const safeEnvironment=()=>Object.fromEntries(Object.entries(process.env).filter(([k])=>!/(TOKEN|SECRET|PASSWORD)/i.test(k)&&!k.startsWith('GIT_')&&!['NODE_OPTIONS','ELECTRON_RUN_AS_NODE','ELECTRON_RENDERER_URL','MULTIZEN_XRAY_PREPARED_DIRECTORY'].includes(k)));
export function bounded(command,args,{cwd=root,timeout=30000,max=1024*1024,env=safeEnvironment(),signal}={}) {
  if(signal?.aborted)return Promise.reject(Error('COMMAND_DEADLINE_ABORTED'));
  return new Promise((res,rej)=>{
    const child=spawn(command,args,{cwd,env,stdio:['ignore','pipe','pipe']});let out=[],err=[],size=0,failure,timer;
    const stop=code=>{failure??=Error(code);child.kill('SIGKILL');};
    const abort=()=>stop('COMMAND_DEADLINE_ABORTED');signal?.addEventListener('abort',abort,{once:true});
    child.on('error',error=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);rej(error);});
    for(const [stream,into] of [[child.stdout,out],[child.stderr,err]])stream.on('data',bytes=>{size+=bytes.length;if(size>max)stop('COMMAND_OUTPUT_LIMIT');else into.push(bytes);});
    timer=setTimeout(()=>stop('COMMAND_TIMEOUT'),timeout);
    child.on('close',(code,exitSignal)=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);const result={code,signal:exitSignal,stdout:Buffer.concat(out).toString(),stderr:Buffer.concat(err).toString()};if(failure)rej(Object.assign(failure,{result}));else res(result);});
  });
}
export function nativeContext() {
  assert.equal(process.platform,'darwin');assert.equal(process.versions.node,'22.23.5');assert.equal(process.getuid(),process.geteuid());assert.ok(process.getuid()>0);
  assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');assert.equal(process.env.GITHUB_JOB,'product');
  assert.equal(process.env.GITHUB_REPOSITORY,'ice-juice/MultiZen_i18n');assert.equal(process.env.RUNNER_OS,'macOS');
  assert.equal(machine(),process.arch==='arm64'?'arm64':'x86_64');assert.equal(process.env.RUNNER_ARCH,process.arch==='arm64'?'ARM64':'X64');
  assert.equal(process.env.PRODUCT_PLATFORM,'darwin-'+process.arch);assert.equal(process.env.PRODUCT_PHASE,'m4');
  assert.match(process.env.GITHUB_SHA??'',/^[a-f0-9]{64}$/);for(const n of ['GITHUB_RUN_ID','GITHUB_RUN_ATTEMPT'])assert.match(process.env[n]??'',/^[1-9][0-9]*$/);
  return {sourceCommit:process.env.GITHUB_SHA,platformKey:'darwin-'+process.arch,runId:process.env.GITHUB_RUN_ID,runAttempt:process.env.GITHUB_RUN_ATTEMPT};
}
export async function bindSources(names,context,{execute=bounded}={}) {
  assert.equal(await realpath(process.env.GITHUB_WORKSPACE),root);
  const git=async args=>{const r=await execute('git',args);assert.equal(r.code,0);return r.stdout.trim();};
  assert.equal(await git(['rev-parse','HEAD']),context.sourceCommit);
  const sourceSha256={};
  for(const name of [...new Set(names)].sort()) {
    assert.ok(!name.includes('..')&&!name.includes('\\')&&!name.startsWith('/'));
    const path=join(root,name);assert.equal(await realpath(path),path);
    const committed=await git(['rev-parse',context.sourceCommit+':'+name]);
    assert.equal(await git(['hash-object','--no-filters',path]),committed,'UNCOMMITTED_FIXTURE_SOURCE:'+name);
    sourceSha256[name]=digest(await readFile(path));
  }return sourceSha256;
}
export async function compileHelper(run) {
  assert.equal(process.platform,'darwin');assert.equal(await realpath(run),run);
  const source=join(here,'mac-keychain-fixture.c'),binary=join(run,'mac-keychain-fixture');
  const args=['-std=c11','-O2','-Wall','-Wextra','-Werror','-Wno-deprecated-declarations',source,'-framework','Security','-framework','CoreFoundation','-o',binary];
  const built=await bounded('/usr/bin/clang',args,{cwd:run,timeout:60000,max:65536});
  assert.equal(built.code,0,'NATIVE_KEYCHAIN_HELPER_COMPILE_FAILED:'+built.stderr.slice(-12000));
  const signed=await bounded('/usr/bin/codesign',['--force','--sign','-','--identifier','com.multizen.desktop',binary],{cwd:run});assert.equal(signed.code,0,'HELPER_ADHOC_SIGNATURE_FAILED');
  const check=await bounded('/usr/bin/codesign',['--verify','--strict',binary],{cwd:run});assert.equal(check.code,0,'HELPER_SIGNATURE_VERIFY_FAILED');
  return {binary,binarySha256:digest(await readFile(binary)),sourceSha256:digest(await readFile(source)),flags:args.slice(0,6),signature:'ad-hoc'};
}
const escapeXml=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
export function validateProcessLifecycleProbe(value,{helperSha256,uid,arch}) {
  assert.equal(value.schemaVersion,1);assert.equal(value.kind,'M6_NATIVE_PROCESS_LIFECYCLE_PROBE');assert.equal(value.status,'PASS_NATIVE_PROCESS_LIFECYCLE');
  assert.equal(value.keychainAccessed,false);assert.equal(value.platform,'darwin');assert.equal(value.machine,arch==='arm64'?'arm64':'x86_64');
  assert.equal(value.uid,uid);assert.equal(value.helperSha256,helperSha256);assert.match(helperSha256,/^[a-f0-9]{64}$/);
  const timing=value.timing;assert.equal(timing?.maximumSeconds,30);
  for(const key of ['startedMonotonic','deadline','completedMonotonic'])assert.ok(Number.isFinite(timing[key]));
  assert.ok(timing.startedMonotonic>=0&&timing.deadline===timing.startedMonotonic+30);
  assert.ok(timing.completedMonotonic>=timing.startedMonotonic&&timing.completedMonotonic<timing.deadline);
  const actor=value.liveIdentity;assert.equal(actor.status,'running');assert.equal(actor.uid,uid);
  for(const key of ['pid','ppid','pgid'])assert.ok(Number.isSafeInteger(actor[key])&&actor[key]>1);
  assert.equal(actor.pgid,actor.pid);assert.match(actor.start,/^[1-9][0-9]*$/);assert.ok(actor.executable.startsWith('/'));
  assert.deepEqual(value.exitEvent,{pid:actor.pid,noteExit:true,reapedBeforeFirstQuery:false});
  assert.deepEqual(value.ownedPolls,[{slot:'active_fault_child',pid:actor.pid,returnCode:37}]);
  const first=value.firstObservation,last=value.finalObservation;
  assert.equal(first.pid,actor.pid);assert.equal(first.attempt,1);
  assert.deepEqual(first.ownedPopenPolls,[{slot:'active_fault_child',pid:actor.pid,returnCode:null}]);
  const expected=Object.fromEntries(['pid','start','uid','ppid','pgid','executable'].map(key=>[key,actor[key]]));assert.deepEqual(first.expected,expected);
  assert.equal(last.exitCode,0);assert.equal(last.attempt,3);assert.deepEqual(last.result,{pid:actor.pid,status:'absent'});
  assert.equal(last.native.pid,actor.pid);assert.equal(last.native.phase,'bsd');assert.equal(last.native.killResult,-1);assert.equal(last.native.killErrno,3);
  assert.equal(value.recheckExercised,first.exitCode!==0);assert.equal(value.rechecks.length,value.recheckExercised?1:0);
  if(value.recheckExercised){
    const pair=value.rechecks[0];assert.deepEqual(pair.first,first);assert.equal(first.exitCode,1);
    assert.ok(['PROCESS_IDENTITY_UNKNOWN','PROCESS_PATH'].includes(first.errorLabel));assert.ok(['bsd','path'].includes(first.native.phase));
    assert.equal(first.native.pid,actor.pid);assert.ok(first.native.bytes<=0);assert.ok([0,3,4].includes(first.native.errno));
    assert.deepEqual(first.recheckAuthorizedBy,{slot:'active_fault_child',pid:actor.pid,returnCode:37});
    if(first.ownedExitWait){
      const wait=first.ownedExitWait;assert.equal(wait.pid,actor.pid);assert.equal(wait.slot,'active_fault_child');
      assert.equal(wait.exitObserved,true);assert.equal(wait.failure,undefined);
      assert.deepEqual(first.native,{phase:'bsd',pid:actor.pid,bytes:0,errno:3,expected:136,killResult:0,killErrno:0});
      assert.deepEqual(first.ownedPopenPollsAfterFailure,[{slot:'active_fault_child',pid:actor.pid,returnCode:null}]);
      assert.ok(wait.attempts.length>0&&wait.attempts.length<=5);
      // Match Python's min(originalDeadline, start + 1.0). Subtraction across
      // a binary exponent boundary can round a valid one-second span above 1.
      assert.ok(wait.deadline<=Math.min(wait.originalDeadline,wait.startedMonotonic+1)&&wait.deadline>wait.startedMonotonic);
      let previous=wait.startedMonotonic;
      for(const [index,poll]of wait.attempts.entries()){
        assert.equal(poll.attempt,index+1);assert.equal(poll.pid,actor.pid);assert.equal(poll.slot,'active_fault_child');
        assert.equal(poll.returnCode,index===wait.attempts.length-1?37:null);
        assert.ok(poll.observedMonotonic>=previous&&poll.observedMonotonic<wait.deadline);previous=poll.observedMonotonic;
      }
      assert.ok(wait.completedMonotonic>=previous&&wait.completedMonotonic<wait.deadline);
      assert.equal(pair.deadline,wait.deadline);assert.ok(pair.startedMonotonic>=wait.completedMonotonic&&pair.completedMonotonic>=pair.startedMonotonic&&pair.completedMonotonic<pair.deadline);
    }
    assert.equal(pair.second.exitCode,0);assert.equal(pair.second.attempt,2);
    if(pair.second.result.status==='absent'){
      assert.deepEqual(pair.second.result,{pid:actor.pid,status:'absent'});assert.equal(pair.second.native.pid,actor.pid);
      assert.equal(pair.second.native.killResult,-1);assert.equal(pair.second.native.killErrno,3);
    }else assert.deepEqual(pair.second.result,{status:'running',...expected});
  }else{
    assert.equal(first.exitCode,0);
    if(first.result.status==='absent')assert.deepEqual(first.result,{pid:actor.pid,status:'absent'});
    else assert.deepEqual(first.result,{status:'running',...expected});
  }
  validateRegisteredDescendantProbe(value.registeredDescendant,uid);
  validateRegisteredDescendantProbe(value.registeredCleanupDescendant,uid,{cleanup:true});
  assert.notEqual(value.registeredCleanupDescendant.childIdentity.pid,value.registeredDescendant.childIdentity.pid);
  assert.notEqual(value.registeredCleanupDescendant.parentIdentity.pid,value.registeredDescendant.parentIdentity.pid);
  validateRegisteredDescendantProbe(value.listedChildAbsence,uid,{listed:true});
  validateRegisteredDescendantProbe(value.exitingOwnedParent,uid,{parentExit:true});
  for(const other of [value.registeredDescendant,value.registeredCleanupDescendant,value.listedChildAbsence]){
    assert.notEqual(value.exitingOwnedParent.childIdentity.pid,other.childIdentity.pid);
    assert.notEqual(value.exitingOwnedParent.parentIdentity.pid,other.parentIdentity.pid);}
  for(const other of [value.registeredDescendant,value.registeredCleanupDescendant]){
    assert.notEqual(value.listedChildAbsence.childIdentity.pid,other.childIdentity.pid);
    assert.notEqual(value.listedChildAbsence.parentIdentity.pid,other.parentIdentity.pid);}
  validateDetachedCleanupProbe(value.detachedTreeCleanup,uid);
  return value;
}
export function validateRegisteredDescendantProbe(value,uid,{cleanup=false,listed=false,parentExit=false}={}){
  assert.ok(Number(cleanup)+Number(listed)+Number(parentExit)<=1);
  assert.equal(value?.status,'PASS_NATIVE_DESCENDANT_RECHECK','REGISTERED_DESCENDANT_RECHECK_NOT_EXERCISED');
  assert.equal(value.keychainAccessed,false);assert.equal(value.recheckExercised,true);assert.equal(value.registeredBeforeExit,!listed);
  assert.match(value.journalSha256BeforeExit,/^[a-f0-9]{64}$/);assert.equal(value.error,undefined);
  const fields=['pid','start','uid','ppid','pgid','executable'],core=actor=>Object.fromEntries(fields.map(key=>[key,actor[key]]));
  const parent=value.parentIdentity,child=value.childIdentity;
  for(const actor of [parent,child,...(parentExit?[]:[value.finalParentIdentity])]){assert.equal(actor.status,'running');assert.equal(actor.uid,uid);
    for(const name of ['pid','ppid','pgid'])assert.ok(Number.isSafeInteger(actor[name])&&actor[name]>1);
    assert.match(actor.start,/^[1-9][0-9]*$/);assert.ok(actor.executable.startsWith('/'));}
  assert.notEqual(parent.pid,child.pid);assert.equal(parent.pgid,parent.pid);assert.equal(child.ppid,parent.pid);
  assert.deepEqual(parent.children,[child.pid]);
  if(parentExit)assert.deepEqual(value.finalParentIdentity,{pid:parent.pid,status:'absent'});
  else{assert.deepEqual(core(value.finalParentIdentity),core(parent));assert.deepEqual(value.finalParentIdentity.children,[]);}
  assert.deepEqual(value.exitEvent,{pid:child.pid,noteExit:true,reapedBeforeFirstQuery:false});
  assert.deepEqual(value.parentReapAck,{reapedPid:child.pid,returnCode:37});
  assert.equal(value.rechecks.length,1);const row=value.rechecks[0],first=value.firstObservation;
  assert.deepEqual(row.first,first);assert.equal(row.kind,listed?'listed-child-absence':cleanup?'registered-cleanup-descendant':'registered-descendant');assert.equal(row.resolved,true);assert.equal(row.failure,undefined);
  assert.equal(first.phase,cleanup?'same-actor':'observe-tree');assert.equal(first.pid,child.pid);assert.equal(first.exitCode,1);assert.equal(first.attempt,1);
  if(cleanup)assert.equal(value.cleanupPhase,'pre-signal-SIGKILL');
  assert.equal(first.errorLabel,'PROCESS_IDENTITY_UNKNOWN');assert.deepEqual(first.expected,listed?undefined:core(child));
  assert.deepEqual(first.ownedPopenPolls,[{slot:'active_fault_child',pid:parent.pid,returnCode:null}]);
  assert.deepEqual(first.ownedPopenPollsAfterFailure,first.ownedPopenPolls);
  const native={phase:'bsd',pid:child.pid,bytes:0,errno:3,expected:136,killResult:0,killErrno:0};assert.deepEqual(first.native,native);
  assert.deepEqual(row.authorization.child,listed?undefined:core(child));assert.deepEqual(row.authorization.parentChain,[parent]);
  if(listed){assert.equal(row.authorization.listedPid,child.pid);assert.deepEqual(first.parentChain,[parent]);
    assert.deepEqual(value.registeredActorPidsBefore,[parent.pid]);assert.deepEqual(value.registeredActorPidsAfter,[parent.pid]);
    assert.equal(row.second.expected,undefined);}
  for(const observation of [row.parentBefore,...(parentExit?[]:[row.parentAfter])]){assert.equal(observation.exitCode,0);assert.deepEqual(observation.result,{status:'running',...core(parent)});
    assert.deepEqual(observation.children,[]);assert.deepEqual(observation.expected,core(parent));}
  if(parentExit){
    assert.deepEqual(value.parentExitEvent,{pid:parent.pid,noteExit:true,reapedBeforeFirstQuery:false});assert.equal(value.parentReturnCode,0);
    const after=row.observations.filter(observation=>observation.phase==='parentAfter');assert.equal(after.length,2);
    assert.equal(after[0].exitCode,1);assert.equal(after[0].attempt,1);assert.deepEqual(after[0].expected,core(parent));
    assert.deepEqual(after[0].native,{...native,pid:parent.pid});
    assert.deepEqual(after[0].ownedPopenPolls,[{slot:'active_fault_child',pid:parent.pid,returnCode:null}]);
    assert.deepEqual(after[1],row.parentAfter);assert.equal(row.parentAfter.attempt,2);
    assert.deepEqual(row.parentAfter.ownedPopenPolls,[{slot:'active_fault_child',pid:parent.pid,returnCode:0}]);
    for(const observation of [row.parentAfter,value.parentFinalObservation]){assert.equal(observation.exitCode,0);
      assert.deepEqual(observation.expected,core(parent));assert.deepEqual(observation.result,{pid:parent.pid,status:'absent'});
      assert.deepEqual(observation.native,{...native,pid:parent.pid,killResult:-1,killErrno:3});}
  }
  for(const observation of [row.second,value.finalObservation]){assert.equal(observation.exitCode,0);assert.deepEqual(observation.result,{pid:child.pid,status:'absent'});
    assert.deepEqual(observation.native,{...native,killResult:-1,killErrno:3});}
  assert.equal(row.second.attempt,2);assert.equal(value.finalObservation.attempt,3);
  for(const name of ['startedMonotonic','originalDeadline','deadline','completedMonotonic'])assert.ok(Number.isFinite(row[name]));
  assert.ok(row.deadline<=Math.min(row.originalDeadline,row.startedMonotonic+5)&&row.deadline>row.startedMonotonic);
  let previous=row.startedMonotonic;for(const observation of parentExit?row.observations:[row.parentBefore,row.second,row.parentAfter]){
    assert.ok(Number.isFinite(observation.startedMonotonic)&&observation.startedMonotonic>=previous);
    assert.ok(Number.isFinite(observation.completedMonotonic)&&observation.completedMonotonic>=observation.startedMonotonic);
    previous=observation.completedMonotonic;}
  assert.ok(row.completedMonotonic>=previous&&row.completedMonotonic<row.deadline);return value;
}
export function validateDetachedCleanupProbe(value,uid){
  assert.equal(value?.status,'PASS_NATIVE_OWNED_TREE_CLEANUP','NATIVE_OWNED_TREE_CLEANUP_FAILED');
  assert.equal(value.error,undefined);assert.equal(value.keychainAccessed,false);assert.equal(value.productionCleanupSucceeded,true);
  assert.equal(value.stableWalkCount,2);assert.match(value.initialJournalSha256,/^[a-f0-9]{64}$/);
  assert.equal(value.initialActors.length,3);const actors=new Map(value.initialActors.map(actor=>[actor.pid,actor]));assert.equal(actors.size,3);
  const fields=['pid','start','uid','pgid','executable'];
  for(const actor of actors.values()){assert.equal(actor.status,'running');assert.equal(actor.uid,uid);
    for(const name of ['pid','ppid','pgid'])assert.ok(Number.isSafeInteger(actor[name])&&actor[name]>1);
    assert.match(actor.start,/^[1-9][0-9]*$/);assert.ok(actor.executable.startsWith('/'));}
  const worker=actors.get(value.workerExit.pid);assert.ok(worker);assert.equal(worker.pid,worker.pgid);
  assert.deepEqual(value.workerExit,{pid:worker.pid,returnCode:37,observation:{pid:worker.pid,status:'absent'},control:'held-Popen-EOF'});
  assert.equal(worker.children.length,1);const app=actors.get(worker.children[0]);assert.ok(app);assert.equal(app.ppid,worker.pid);assert.equal(app.pgid,app.pid);
  assert.equal(app.children.length,1);const renderer=actors.get(app.children[0]);assert.ok(renderer);assert.equal(renderer.ppid,app.pid);assert.equal(renderer.pgid,app.pgid);assert.deepEqual(renderer.children,[]);
  assert.deepEqual(value.ownedGroups,[worker.pid,app.pid].sort((a,b)=>a-b));
  for(const key of fields)assert.equal(value.applicationAfterWorkerExit[key],app[key]);assert.equal(value.applicationAfterWorkerExit.ppid,1);assert.equal(value.applicationAfterWorkerExit.status,'running');
  assert.deepEqual(value.signalLedger.map(row=>[row.actor.pid,row.signal]),[
    [renderer.pid,'SIGTERM'],[app.pid,'SIGTERM'],[app.pid,'SIGKILL']]);
  for(const signal of value.signalLedger){const original=actors.get(signal.actor.pid);assert.ok(original);assert.notEqual(original.pid,worker.pid);
    assert.ok(['SIGTERM','SIGKILL'].includes(signal.signal));assert.equal(signal.planned,true);assert.equal(signal.sent,true);assert.equal(signal.errorErrno,undefined);
    for(const key of fields)assert.equal(signal.actor[key],original[key]);
    assert.ok(Number.isSafeInteger(signal.finalObservationIndex)&&signal.finalObservationIndex>=6);
    const observed=value.nativeCalls[signal.finalObservationIndex];assert.equal(observed.operation,'process');assert.equal(observed.exitCode,0);
    const actual=JSON.parse(observed.stdout);assert.equal(actual.status,'running');for(const key of [...fields,'ppid'])assert.equal(actual[key],signal.actor[key]);
    if(signal.actor.ppid!==original.ppid){assert.equal(signal.actor.ppid,1);assert.deepEqual(signal.parentAbsence,{pid:original.ppid,status:'absent'});}else assert.equal(signal.parentAbsence,null);}
  assert.deepEqual(value.finalActors.map(row=>row.pid).sort((a,b)=>a-b),[...actors.keys()].sort((a,b)=>a-b));
  for(const actor of value.finalActors)assert.deepEqual(actor,{pid:actor.pid,status:'absent'});
  assert.equal(value.finalGroups.operation,'owned-groups');assert.equal(value.finalGroups.exitCode,0);assert.equal(value.finalGroups.completeListingParsed,true);assert.deepEqual(value.finalGroups.matchingActors,[]);
  assert.equal(value.cleanupProcessDiagnostics.phase,'actors-stopped');assert.equal(value.cleanupProcessDiagnostics.signalAttemptCount,value.signalLedger.length);
  assert.equal(value.fallback.productionStatusUnchanged,true);assert.equal(value.fallback.method,'private-EOF-only');assert.equal(value.fallback.status,'EOF_DELIVERED');
  assert.ok(value.nativeCalls.length>0&&value.nativeCalls.length<=128);assert.deepEqual(value.nativeCalls.at(-1),value.finalGroups);
  const held=value.heldDescendantExit,afterTerm=value.applicationAfterTerm;
  assert.equal(held.pid,renderer.pid);assert.equal(held.noteExit,true);assert.equal(held.reapedBeforeObservation,false);
  assert.ok(Number.isSafeInteger(held.observationIndex)&&held.observationIndex>value.signalLedger[1].finalObservationIndex);
  assert.ok(Number.isSafeInteger(afterTerm.observationIndex)&&afterTerm.observationIndex>held.observationIndex&&
    afterTerm.observationIndex<value.signalLedger[2].finalObservationIndex);
  const heldCall=value.nativeCalls[held.observationIndex];assert.equal(heldCall.pid,renderer.pid);assert.equal(heldCall.exitCode,1);
  const parentCall=value.nativeCalls[afterTerm.observationIndex];assert.equal(parentCall.pid,app.pid);assert.equal(parentCall.exitCode,0);
  assert.deepEqual(JSON.parse(parentCall.stdout),afterTerm.identity);assert.equal(afterTerm.identity.status,'running');assert.equal(afterTerm.identity.ppid,1);
  for(const key of fields)assert.equal(afterTerm.identity[key],app[key]);
  for(let index=0;index<6;index++){const call=value.nativeCalls[index];assert.equal(call.operation,'process');assert.deepEqual(JSON.parse(call.stdout),value.initialActors[index%3]);}
  for(const call of value.nativeCalls){for(const key of ['stdoutSha256','stderrSha256'])assert.match(call[key],/^[a-f0-9]{64}$/);
    if(call.operation==='process'){assert.ok(actors.has(call.pid));assert.equal(digest(call.stdout),call.stdoutSha256);assert.equal(digest(call.stderr),call.stderrSha256);
      assert.equal(Buffer.byteLength(call.stdout),call.stdoutBytes);assert.equal(Buffer.byteLength(call.stderr),call.stderrBytes);
      if(call.exitCode===0){const result=JSON.parse(call.stdout);assert.equal(result.pid,call.pid);}
      else{assert.equal(call.exitCode,1);assert.equal(call.stdout,'');assert.equal(call.stderr,
        `KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid=${call.pid} bytes=0 errno=3 expected=136 killResult=0 killErrno=0\nKEYCHAIN_FIXTURE:PROCESS_IDENTITY_UNKNOWN:0\n`);}}
    else{assert.equal(call.operation,'owned-groups');assert.equal(call.exitCode,0);assert.equal(call.completeListingParsed,true);}}
  for(const pid of actors.keys()){const final=value.nativeCalls.findLast(call=>call.operation==='process'&&call.pid===pid);
    assert.ok(final);assert.deepEqual(JSON.parse(final.stdout),{pid,status:'absent'});assert.equal(final.stderr,
      `KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid=${pid} bytes=0 errno=3 expected=136 killResult=-1 killErrno=3\n`);}
  return value;
}
export function retainProcessLifecycleExecution(report,result,expected){
  report.processLifecycleExecution={code:result.code,stdoutBytes:Buffer.byteLength(result.stdout),stderrBytes:Buffer.byteLength(result.stderr),
    stdoutSha256:digest(result.stdout),stderrSha256:digest(result.stderr)};
  try{report.processLifecycleProbe=JSON.parse(result.stdout);}catch{report.processLifecycleParseError='INVALID_JSON';}
  assert.equal(result.code,0,'PROCESS_LIFECYCLE_PROBE_FAILED');assert.ok(report.processLifecycleProbe,'PROCESS_LIFECYCLE_JSON_REQUIRED');
  validateProcessLifecycleProbe(report.processLifecycleProbe,expected);
}
export async function compileOnly() {
  const context=nativeContext(),folder=join(here,'evidence/keychain-compile',context.platformKey);await mkdir(folder,{recursive:true});
  const output=join(folder,'compile.json'),report={schemaVersion:1,kind:'M6_MAC_KEYCHAIN_COMPILE_INSPECT_ONLY',...context,status:'RUNNING',keychainCreated:false,keychainConfigurationChanged:false,keychainItemsRead:false};
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  try {
    report.sourceSha256=await bindSources(['mac-keychain-compile.mjs','mac-keychain-fixture.c','keychain-fixture-contract.mjs',
      'mac-process-lifecycle-probe.py','mac-keychain-lease.py','mac-python-identity.py','keychain-fault-checkpoint.py'].map(x=>relative(root,join(here,x)).split('\\').join('/')),context);
    const run=join(here,'.runtime/keychain-compile',randomUUID());await mkdir(dirname(run),{recursive:true});await mkdir(run,{mode:0o700});
    const helper=await compileHelper(run);report.helper=helper;
    // The bounded native-call ledger must survive a failing probe, not be cut
    // off by the former single-child receipt size limit.
    const lifecycle=await bounded(process.env.PRODUCT_PYTHON??'python3',[join(here,'mac-process-lifecycle-probe.py'),helper.binary],{cwd:run,timeout:40000,max:512*1024});
    retainProcessLifecycleExecution(report,lifecycle,{helperSha256:helper.binarySha256,uid:process.getuid(),arch:process.arch});
    const config=join(run,'config.plist'),entries={runDirectory:run,keychainPath:join(run,'private.keychain-db'),label:'m6-keychain-'+randomUUID()};
    const xml='<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>'+Object.entries(entries).map(([k,v])=>'<key>'+k+'</key><string>'+escapeXml(v)+'</string>').join('')+'<key>uid</key><integer>'+process.getuid()+'</integer></dict></plist>';
    await writeFile(config,xml,{flag:'wx',mode:0o600});
    const template=await bounded(helper.binary,['memory-access-template',config],{cwd:run,max:65536});
    assert.equal(template.code,0,'MEMORY_ACCESS_TEMPLATE_FAILED:'+template.stderr.slice(-4096));
    report.memoryAccessTemplate=JSON.parse(template.stdout);validateMemoryAccessProbe(report.memoryAccessTemplate);
    const processObservation=await bounded(helper.binary,['process',String(process.pid)],{cwd:run});assert.equal(processObservation.code,0);report.processObservation=JSON.parse(processObservation.stdout);
    assert.equal(report.processObservation.pid,process.pid);assert.equal(report.processObservation.uid,process.getuid());
    const snapshot=await bounded(helper.binary,['snapshot',config],{cwd:run});assert.equal(snapshot.code,0,'KEYCHAIN_METADATA_INSPECT_FAILED:'+snapshot.stderr.slice(-2000));
    report.keychainConfiguration=JSON.parse(snapshot.stdout);report.status='PASS_NATIVE_KEYCHAIN_COMPILE_INSPECT_ONLY';
  }catch(error){report.status='FAIL';report.error=String(error.message).slice(0,16000);throw error;}
  finally{await writeFile(output,JSON.stringify(report,null,2)+'\n');}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try{assert.equal(process.argv[2],'compile');await compileOnly();}catch(error){console.error(JSON.stringify({status:'FAIL',error:String(error.message).slice(0,16000)}));process.exitCode=1;}
}
