/** Production adapter: fixed leased paths, fixed owner/worker operations and fixed exact SIGKILL. */
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {mkdir,lstat,realpath,open,readFile} from 'node:fs/promises';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {admitFault,privateBytes,imageBytes,inspectFaultPackage,PROOF_FILES} from './keychain-fault-admission.mjs';
import {nativeContext,bindSources,bounded,safeEnvironment,digest} from './mac-keychain-compile.mjs';
import {recoverFaultFixture} from './keychain-fixture-ci.mjs';
import {stable} from './keychain-fixture-contract.mjs';
import {validateFaultConfig,faultLayout,caseSpec,sameContext,actorStopped,exactActor,BUDGETS} from './keychain-fault-contract.mjs';
import {reduceFaultOriginals} from './keychain-fault-reduce.mjs';
const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../../..');
export function assertNoIntakeCredential(env=process.env){for(const key of ['GH_TOKEN','GITHUB_TOKEN','XRAY_ENGINE_GITHUB_TOKEN'])assert.ok(!env[key],'FAULT_EXECUTION_CREDENTIAL_PRESENT');}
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
export async function writeExclusive(path,bytes,mode=0o600){
  assert.equal(await realpath(dirname(path)),dirname(path));const handle=await open(path,'wx',mode);
  try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
  const directory=await open(dirname(path),'r');try{await directory.sync();}finally{await directory.close();}
}
export async function preserveOriginal(path,bytes){
  try{const existing=await privateBytes(path,24*1024*1024);assert.deepEqual(existing,Buffer.from(bytes),'FAULT_EXISTING_ORIGINAL_CHANGED');}
  catch(error){if(error.code!=='ENOENT')throw error;await writeExclusive(path,bytes);}
}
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
  const {configSha256ForHooks,...body}=config;assert.equal(digest(stable(body)),configSha256ForHooks);return config;
}
export function nativeAdapter(context,{existingCase=false,collectionOnly=false,budgetMs=BUDGETS.caseMs}={}){
  assert.deepEqual(context,{...nativeContext(),arch:process.arch});assertNoIntakeCredential();
  assert.ok(budgetMs>0&&budgetMs<=BUDGETS.caseMs);const halt=join(here,'.runtime/keychain-fault',context.platformKey,'halt.json'),caseDeadline=performance.now()+budgetMs;
  let owner,ownerExited=false,admission,recovered=false,signalIndex=0;
  const remaining=()=>{const left=caseDeadline-performance.now();assert.ok(left>0,'FAULT_NATIVE_CASE_DEADLINE');return left;};
  const observe=async(config,pid)=>{
    assert.ok(Number.isSafeInteger(pid)&&pid>1);assert.equal(digest(await imageBytes(join(config.runDirectory,'mac-keychain-fixture'))),config.helperSha256);
    const result=await bounded(join(config.runDirectory,'mac-keychain-fixture'),['process',String(pid)],{cwd:root,timeout:5000,max:65536,env:safeEnvironment()});
    assert.equal(result.code,0,'FAULT_PROCESS_OBSERVATION_UNKNOWN');const actor=JSON.parse(result.stdout);assert.equal(actor.pid,pid);assert.ok(['running','absent'].includes(actor.status));return actor;};
  const verifySources=async config=>{
    assert.deepEqual(JSON.parse(await privateBytes(join(config.runDirectory,'config.json'))),config,'FAULT_CONFIG_BYTES_CHANGED');
    assert.deepEqual(await bindSources(Object.keys(config.sourceSha256),context),config.sourceSha256,'FAULT_SOURCE_BYTES_CHANGED');
    for(const image of [config.pythonIdentity.launcher,config.pythonIdentity.runtime])assert.equal(digest(await imageBytes(image.path)),image.sha256,'FAULT_PYTHON_IMAGE_CHANGED');
    assert.equal(digest(await imageBytes(config.nodeExecutable)),config.fault.nodeSha256);assert.equal(digest(await imageBytes(join(config.runDirectory,'mac-keychain-fixture'))),config.helperSha256);
    if(recovered&&await absent(join(config.runDirectory,'sources-after.json')))await writeExclusive(join(config.runDirectory,'sources-after.json'),jsonBytes(config.sourceSha256));
  };
  const verifyPackages=async(config,admitted=admission)=>{
    const packages={};for(const row of config.bundles){const result=await inspectFaultPackage(row,config,here);assert.equal(result.evidence.bundleInventorySha256,row.inventorySha256);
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
      const result=await bounded('/usr/bin/codesign',['--verify','--strict',row.bundle],{timeout:5000,max:4096});assert.equal(result.code,0);
      rows[row.role]={executableSha256:evidence.executableSha256,signatureVerified:true,completeInventorySha256:row.inventorySha256};}
    await writeExclusive(join(config.runDirectory,'packages-at-checkpoint.json'),jsonBytes(rows));
  };
  const io={now:()=>performance.now(),readPrivate:privateBytes,writeCollection:preserveOriginal,writeExclusive:async(path,bytes)=>path.includes('/originals/')||path.includes('\\originals\\')?preserveOriginal(path,bytes):writeExclusive(path,bytes),
    preserveBeforeRecovery:async config=>preserveOriginal(join(config.runDirectory,'fixture-before-recovery.json'),await privateBytes(config.output)),
    validateArchive:async(name,bytes)=>{assert.ok(['intake-darwin-x64.zip','intake-darwin-arm64.zip'].includes(name));const target=name.slice(7,-4);
      assert.equal(digest(bytes),admission.manifest.artifacts[target].sha256,'FAULT_METADATA_ARCHIVE_CHANGED');},
    admit:async()=>{if(!existingCase)assert.ok(await absent(halt),'FAULT_ACCOUNT_BLOCKED_BY_UNKNOWN_RECOVERY');admission=await admitFault(context,here,{inspectPackages:!collectionOnly});
      assert.equal(admission.manifest.prerequisiteRunId,process.env.M6_KEYCHAIN_PREREQUISITE_RUN_ID,'FAULT_PREREQUISITE_SELECTION_CHANGED');
      const verified=await bounded(admission.current.config.pythonExecutable,['-B',join(here,'keychain-fault-archive.py'),'verify',context.sourceCommit],{timeout:Math.min(30000,remaining()),max:65536,env:safeEnvironment()});
      assert.equal(verified.code,0,'FAULT_AUTHENTICATED_ARCHIVE_RECHECK_FAILED');const decoded=JSON.parse(verified.stdout);
      for(const target of ['darwin-x64','darwin-arm64']){assert.equal(decoded[target].archiveSha256,admission.manifest.artifacts[target].sha256);
        assert.equal(decoded[target].proofSha256,admission.manifest.artifacts[target].proofSha256);assert.deepEqual(decoded[target].originals,admission.manifest.targets[target]);}
      return admission;},
    prepareFresh:async(config,admitted)=>{
      remaining();
      const {paths}=validateFaultConfig(config,here),active=join(dirname(paths.outputDir),'active.json');assert.ok(await absent(active),'FAULT_CASE_ALREADY_ATTEMPTED');
      for(const path of [paths.runParent,dirname(paths.outputDir)]){await mkdir(path,{recursive:true,mode:0o700});assert.equal(await realpath(path),path);}
      await mkdir(paths.run,{mode:0o700});await mkdir(paths.outputDir,{mode:0o700});await mkdir(join(paths.outputDir,'originals'),{mode:0o700});
      const helper=join(paths.run,'mac-keychain-fixture');await writeExclusive(helper,await imageBytes(join(admitted.current.config.runDirectory,'mac-keychain-fixture')),0o755);
      assert.equal(digest(await imageBytes(helper)),config.helperSha256);const signature=await bounded('/usr/bin/codesign',['--verify','--strict',helper]);assert.equal(signature.code,0);
      await writeExclusive(join(paths.run,'config.json'),jsonBytes(config));
      const result=await bounded(config.pythonExecutable,['-B','-c','import json,plistlib,os,sys; v=json.load(open(sys.argv[1],encoding="utf-8")); fd=os.open(sys.argv[2],os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600); f=os.fdopen(fd,"wb"); plistlib.dump(v,f); f.flush(); os.fsync(f.fileno()); f.close()',join(paths.run,'config.json'),join(paths.run,'config.plist')],{timeout:30000,max:4096});
      assert.equal(result.code,0,'FAULT_CONFIG_PLIST_FAILED');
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
        const result=await bounded('/bin/ps',['-axo','pid=,pgid=,uid='],{timeout:10000,max:1024*1024});assert.equal(result.code,0);const rows=[];
        for(const line of result.stdout.trim().split('\n')){assert.match(line.trim(),/^\d+\s+\d+\s+\d+$/);const [pid,pgid,uid]=line.trim().split(/\s+/).map(Number);
          if(groups.includes(pgid)&&uid===config.uid){const actor=await observe(config,pid);if(actor.status==='running')rows.push(actor);}}return rows;},
      killExact:actor=>{const checkpoint=JSON.parse(readFileSync(join(config.runDirectory,'fault-checkpoint-ready.json'))),action=authorizeNativeSignal(config,checkpoint,actor,signalIndex,process.pid);
        remaining();process.kill(action.pid,action.signal);signalIndex++;}
    }),
    waitStopped:async(config,budget)=>{
      assert.ok(budget>0&&budget<=BUDGETS.guardianMs);const deadline=performance.now()+budget;
      while(performance.now()<deadline){const journal=JSON.parse(await privateBytes(join(config.runDirectory,'journal.json')));let stopped=true;
        for(const role of ['owner','guardian']){const actor=journal[role];assert.ok(actor);assert.equal(actor.uid,config.uid);assert.equal(actor.executable,config.pythonIdentity.runtime.path);
          if(role==='owner'&&owner)assert.equal(actor.pid,owner.pid);try{if(!actorStopped(await observe(config,actor.pid),actor))stopped=false;}catch{stopped=false;}}
        if(stopped)return;await wait(50);}throw Error('FAULT_OWNER_OR_GUARDIAN_STOP_UNKNOWN');
    },
    recover:async(config,budget)=>{const result=await recoverFaultFixture(context,{caseId:config.fault.caseId,executionId:config.fault.executionId},budget);recovered=true;return result;},
    reduce:async(config,report)=>{
      const raw={};for(const [name,ref]of Object.entries(report.originals))if(ref.path)raw[name]=await privateBytes(join(dirname(config.output),ref.path),name.endsWith('.zip')?24*1024*1024:2*1024*1024);
      const decoded=await bounded(config.pythonExecutable,['-B',join(here,'keychain-fault-archive.py'),'originals',context.platformKey,config.fault.caseId,config.fault.executionId],{timeout:30000,max:1024*1024,env:safeEnvironment()});
      assert.equal(decoded.code,0,'FAULT_ORIGINAL_ARCHIVE_OR_PLIST_REJECTED');const result=reduceFaultOriginals(report,raw,JSON.parse(decoded.stdout)),output=join(dirname(config.output),'reduction.json');
      if(await absent(output))await writeExclusive(output,jsonBytes(result));else assert.deepEqual(JSON.parse(await privateBytes(output)),result,'FAULT_REDUCTION_CHANGED');return result;
    },
    recoveryExists:async config=>!await absent(join(dirname(config.output),'recovery.json')),
    acceptRecordedRecovery:async config=>{
      const result=validateRecordedRecovery(JSON.parse(await privateBytes(join(dirname(config.output),'recovery.json'))),context,config);
      await io.waitStopped(config,BUDGETS.guardianMs);await verifySources(config);assert.ok(await absent(config.keychainPath),'FAULT_PRIVATE_KEYCHAIN_REAPPEARED');
      const snapshot=await bounded(join(config.runDirectory,'mac-keychain-fixture'),['snapshot',join(config.runDirectory,'config.plist')],{timeout:20000,max:1024*1024});
      assert.equal(snapshot.code,0);assert.deepEqual(JSON.parse(snapshot.stdout),result.cleanup.restoredConfiguration);
      const journal=JSON.parse(await privateBytes(join(config.runDirectory,'journal.json')));assert.ok(!journal.workerLaunchPending&&!journal.nativeHelperLaunchPending&&!journal.partitionLaunchPending);
      for(const actor of Object.values(journal.actors))assert.ok(actorStopped(await observe(config,actor.pid),actor),'FAULT_RECORDED_ACTOR_REAPPEARED');
      const groups=new Set(journal.ownedGroups),listing=await bounded('/bin/ps',['-axo','pid=,pgid=,uid='],{timeout:10000,max:1024*1024});assert.equal(listing.code,0);
      for(const line of listing.stdout.trim().split('\n')){assert.match(line.trim(),/^\d+\s+\d+\s+\d+$/);const [,pgid,uid]=line.trim().split(/\s+/).map(Number);assert.ok(!(groups.has(pgid)&&uid===config.uid),'FAULT_OWNED_GROUP_REOCCUPIED');}
      recovered=true;await verifyPackages(config);return result;
    },
    originalMatches:(a,b)=>stable(a)===stable(b),haltAccount:async config=>{
      await mkdir(dirname(halt),{recursive:true,mode:0o700});if(await absent(halt))await writeExclusive(halt,jsonBytes({status:'FAULT_ACCOUNT_BLOCKED',context,caseId:config.fault.caseId,executionId:config.fault.executionId}));
    }};
  return io;
}
