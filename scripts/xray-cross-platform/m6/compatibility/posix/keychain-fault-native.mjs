/** Production adapter: fixed leased paths, fixed owner/worker operations and fixed exact SIGKILL. */
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {lstat,realpath,readFile} from 'node:fs/promises';
import {join,dirname,resolve,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {admitFault,privateBytes,imageBytes,inspectFaultPackage,PROOF_FILES,verifyPythonImages} from './keychain-fault-admission.mjs';
import {nativeContext,bindSources,bounded,safeEnvironment,digest} from './mac-keychain-compile.mjs';
import {recoverFaultFixture} from './keychain-fixture-ci.mjs';
import {stable} from './keychain-fixture-contract.mjs';
import {validateFaultConfig,faultLayout,caseSpec,sameContext,actorStopped,exactActor,BUDGETS,validateSignalObservations,validateCheckpoint,validatePreservedCheckpointActors} from './keychain-fault-contract.mjs';
import {reduceFaultOriginals} from './keychain-fault-reduce.mjs';
import {deadlineBudget,ownedDirectory,writeOwnedFile,preserveOwnedFile} from './keychain-fault-io.mjs';
import {decodeK2aArchive,decodeFaultOriginals,verifyConfigPlist} from './keychain-fault-archive.mjs';
const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../../..');
export function assertNoIntakeCredential(env=process.env){for(const key of ['GH_TOKEN','GITHUB_TOKEN','XRAY_ENGINE_GITHUB_TOKEN'])assert.ok(!env[key],'FAULT_EXECUTION_CREDENTIAL_PRESENT');}
export function bindAdmittedFault(config,admitted){
  sameContext(config.context,admitted.current.config.context);
  for(const key of ['projectRoot','uid','nodeExecutable','pythonExecutable','pythonIdentity','helperSha256','sourceSha256','receiptSha256','bundles'])
    assert.deepEqual(config[key],admitted.current.config[key],'FAULT_ADMITTED_CONFIG_CHANGED:'+key);
  assert.equal(config.fault.admissionSha256,admitted.manifestSha256);assert.equal(config.fault.nodeSha256,admitted.nodeSha256);return true;
}
export function fixedOwnerInvocation(config){
  validateFaultConfig(config,here);assert.equal(config.pythonExecutable,config.pythonIdentity.launcher.path);
  return {command:config.pythonExecutable,args:['-B',join(here,'mac-keychain-lease.py'),'execute',join(config.runDirectory,'config.json'),'gate']};
}
export function authorizeNativeSignal(config,checkpoint,actor,index,controllerPid){
  validateFaultConfig(config,here);sameContext(checkpoint.context,config.context);for(const key of ['caseId','executionId','nonce','checkpoint'])assert.equal(checkpoint[key],config.fault[key]);
  assert.equal(checkpoint.configSha256,config.configSha256ForHooks);assert.equal(checkpoint.state,'PAUSED');assert.equal(checkpoint.sequence,1);
  assert.ok(Number.isSafeInteger(index)&&index>=0);const role=caseSpec(config.fault.caseId).victims[index];assert.ok(role,'FAULT_SIGNAL_SEQUENCE_EXHAUSTED');
  exactActor(actor,checkpoint.actors[role]);assert.notEqual(actor.pid,controllerPid);return {pid:actor.pid,signal:'SIGKILL'};
}
export const writeExclusive=writeOwnedFile;
export const preserveOriginal=preserveOwnedFile;
export function validateRecordedRecovery(result,context,config){
  sameContext(result,context);assert.equal(result.status,'PASS_INDEPENDENT_KEYCHAIN_RECOVERY','FAULT_PRIOR_UNKNOWN_RECOVERY_REFUSED');
  assert.equal(result.fixtureStatusModified,false);assert.equal(result.configSha256,config.configSha256ForHooks);
  for(const key of ['originalConfigurationVerified','privateKeychainAbsenceVerified','ownedActorsStoppedVerified','guardianStoppedVerified'])assert.equal(result[key],true);
  assert.equal(result.cleanup.restoreVerified,true);assert.equal(result.cleanup.privateKeychainDeletionVerified,true);assert.equal(result.cleanup.allOwnedActorsStopped,true);assert.ok(!result.cleanup.error);return result;
}
const jsonBytes=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
const absent=async path=>{try{await lstat(path);return false;}catch(error){if(error.code==='ENOENT')return true;throw error;}};
export async function loadActiveFault(context,caseId){
  caseSpec(caseId);const marker=JSON.parse(await privateBytes(join(here,'evidence/keychain-fault',context.platformKey,caseId,'active.json')));
  sameContext(marker.context,context);assert.equal(marker.caseId,caseId);const paths=faultLayout(here,context,caseId,marker.executionId);
  const config=JSON.parse(await privateBytes(join(paths.run,'config.json')));validateFaultConfig(config,here);assert.equal(config.configSha256ForHooks,marker.configSha256);
  sameContext(config.context,context);assert.equal(config.projectRoot,root);
  const {configSha256ForHooks,...body}=config;assert.equal(digest(stable(body)),configSha256ForHooks);return config;
}
async function readForStop(read,path,phase){
  try{return await read(path);}catch(error){
    const first=String(error.message??'').split('\n')[0],label=/^FAULT_[A-Z0-9_]+$/.test(first)?first:
      /^[A-Z_]+$/.test(error.code??'')?error.code:'READ_ERROR';
    const failure=Error('FAULT_STOP_READ_FAILED:'+phase+':'+basename(path)+':'+label,{cause:error});
    if(error.code!==undefined)failure.code=error.code;
    throw failure; // Only a fixed basename/phase/error label; no file contents.
  }
}
export async function readStopWitness(config,directory,{readPrivate=privateBytes,ownerPid,checkpointConfirmed=false}={}){
  const {paths}=validateFaultConfig(config,directory);
  const read=(path,phase='witness')=>readForStop(readPrivate,path,phase);
  const optionalPath=async path=>{try{return await read(path);}catch(error){if(error.code==='ENOENT')return null;throw error;}};
  const optional=name=>optionalPath(join(paths.run,name));
  const readyBytes=await optional('fault-checkpoint-ready.json'),journalBytes=await optional('fault-checkpoint-journal.json');
  let journal,source;
  if(readyBytes!==null||journalBytes!==null){
    assert.ok(readyBytes!==null&&journalBytes!==null,'FAULT_STOP_CHECKPOINT_PAIR_INCOMPLETE');
    const ready=JSON.parse(readyBytes);journal=JSON.parse(journalBytes);
    assert.equal(digest(journalBytes),ready.journalSha256,'FAULT_STOP_CHECKPOINT_JOURNAL_HASH');validateCheckpoint(ready,config,journal,directory);
    const injectionBytes=await optional('fault-injection.json');
    if(injectionBytes!==null){const injection=JSON.parse(injectionBytes);sameContext(injection.context,config.context);
      assert.equal(injection.kind,'M6_KEYCHAIN_FAULT_INJECTION');assert.equal(injection.schemaVersion,1);
      for(const key of ['caseId','executionId','nonce'])assert.equal(injection[key],config.fault[key],'FAULT_STOP_INJECTION_BINDING:'+key);
      assert.equal(injection.checkpointSha256,digest(readyBytes),'FAULT_STOP_INJECTION_CHECKPOINT_HASH');
      assert.equal(injection.journalSha256,ready.journalSha256,'FAULT_STOP_INJECTION_JOURNAL_HASH');}
    source='immutable-checkpoint-journal';
  }else{
    assert.equal(checkpointConfirmed,false,'FAULT_STOP_CONFIRMED_CHECKPOINT_MISSING');
    const caseBytes=await optionalPath(join(paths.outputDir,'case-report.json'));
    if(caseBytes!==null){const report=JSON.parse(caseBytes);sameContext(report.context,config.context);
      assert.equal(report.schemaVersion,1);assert.equal(report.kind,'M6_MAC_KEYCHAIN_FAULT_CASE');
      assert.equal(report.caseId,config.fault.caseId);assert.equal(report.executionId,config.fault.executionId);
      assert.equal(report.checkpointConfirmed,false,'FAULT_STOP_RECORDED_CHECKPOINT_MISSING');assert.equal(report.faultObserved,false,'FAULT_STOP_RECORDED_INJECTION_MISSING');
      assert.equal(report.checkpointSha256,undefined);assert.equal(report.injectionSha256,undefined);
      if(report.injections!==undefined)assert.deepEqual(report.injections,[],'FAULT_STOP_RECORDED_SIGNAL_WITHOUT_CHECKPOINT');}
    const signals=['fault-injection.json','fault-release.json','fault-release-consumed.json',
      ...['owner','guardian','worker'].flatMap(role=>['fault-action-'+role+'.json','fault-stopped-'+role+'.json'])];
    for(const name of signals)assert.equal(await optional(name),null,'FAULT_STOP_SIGNAL_WITHOUT_CHECKPOINT:'+name);
    // Setup may fail before a checkpoint exists. Keep the existing strict read;
    // no retry or missing-file assumption can manufacture registered actors.
    journal=JSON.parse(await read(join(paths.run,'journal.json'),'early-journal'));source='strict-early-journal';
  }
  const original=JSON.parse(await read(join(paths.run,'original.json'),'original-snapshot'));
  assert.ok(original&&typeof original==='object'&&!Array.isArray(original),'FAULT_STOP_ORIGINAL_REQUIRED');
  const identities=[];
  for(const key of ['userDefault','effectiveDefault']){assert.ok(original[key]&&typeof original[key]==='object'&&!Array.isArray(original[key]),'FAULT_STOP_ORIGINAL_DEFAULT_REQUIRED');identities.push(original[key]);}
  for(const key of ['user','effective','common','system','dynamic']){assert.ok(Array.isArray(original[key]),'FAULT_STOP_ORIGINAL_LIST_REQUIRED:'+key);identities.push(...original[key]);}
  for(const identity of identities){assert.ok(identity&&typeof identity==='object'&&!Array.isArray(identity));
    for(const key of ['path','apiPath'])assert.ok(typeof identity[key]==='string'&&identity[key].startsWith('/'));
    for(const key of ['dev','ino'])assert.match(identity[key],/^(0|[1-9][0-9]*)$/);
    assert.ok(Number.isSafeInteger(identity.uid)&&identity.uid>=0);assert.ok(Number.isSafeInteger(identity.mode)&&identity.mode>=0&&identity.mode<=0o7777);}
  assert.deepEqual(journal.original,original,'FAULT_STOP_WITNESS_ORIGINAL_CHANGED');
  for(const role of ['owner','guardian']){const actor=journal[role];assert.ok(actor,'FAULT_STOP_REGISTERED_ACTOR_REQUIRED:'+role);exactActor(actor,actor);
    assert.equal(actor.uid,config.uid);assert.equal(actor.executable,config.pythonIdentity.runtime.path);}
  assert.notEqual(journal.owner.pid,journal.guardian.pid);
  if(ownerPid!==undefined)assert.equal(journal.owner.pid,ownerPid,'FAULT_STOP_OWNER_PID_CHANGED');
  return {source,journal};
}
export async function waitForStoppedActors(config,directory,maximumMs,{now,readPrivate=privateBytes,observe,wait:pause=wait,ownerPid,checkpointConfirmed=false}){
  assert.ok(Number.isFinite(maximumMs)&&maximumMs>0&&maximumMs<=BUDGETS.guardianMs);
  const deadline=now()+maximumMs,remaining=()=>{const left=deadline-now();assert.ok(left>0,'FAULT_OWNER_OR_GUARDIAN_STOP_UNKNOWN');return left;};
  const within=async work=>{let timer;try{const left=remaining();const result=await Promise.race([
    Promise.resolve().then(()=>{remaining();return work();}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('FAULT_OWNER_OR_GUARDIAN_STOP_UNKNOWN')),left);})]);
    remaining();return result;}finally{clearTimeout(timer);}};
  const read=path=>within(()=>readPrivate(path)),witness=await readStopWitness(config,directory,{readPrivate:read,ownerPid,checkpointConfirmed});
  while(remaining()>0){let stopped=true;
    for(const role of ['owner','guardian']){
      const actor=witness.journal[role];let observed;
      try{observed=await within(()=>observe(actor.pid,remaining()));}catch{remaining();stopped=false;continue;}
      if(!actorStopped(observed,actor)){
        stopped=false;
        if(observed.status==='running')for(const key of ['pid','start','uid','executable'])assert.equal(observed[key],actor[key],'FAULT_STOP_LIVE_IDENTITY_CHANGED:'+key);
      }
    }
    remaining();
    if(stopped){
      const final=JSON.parse(await readForStop(read,join(config.runDirectory,'journal.json'),'final-journal'));
      // Children/owned groups legitimately evolve during guardian restoration.
      // Full final actor/group auditing remains the independent recovery's job.
      for(const role of ['owner','guardian'])exactActor(final[role],witness.journal[role]);
      if(config.fault.caseId==='KF02-worker-native-ready'&&witness.source==='immutable-checkpoint-journal')validatePreservedCheckpointActors(witness.journal,final);
      assert.deepEqual(final.original,witness.journal.original,'FAULT_STOP_ORIGINAL_CONFIGURATION_CHANGED');
      assert.ok(!final.workerLaunchPending&&!final.nativeHelperLaunchPending&&!final.partitionLaunchPending,'FAULT_STOP_UNREGISTERED_ACTOR_UNKNOWN');
      remaining();
      return {source:witness.source,owner:witness.journal.owner,guardian:witness.journal.guardian};
    }
    await within(()=>pause(Math.min(50,remaining())));
  }
}
export function nativeAdapter(context,{existingCase=false,collectionOnly=false,budgetMs=BUDGETS.caseMs,budget=deadlineBudget(budgetMs)}={}){
  assert.equal(collectionOnly,false,'FAULT_USE_METADATA_COLLECTOR');
  assert.deepEqual(context,{...nativeContext(),arch:process.arch});assertNoIntakeCredential();
  assert.ok(budgetMs>0&&budgetMs<=BUDGETS.caseMs);const halt=join(here,'.runtime/keychain-fault',context.platformKey,'halt.json'),accountAttempt=join(dirname(halt),'account-attempt.json');
  let owner,ownerExited=false,admission,recovered=false,signalIndex=0;
  const remaining=maximum=>budget.remaining(maximum),command=(executable,args,options={})=>budget.run(()=>bounded(executable,args,{...options,timeout:remaining(options.timeout??30000),signal:budget.signal}));
  const writeExclusive=(path,bytes,mode=0o600)=>budget.run(()=>writeOwnedFile(path,bytes,{mode,checkpoint:remaining}));
  const preserveOriginal=(path,bytes)=>budget.run(()=>preserveOwnedFile(path,bytes,{checkpoint:remaining}));
  const freeze=(names,ctx)=>bindSources(names,ctx,{execute:command});
  const inspect=(row,config,directory)=>inspectFaultPackage(row,config,directory,{execute:command,within:budget.run});
  const observe=async(config,pid,maximum=5000)=>{
    assert.ok(Number.isSafeInteger(pid)&&pid>1);assert.equal(digest(await imageBytes(join(config.runDirectory,'mac-keychain-fixture'))),config.helperSha256);
    assert.ok(maximum>0);const result=await command(join(config.runDirectory,'mac-keychain-fixture'),['process',String(pid)],{cwd:root,timeout:Math.min(5000,maximum),max:65536,env:safeEnvironment()});
    assert.equal(result.code,0,'FAULT_PROCESS_OBSERVATION_UNKNOWN');const actor=JSON.parse(result.stdout);assert.equal(actor.pid,pid);assert.ok(['running','absent'].includes(actor.status));return actor;};
  const verifySources=async config=>{
    bindAdmittedFault(config,admission);
    assert.deepEqual(JSON.parse(await privateBytes(join(config.runDirectory,'config.json'))),config,'FAULT_CONFIG_BYTES_CHANGED');
    assert.deepEqual(await freeze(Object.keys(config.sourceSha256),context),config.sourceSha256,'FAULT_SOURCE_BYTES_CHANGED');
    for(const image of [config.pythonIdentity.launcher,config.pythonIdentity.runtime])assert.equal(digest(await imageBytes(image.path)),image.sha256,'FAULT_PYTHON_IMAGE_CHANGED');
    assert.equal(digest(await imageBytes(config.nodeExecutable)),config.fault.nodeSha256);assert.equal(digest(await imageBytes(join(config.runDirectory,'mac-keychain-fixture'))),config.helperSha256);
    if(recovered&&await absent(join(config.runDirectory,'sources-after.json')))await writeExclusive(join(config.runDirectory,'sources-after.json'),jsonBytes(config.sourceSha256));
  };
  const verifyPackages=async(config,admitted=admission)=>{
    const packages={};for(const row of config.bundles){const result=await inspect(row,config,here);assert.equal(result.evidence.bundleInventorySha256,row.inventorySha256);
      packages[row.role]={evidence:result.evidence,signature:result.signature};}assert.deepEqual(packages,admitted.packages,'FAULT_COMPLETE_PACKAGE_OR_SIGNATURE_CHANGED');
    if(recovered&&await absent(join(config.runDirectory,'packages-after.json')))await writeExclusive(join(config.runDirectory,'packages-after.json'),jsonBytes(packages));return packages;
  };
  const actionSources=async config=>{
    assert.deepEqual(JSON.parse(await privateBytes(join(config.runDirectory,'config.json'))),config);
    for(const [name,hash]of Object.entries(config.sourceSha256)){const path=join(root,name);assert.equal(await realpath(path),path);assert.equal(digest(await readFile(path)),hash,'FAULT_ACTION_SOURCE_CHANGED');}
    for(const image of [config.pythonIdentity.launcher,config.pythonIdentity.runtime])assert.equal(digest(await imageBytes(image.path)),image.sha256);
    assert.equal(digest(await imageBytes(config.nodeExecutable)),config.fault.nodeSha256);assert.equal(digest(await imageBytes(join(config.runDirectory,'mac-keychain-fixture'))),config.helperSha256);
  };
  const actionPackages=async config=>{
    // Complete inventories/signatures were checked before launching this fresh case
    // and are checked again after recovery. At the 30s barrier recheck fixed native
    // entry bytes and signatures, without rerunning all ASAR/build inspectors.
    const rows={};for(const row of config.bundles){const evidence=admission.packages[row.role].evidence;
      assert.equal(digest(await imageBytes(row.executable)),evidence.executableSha256,'FAULT_ACTION_APPLICATION_IMAGE_CHANGED');
      const result=await command('/usr/bin/codesign',['--verify','--strict',row.bundle],{timeout:5000,max:4096});assert.equal(result.code,0);
      rows[row.role]={executableSha256:evidence.executableSha256,signatureVerified:true,completeInventorySha256:row.inventorySha256};}
    await writeExclusive(join(config.runDirectory,'packages-at-checkpoint.json'),jsonBytes(rows));
  };
  const io={now:()=>performance.now(),readPrivate:privateBytes,writeCollection:preserveOriginal,writeExclusive:async(path,bytes)=>path.includes('/originals/')||path.includes('\\originals\\')?preserveOriginal(path,bytes):writeExclusive(path,bytes),
    preserveBeforeRecovery:async config=>preserveOriginal(join(config.runDirectory,'fixture-before-recovery.json'),await privateBytes(config.output)),
    validateArchive:async(name,bytes)=>{assert.ok(['intake-darwin-x64.zip','intake-darwin-arm64.zip'].includes(name));const target=name.slice(7,-4);
      assert.equal(digest(bytes),admission.manifest.artifacts[target].sha256,'FAULT_METADATA_ARCHIVE_CHANGED');},
    admit:async()=>{if(!existingCase){assert.ok(await absent(halt),'FAULT_ACCOUNT_BLOCKED_BY_UNKNOWN_RECOVERY');assert.ok(await absent(accountAttempt),'FAULT_ONE_CASE_PER_ACCOUNT_JOB');}admission=await admitFault(context,here,{freeze,inspect,
      read:(...args)=>budget.run(()=>privateBytes(...args)),readImage:path=>budget.run(()=>imageBytes(path))});
      assert.equal(admission.manifest.prerequisiteRunId,process.env.M6_KEYCHAIN_PREREQUISITE_RUN_ID,'FAULT_PREREQUISITE_SELECTION_CHANGED');
      for(const target of ['darwin-x64','darwin-arm64']){const raw=await budget.run(()=>decodeK2aArchive(admission.archives[target],{checkpoint:remaining}));
        assert.equal(digest(raw['proof.json']),admission.manifest.artifacts[target].proofSha256);for(const name of PROOF_FILES)assert.equal(digest(raw[name]),admission.manifest.targets[target][name]);}
      return admission;},
    prepareFresh:async(config,admitted)=>{
      bindAdmittedFault(config,admitted);
      remaining();
      const {paths}=validateFaultConfig(config,here),active=join(dirname(paths.outputDir),'active.json');assert.ok(await absent(active),'FAULT_CASE_ALREADY_ATTEMPTED');
      for(const path of [paths.runParent,dirname(paths.outputDir)])await ownedDirectory(path,{recursive:true});
      await writeExclusive(accountAttempt,jsonBytes({context,caseId:config.fault.caseId,executionId:config.fault.executionId,status:'ATTEMPT_RESERVED'}));
      for(const path of [paths.run,paths.outputDir,join(paths.outputDir,'originals')])await ownedDirectory(path);
      const helper=join(paths.run,'mac-keychain-fixture');await writeExclusive(helper,await imageBytes(join(admitted.current.config.runDirectory,'mac-keychain-fixture')),0o755);
      assert.equal(digest(await imageBytes(helper)),config.helperSha256);const signature=await command('/usr/bin/codesign',['--verify','--strict',helper]);assert.equal(signature.code,0);
      await writeExclusive(join(paths.run,'config.json'),jsonBytes(config));
      await verifyPythonImages(config,{readImage:path=>budget.run(()=>imageBytes(path))});remaining();
      const result=await command(config.pythonExecutable,['-B','-c','import json,plistlib,os,sys; v=json.load(open(sys.argv[1],encoding="utf-8")); fd=os.open(sys.argv[2],os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600); f=os.fdopen(fd,"wb"); plistlib.dump(v,f); f.flush(); os.fsync(f.fileno()); f.close()',join(paths.run,'config.json'),join(paths.run,'config.plist')],{timeout:30000,max:4096});
      assert.equal(result.code,0,'FAULT_CONFIG_PLIST_FAILED');
      const plist=await privateBytes(join(paths.run,'config.plist'));await verifyConfigPlist(config,plist);
      for(const name of PROOF_FILES){await writeExclusive(join(paths.run,'k2a-'+name),admitted.currentRaw[name]);
        for(const target of ['darwin-x64','darwin-arm64'])await writeExclusive(join(paths.run,'prerequisite-'+target+'-'+name),admitted.crossRaw[target][name]);}
      await writeExclusive(join(paths.run,'intake-admission.json'),admitted.manifestBytes);
      for(const target of ['darwin-x64','darwin-arm64'])await writeExclusive(join(paths.run,'intake-'+target+'.zip'),admitted.archives[target]);
      await writeExclusive(join(paths.run,'packages-before.json'),jsonBytes(admitted.packages));await writeExclusive(join(paths.run,'sources-before.json'),jsonBytes(admitted.sourceSha256));
      const environment={...admitted.current.environment,...context,runDirectory:paths.run,configSha256:config.configSha256ForHooks,
        helper:{...admitted.current.environment.helper,binary:helper},nativeFixtureExecuted:false};
      await writeExclusive(join(paths.outputDir,'environment.json'),jsonBytes(environment));
      await writeExclusive(join(paths.outputDir,'admission.json'),jsonBytes({kind:'M6_FAULT_CURRENT_JOB_ADMISSION',context,manifestSha256:admitted.manifestSha256,
        currentOriginalSha256:admitted.currentOriginalSha256,packages:admitted.packages,sourceSha256:admitted.sourceSha256}));
      await writeExclusive(active,jsonBytes({context,caseId:config.fault.caseId,executionId:config.fault.executionId,configSha256:config.configSha256ForHooks}));
    },verifySources,verifyPackages,
    launchOwner:async config=>{
      assert.ok(!owner);await verifySources(config);remaining();const invocation=fixedOwnerInvocation(config);owner=spawn(invocation.command,invocation.args,
        {cwd:root,env:safeEnvironment(),stdio:'ignore',detached:true});
      await new Promise((resolveSpawn,reject)=>{owner.once('spawn',resolveSpawn);owner.once('error',reject);});
      owner.on('exit',()=>{ownerExited=true;});owner.unref();
    },
    controller:config=>({now:io.now,hostMonotonicNs:()=>process.hrtime.bigint(),wait,readPrivate:privateBytes,writeExclusive,
      ownerExited:async()=>ownerExited,controllerActor:()=>observe(config,process.pid),observe:pid=>observe(config,pid),hashImage:async path=>digest(await imageBytes(path)),
      verifySources:()=>actionSources(config),verifyPackages:()=>actionPackages(config),
      groupActors:async groups=>{assert.ok(groups.every(value=>Number.isSafeInteger(value)&&value>1));if(!groups.length)return [];
        const result=await command('/bin/ps',['-axo','pid=,pgid=,uid='],{timeout:10000,max:1024*1024});assert.equal(result.code,0);const rows=[];
        for(const line of result.stdout.trim().split('\n')){assert.match(line.trim(),/^\d+\s+\d+\s+\d+$/);const [pid,pgid,uid]=line.trim().split(/\s+/).map(Number);
          if(groups.includes(pgid)&&uid===config.uid){const actor=await observe(config,pid);if(actor.status==='running')rows.push(actor);}}return rows;},
      killExact:async(actor,guard)=>{const readyBytes=await privateBytes(join(config.runDirectory,'fault-checkpoint-ready.json'));assert.equal(digest(readyBytes),guard.checkpointSha256);
        const checkpoint=JSON.parse(readyBytes),action=authorizeNativeSignal(config,checkpoint,actor,signalIndex,process.pid);
        const imageSha256=digest(await imageBytes(actor.executable));assert.equal(imageSha256,guard.imageSha256);
        const monotonicMs=performance.now(),actual=await observe(config,actor.pid);exactActor(actual,actor);const actionMonotonicMs=performance.now();
        assert.ok(actionMonotonicMs-monotonicMs<=1000,'FAULT_FINAL_OBSERVATION_TOO_SLOW');validateSignalObservations(actor,guard.before,imageSha256,actionMonotonicMs);
        assert.ok(BigInt(checkpoint.monotonicDeadlineNs)-process.hrtime.bigint()>1000000000n,'FAULT_BARRIER_EXPIRED');remaining();
        process.kill(action.pid,action.signal);signalIndex++;return {sent:true,actionMonotonicMs,finalObservation:{actor:actual,imageSha256,monotonicMs}};}
    }),
    waitStopped:(config,maximumMs,options={})=>waitForStoppedActors(config,here,maximumMs,{now:()=>performance.now(),readPrivate:privateBytes,
      observe:(pid,left)=>observe(config,pid,left),wait,ownerPid:owner?.pid,checkpointConfirmed:options.checkpointConfirmed??false}),
    recover:async(config,budget)=>{const result=await recoverFaultFixture(context,{caseId:config.fault.caseId,executionId:config.fault.executionId},budget);recovered=true;return result;},
    reduce:async(config,report)=>{
      const raw={};for(const [name,ref]of Object.entries(report.originals))if(ref.path)raw[name]=await privateBytes(join(dirname(config.output),ref.path),name.endsWith('.zip')?24*1024*1024:2*1024*1024);
      const decoded=await budget.run(()=>decodeFaultOriginals(raw,{checkpoint:remaining}));const result=reduceFaultOriginals(report,raw,decoded),output=join(dirname(config.output),'reduction.json');
      if(await absent(output))await writeExclusive(output,jsonBytes(result));else assert.deepEqual(JSON.parse(await privateBytes(output)),result,'FAULT_REDUCTION_CHANGED');return result;
    },
    recoveryExists:async config=>!await absent(join(dirname(config.output),'recovery.json')),
    acceptRecordedRecovery:async config=>{
      const result=validateRecordedRecovery(JSON.parse(await privateBytes(join(dirname(config.output),'recovery.json'))),context,config);
      await io.waitStopped(config,Math.min(BUDGETS.guardianMs,remaining()));await verifySources(config);assert.ok(await absent(config.keychainPath),'FAULT_PRIVATE_KEYCHAIN_REAPPEARED');
      const snapshot=await command(join(config.runDirectory,'mac-keychain-fixture'),['snapshot',join(config.runDirectory,'config.plist')],{timeout:20000,max:1024*1024});
      assert.equal(snapshot.code,0);assert.deepEqual(JSON.parse(snapshot.stdout),result.cleanup.restoredConfiguration);
      const journal=JSON.parse(await privateBytes(join(config.runDirectory,'journal.json')));assert.ok(!journal.workerLaunchPending&&!journal.nativeHelperLaunchPending&&!journal.partitionLaunchPending);
      for(const actor of Object.values(journal.actors))assert.ok(actorStopped(await observe(config,actor.pid),actor),'FAULT_RECORDED_ACTOR_REAPPEARED');
      const groups=new Set(journal.ownedGroups),listing=await command('/bin/ps',['-axo','pid=,pgid=,uid='],{timeout:10000,max:1024*1024});assert.equal(listing.code,0);
      for(const line of listing.stdout.trim().split('\n')){assert.match(line.trim(),/^\d+\s+\d+\s+\d+$/);const [,pgid,uid]=line.trim().split(/\s+/).map(Number);assert.ok(!(groups.has(pgid)&&uid===config.uid),'FAULT_OWNED_GROUP_REOCCUPIED');}
      recovered=true;await verifyPackages(config);return result;
    },
    originalMatches:(a,b)=>stable(a)===stable(b),haltAccount:async config=>{
      await ownedDirectory(dirname(halt),{recursive:true});if(await absent(halt))await writeExclusive(halt,jsonBytes({status:'FAULT_ACCOUNT_BLOCKED',context,caseId:config.fault.caseId,executionId:config.fault.executionId}));
    }};
  for(const name of Object.keys(io))if(!['now','controller','originalMatches'].includes(name)){const work=io[name];io[name]=(...args)=>budget.run(()=>work(...args));}
  return io;
}
