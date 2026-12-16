/** Admission + source binding for a new native scenario, never a release entry. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, readdir, realpath, lstat } from 'node:fs/promises';
import { join, dirname, resolve, relative, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bounded, bindSources, compileHelper, digest, nativeContext, safeEnvironment } from './mac-keychain-compile.mjs';
import { sameIdentity, validatePreparedBuild } from './mac-baseline-ci.mjs';
import { inspectMacPackage, inventory, inventoryHash, hashFile } from './mac-package.mjs';
import { bInputs } from './prepare-macos-baseline.mjs';
import { frozenEnvironment } from '../disabled-macos/admission.mjs';
import { inspectCurrentMac, validateMacPreparation } from '../disabled-macos/package-contract.mjs';
import { stable } from './keychain-fixture-contract.mjs';
import { FIXTURE_SOURCE_FILES } from './keychain-fixture-hooks.mjs';
import { createBusinessGate } from './keychain-business-gate.mjs';
import { faultLayout, validateFaultConfig } from './keychain-fault-contract.mjs';
const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../../..');
const json=async path=>JSON.parse(await readFile(path,'utf8'));
const portable=path=>relative(root,path).split('\\').join('/');
const atomicJson=async(path,value)=>writeFile(path,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
export const SOURCES=FIXTURE_SOURCE_FILES;
export const RECOVERY_TIMEOUT_MS=300000;
function validatePythonProbe(proof,{uid,helperSha256,probeSha256,arch,parentPid}) {
    assert.equal(proof.schemaVersion,1);assert.equal(proof.kind,'M6_NATIVE_PYTHON_IDENTITY_PROBE');assert.equal(proof.status,'PASS_NATIVE_PYTHON_IDENTITY_PROBE');
    for(const image of [proof.launcher,proof.runtime]){assert.equal(resolve(image.path),image.path);assert.match(image.sha256,/^[a-f0-9]{64}$/);}
    assert.equal(proof.keychainAccessed,false);assert.equal(proof.platform,'darwin');assert.equal(proof.machine,arch==='arm64'?'arm64':'x86_64');
    assert.equal(proof.helperSha256,helperSha256);assert.equal(proof.probeSha256,probeSha256);
    assert.equal(proof.observations.length,2);
    const [first,second]=proof.observations;assert.deepEqual(second,first,'PYTHON_PROBE_PROCESS_CHANGED');assert.equal(first.status,'running');
    for(const key of ['pid','ppid','pgid'])assert.ok(Number.isSafeInteger(first[key])&&first[key]>1);
    assert.match(first.start,/^[1-9][0-9]*$/);assert.equal(first.uid,uid);assert.equal(first.executable,proof.runtime.path);
    if(parentPid!==undefined)assert.equal(first.ppid,parentPid,'PYTHON_PROBE_PARENT_CHANGED');return first;
}
export function validatePythonBinding(binding,expected={}) {
  assert.equal(binding?.schemaVersion,1);assert.equal(binding.kind,'M6_PYTHON_LAUNCHER_RUNTIME_BINDING');
  assert.equal(binding.probes.length,2);const witnesses=[];
  for(const [index,proof]of binding.probes.entries()){witnesses.push(validatePythonProbe(proof,expected));
    assert.equal(proof.expectedLauncher,index===0?undefined:binding.launcher.path,'FIXED_PYTHON_PROBE_INVOCATION_CHANGED');
    assert.deepEqual(proof.launcher,binding.launcher);assert.deepEqual(proof.runtime,binding.runtime);
  }
  assert.equal(witnesses[0].ppid,witnesses[1].ppid);assert.notEqual(witnesses[0].pid+':'+witnesses[0].start,witnesses[1].pid+':'+witnesses[1].start,'FIXED_PYTHON_PROBE_NOT_REEXECUTED');
  return binding;
}
export async function discoverPythonIdentity(python,helper,context,io={execute:bounded,readFile,realpath,uid:()=>process.getuid(),pid:()=>process.pid}) {
  const script=join(here,'mac-python-identity.py'),probeSha256=digest(await io.readFile(script));
  assert.equal(digest(await io.readFile(helper.binary)),helper.binarySha256,'PYTHON_PROBE_HELPER_CHANGED');
  const run=async(command,expected)=>{const result=await io.execute(command,['-B',script,helper.binary,helper.binarySha256,...(expected?[expected]:[])],{timeout:15000,max:65536,env:safeEnvironment()});
    assert.equal(result.code,0,'NATIVE_PYTHON_IDENTITY_PROBE_FAILED:'+(result.stderr??'').slice(0,1200));return JSON.parse(result.stdout);};
  const expected={uid:io.uid(),parentPid:io.pid(),helperSha256:helper.binarySha256,probeSha256,arch:context.arch},discovered=await run(python);
  validatePythonProbe(discovered,expected);assert.equal(discovered.expectedLauncher,undefined);
  for(const image of [discovered.launcher,discovered.runtime]){assert.equal(await io.realpath(image.path),image.path);assert.equal(digest(await io.readFile(image.path)),image.sha256,'PYTHON_DISCOVERY_IMAGE_BYTES_CHANGED');}
  const exact=await run(discovered.launcher.path,discovered.launcher.path),binding={schemaVersion:1,kind:'M6_PYTHON_LAUNCHER_RUNTIME_BINDING',
    launcher:discovered.launcher,runtime:discovered.runtime,probes:[discovered,exact]};
  validatePythonBinding(binding,expected);
  for(const image of [binding.launcher,binding.runtime]){assert.equal(await io.realpath(image.path),image.path);assert.equal(digest(await io.readFile(image.path)),image.sha256,'PYTHON_IMAGE_BYTES_CHANGED');}
  assert.equal(digest(await io.readFile(helper.binary)),helper.binarySha256);assert.equal(digest(await io.readFile(script)),probeSha256);
  return binding;
}
const recoveryIo={readFile,lstat,realpath,mkdir,writeFile,execute:bounded,now:()=>performance.now(),uid:()=>process.getuid(),node:()=>process.execPath,
  workspace:()=>process.env.GITHUB_WORKSPACE,server:()=>process.env.GITHUB_SERVER_URL};
export function recoveryLayout(context,scope) {
  if(scope!==undefined){assert.deepEqual(Object.keys(scope).sort(),['caseId','executionId']);return {root,here,...faultLayout(here,context,scope.caseId,scope.executionId)};}
  return {root,here,outputDir:join(here,'evidence/keychain-fixture',context.platformKey),runParent:join(here,'.runtime/keychain-fixture')};
}
export function validateRecoveryBinding(context,environment,config,scope) {
  const layout=recoveryLayout(context,scope),run=environment.runDirectory;
  if(scope!==undefined){validateFaultConfig(config,here);assert.equal(run,layout.run);assert.equal(config.fault.caseId,scope.caseId);assert.equal(config.fault.executionId,scope.executionId);}
  else assert.equal(config.fault,undefined,'NORMAL_RECOVERY_REFUSES_FAULT_CONFIG');
  sameIdentity(environment,context);assert.equal(environment.arch,context.arch);assert.equal(environment.kind,'M6_MAC_KEYCHAIN_FIXTURE_ENVIRONMENT');assert.equal(environment.status,'PASS_NATIVE_IDENTITY');
  assert.equal(typeof run,'string');assert.equal(resolve(run),run);assert.equal(dirname(run),layout.runParent,'RECOVERY_RUN_OUTSIDE_TASK');
  assert.match(basename(run),/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,'RECOVERY_RUN_UUID_REQUIRED');
  sameIdentity(config.context,context);assert.equal(config.context.arch,context.arch);assert.equal(config.runDirectory,run);assert.equal(config.projectRoot,root);
  assert.equal(config.keychainPath,join(run,'private.keychain-db'));assert.equal(config.output,join(layout.outputDir,'fixture.json'));
  const {configSha256ForHooks,...body}=config;assert.match(configSha256ForHooks,/^[a-f0-9]{64}$/);
  assert.equal(digest(stable(body)),configSha256ForHooks,'RECOVERY_CONFIG_DIGEST_CHANGED');assert.equal(environment.configSha256,configSha256ForHooks);
  assert.deepEqual(config.sourceSha256,environment.sourceSha256);assert.equal(environment.helper.binary,join(run,'mac-keychain-fixture'));
  assert.equal(config.helperSha256,environment.helper.binarySha256);assert.match(config.helperSha256,/^[a-f0-9]{64}$/);
  assert.equal(environment.helper.sourceSha256,environment.sourceSha256[portable(join(here,'mac-keychain-fixture.c'))]);
  assert.deepEqual(config.pythonIdentity,environment.pythonIdentity,'RECOVERY_PYTHON_IDENTITY_BINDING_CHANGED');
  validatePythonBinding(config.pythonIdentity,{uid:config.uid,helperSha256:config.helperSha256,
    probeSha256:config.sourceSha256[portable(join(here,'mac-python-identity.py'))],arch:context.arch});
  assert.equal(config.pythonExecutable,config.pythonIdentity.launcher.path);
  for(const name of SOURCES)assert.match(environment.sourceSha256[portable(join(here,name))]??'',/^[a-f0-9]{64}$/,'RECOVERY_SOURCE_MISSING:'+name);
  for(const [name,hash]of Object.entries(environment.sourceSha256)) {
    assert.ok(name&&!name.startsWith('/')&&!name.includes('\\')&&!name.includes(':')&&!name.includes('\0')&&name.split('/').every(x=>x&&x!=='.'&&x!=='..'),'RECOVERY_SOURCE_PATH');
    assert.match(hash,/^[a-f0-9]{64}$/);
  }
  return {layout,run,configPath:join(run,'config.json'),helper:join(run,'mac-keychain-fixture')};
}
export function fixedRecoveryInvocation(config,remainingMs) {
  assert.ok(Number.isFinite(remainingMs)&&remainingMs>0&&remainingMs<=RECOVERY_TIMEOUT_MS,'RECOVERY_DEADLINE_EXCEEDED');
  return {command:config.pythonExecutable,args:['-B',join(here,'mac-keychain-lease.py'),'recover',join(config.runDirectory,'config.json')],timeout:remainingMs};
}
/** Test adapters replace I/O only; the CLI accepts no target/path/command override. */
export async function recoverFixture(context,io=recoveryIo) {
  return runRecovery(context,io,undefined,RECOVERY_TIMEOUT_MS);
}
/** Internal fixed case/UUID scope; no CLI path, PID or command override. */
export async function recoverFaultFixture(context,scope,remainingMs=RECOVERY_TIMEOUT_MS,io=recoveryIo) {
  assert.ok(scope&&typeof scope==='object','FAULT_RECOVERY_SCOPE_REQUIRED');
  assert.ok(Number.isFinite(remainingMs)&&remainingMs>2000&&remainingMs<=RECOVERY_TIMEOUT_MS,'FAULT_RECOVERY_BUDGET');
  recoveryLayout(context,scope);return runRecovery(context,io,scope,remainingMs);
}
async function runRecovery(context,io,scope,budgetMs) {
  assert.ok(['darwin-x64','darwin-arm64'].includes(context.platformKey));
  const layout=recoveryLayout(context,scope),output=join(layout.outputDir,'recovery.json'),environmentPath=join(layout.outputDir,'environment.json');
  const totalDeadline=io.now()+budgetMs,deadline=totalDeadline-2000,report={schemaVersion:1,kind:'M6_MAC_KEYCHAIN_INDEPENDENT_RECOVERY',...context,
    status:'FAIL_CLEANUP_UNKNOWN',totalTimeoutMs:budgetMs,recoveryInvoked:false,fixtureStatusModified:false};
  const remaining=()=>{const value=Math.floor(deadline-io.now());assert.ok(value>0,'RECOVERY_DEADLINE_EXCEEDED');return value;};
  const timed=async promise=>{let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('RECOVERY_DEADLINE_EXCEEDED')),remaining());})]);}finally{clearTimeout(timer);}};
  const ordinary=async(path,privateFile=false)=>{const info=await timed(io.lstat(path));assert.ok(info.isFile()&&!info.isSymbolicLink()&&info.nlink===1,'RECOVERY_REGULAR_FILE_REQUIRED');
    assert.equal(await timed(io.realpath(path)),path);if(privateFile){assert.equal(info.uid,io.uid());assert.equal(info.mode&0o077,0);}return info;};
  const bytes=async(path,privateFile=false)=>{const info=await ordinary(path,privateFile);assert.ok(info.size<=8*1024*1024,'RECOVERY_FILE_LIMIT');return timed(io.readFile(path));};
  const record=async(path,privateFile=false)=>JSON.parse(await bytes(path,privateFile));
  const command=async(executable,args,maxMs=30000)=>{const result=await timed(io.execute(executable,args,{cwd:root,timeout:Math.min(remaining(),maxMs),max:1024*1024,env:safeEnvironment()}));
    assert.equal(result.code,0,'RECOVERY_COMMAND_FAILED');return result.stdout;};
  const checkCleanup=(cleanup,original)=>{assert.equal(cleanup.restoreVerified,true);assert.equal(cleanup.privateKeychainDeletionVerified,true);assert.equal(cleanup.allOwnedActorsStopped,true);
    assert.ok(!cleanup.error,'RECOVERY_PREVIOUS_CLEANUP_FAILED');assert.deepEqual(cleanup.restoredConfiguration,original);};
  await timed(io.mkdir(layout.outputDir,{recursive:true}));assert.equal(await timed(io.realpath(layout.outputDir)),layout.outputDir);
  // A separate exclusive report: never rewrite fixture.json, including a prior FAIL.
  await timed(io.writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600}));
  try {
    assert.equal(io.server(),'https://github.com');assert.equal(await timed(io.realpath(io.workspace())),root,'RECOVERY_GITHUB_WORKSPACE_CHANGED');
    try {await timed(io.lstat(environmentPath));}catch(error){if(error.code!=='ENOENT')throw error;
      report.status='NOT_REQUIRED';report.reason='ENVIRONMENT_NOT_FOUND_BEFORE_LEASE_PREPARATION';report.leasePreparationEntered=false;return report;}
    const environment=await record(environmentPath,true);sameIdentity(environment,context);
    // Validate the fixed UUID location before reading anything selected by environment.
    const run=environment.runDirectory;assert.equal(typeof run,'string');assert.equal(resolve(run),run);assert.equal(dirname(run),layout.runParent);
    assert.match(basename(run),/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.equal(await timed(io.realpath(layout.runParent)),layout.runParent);assert.equal(await timed(io.realpath(run)),run);
    const runInfo=await timed(io.lstat(run));assert.ok(runInfo.isDirectory()&&!runInfo.isSymbolicLink());assert.equal(runInfo.uid,io.uid());assert.equal(runInfo.mode&0o077,0);
    const config=await record(join(run,'config.json'),true),binding=validateRecoveryBinding(context,environment,config,scope);
    assert.equal(config.uid,io.uid());assert.equal(config.nodeExecutable,await timed(io.realpath(io.node())));
    for(const image of [config.pythonIdentity.launcher,config.pythonIdentity.runtime]) {
      assert.equal(await timed(io.realpath(image.path)),image.path);assert.equal(digest(await bytes(image.path)),image.sha256,'RECOVERY_PYTHON_IMAGE_BYTES_CHANGED');}
    const sourceBytes={};assert.equal((await command('git',['rev-parse','HEAD'])).trim(),context.sourceCommit);
    for(const [name,hash]of Object.entries(environment.sourceSha256)) {
      const path=join(root,name),data=await bytes(path);assert.equal(digest(data),hash,'RECOVERY_SOURCE_HASH_CHANGED:'+name);sourceBytes[name]=hash;
      const actual=(await command('git',['hash-object','--no-filters',path])).trim(),committed=(await command('git',['rev-parse',context.sourceCommit+':'+name])).trim();
      assert.match(committed,/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);assert.equal(actual,committed,'RECOVERY_SOURCE_NOT_CURRENT_GIT:'+name);
    }
    const environmentHash=digest(await bytes(environmentPath,true)),configHash=digest(await bytes(binding.configPath,true));
    const helperInfo=await ordinary(binding.helper);assert.equal(helperInfo.uid,config.uid);assert.equal(helperInfo.mode&0o022,0);
    assert.equal(digest(await bytes(binding.helper)),config.helperSha256,'RECOVERY_HELPER_CHANGED');
    let journal;try{journal=await record(join(run,'journal.json'),true);}catch(error){if(error.code==='ENOENT')throw Error('RECOVERY_JOURNAL_MISSING_UNKNOWN');throw error;}
    const original=await record(join(run,'original.json'),true);assert.deepEqual(journal.original,original);
    const owner=journal.owner;assert.ok(Number.isSafeInteger(owner.pid)&&owner.pid>1);assert.match(owner.start,/^[1-9][0-9]*$/);assert.equal(owner.uid,config.uid);assert.equal(owner.executable,config.pythonIdentity.runtime.path);
    const observe=async actor=>{const value=JSON.parse(await command(binding.helper,['process',String(actor.pid)],10000));assert.equal(value.pid,actor.pid);
      assert.ok(['running','absent'].includes(value.status));if(value.status==='running')assert.match(value.start,/^[1-9][0-9]*$/);return value;};
    report.ownerObservation=await observe(owner);
    assert.ok(report.ownerObservation.status==='absent'||report.ownerObservation.start!==owner.start,'REFUSE_RECOVERY_WHILE_OWNER_RUNNING');
    const guardian=journal.guardian;assert.ok(guardian&&Number.isSafeInteger(guardian.pid)&&guardian.pid>1);
    assert.match(guardian.start,/^[1-9][0-9]*$/);assert.equal(guardian.uid,config.uid);assert.equal(guardian.executable,config.pythonIdentity.runtime.path);
    report.guardianObservation=await observe(guardian);
    assert.ok(report.guardianObservation.status==='absent'||report.guardianObservation.start!==guardian.start,'REFUSE_RECOVERY_WHILE_GUARDIAN_RUNNING');
    try{checkCleanup(await record(join(run,'cleanup.json'),true),original);}catch(error){if(error.code!=='ENOENT')throw Error('RECOVERY_PREVIOUS_CLEANUP_FAILED');}
    report.runDirectory=run;report.environmentSha256=environmentHash;report.configSha256=environment.configSha256;report.helperSha256=config.helperSha256;report.sourceSha256=sourceBytes;
    const invocation=fixedRecoveryInvocation(config,remaining());report.recoveryInvoked=true;
    const result=await timed(io.execute(invocation.command,invocation.args,{cwd:root,timeout:invocation.timeout,max:65536,env:safeEnvironment()}));
    report.command={exitCode:result.code,timeoutMs:invocation.timeout};
    if(result.code!==0){
      let reason;
      try { reason=JSON.parse(result.stdout).error; } catch { /* Non-JSON diagnostics are not safe to publish. */ }
      if(typeof reason==='string' && /^[A-Z][A-Z0-9_]{2,72}$/.test(reason)) report.command.reason=reason;
      throw Error('FIXED_PYTHON_RECOVERY_FAILED:'+(report.command.reason??'UNKNOWN'));
    }
    const cleanup=await record(join(run,'cleanup.json'),true);checkCleanup(cleanup,original);journal=await record(join(run,'journal.json'),true);
    assert.ok(!journal.workerLaunchPending&&!journal.nativeHelperLaunchPending&&!journal.partitionLaunchPending,'RECOVERY_UNREGISTERED_ACTOR_UNKNOWN');
    assert.deepEqual(journal.original,original);assert.ok(journal.actors&&typeof journal.actors==='object'&&!Array.isArray(journal.actors));assert.ok(Array.isArray(journal.ownedGroups));
    const actors=Object.values(journal.actors);assert.ok(actors.length<=4096);report.actorObservations=[];
    for(const actor of actors){assert.ok(Number.isSafeInteger(actor.pid)&&actor.pid>1);assert.match(actor.start,/^[1-9][0-9]*$/);assert.equal(actor.uid,config.uid);
      const observed=await observe(actor);assert.ok(observed.status==='absent'||observed.start!==actor.start,'RECOVERY_OWNED_ACTOR_STILL_RUNNING');
      report.actorObservations.push({pid:actor.pid,start:actor.start,observation:observed});}
    const groups=new Set(journal.ownedGroups??[]);for(const group of groups)assert.ok(Number.isSafeInteger(group)&&group>1);
    const listing=await command('/bin/ps',['-axo','pid=,pgid=,uid='],10000);assert.ok(listing.trim(),'RECOVERY_GROUP_OBSERVATION_EMPTY');
    report.ownedGroupObservation={groups:[...groups].sort((a,b)=>a-b),matchingActors:[],completeListingParsed:false,listingSha256:digest(listing)};
    for(const line of listing.trim().split('\n').filter(Boolean)){assert.match(line.trim(),/^\d+\s+\d+\s+\d+$/);const [pid,pgid,uid]=line.trim().split(/\s+/).map(Number);
      assert.ok(!(groups.has(pgid)&&uid===config.uid),'RECOVERY_PRIVATE_GROUP_STILL_OCCUPIED:'+pid);}
    report.ownedGroupObservation.completeListingParsed=true;
    const restored=JSON.parse(await command(binding.helper,['snapshot',join(run,'config.plist')],20000));assert.deepEqual(restored,original,'RECOVERY_ORIGINAL_CONFIGURATION_NOT_RESTORED');
    assert.deepEqual(journal.guardian,guardian,'RECOVERY_GUARDIAN_IDENTITY_CHANGED');
    report.guardianFinalObservation=await observe(guardian);
    assert.ok(report.guardianFinalObservation.status==='absent'||report.guardianFinalObservation.start!==guardian.start,'RECOVERY_GUARDIAN_STILL_RUNNING');
    try{await timed(io.lstat(config.keychainPath));throw Error('RECOVERY_PRIVATE_KEYCHAIN_STILL_PRESENT');}catch(error){if(error.code!=='ENOENT')throw error;}
    assert.equal(digest(await bytes(environmentPath,true)),environmentHash);assert.equal(digest(await bytes(binding.configPath,true)),configHash);
    assert.equal(digest(await bytes(binding.helper)),config.helperSha256);for(const [name,hash]of Object.entries(sourceBytes))assert.equal(digest(await bytes(join(root,name))),hash);
    for(const image of [config.pythonIdentity.launcher,config.pythonIdentity.runtime])assert.equal(digest(await bytes(image.path)),image.sha256,'RECOVERY_PYTHON_IMAGE_CHANGED_DURING_RECOVERY');
    report.cleanup=cleanup;report.originalConfigurationVerified=true;report.privateKeychainAbsenceVerified=true;report.ownedActorsStoppedVerified=true;report.guardianStoppedVerified=true;
    report.status='PASS_INDEPENDENT_KEYCHAIN_RECOVERY';return report;
  }catch(error){report.error=String(error.message).slice(0,2000);report.status='FAIL_CLEANUP_UNKNOWN';throw error;}
  finally{let timer;try{await Promise.race([io.writeFile(output,JSON.stringify(report,null,2)+'\n',{mode:0o600}),
    new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('RECOVERY_REPORT_WRITE_DEADLINE')),Math.max(1,totalDeadline-io.now()));})]);}finally{clearTimeout(timer);}}
}
export async function inspectInstalledCopies(python=process.env.PRODUCT_PYTHON??'python3',execute=bounded) {
  // Reuse the M4-format byte/symlink/execute-bit and read-only verifier as a library.
  // Its CLI writes an exclusive D-owned evidence file; this fixed call writes only stdout.
  const result=await execute(python,['-B','-c','import json,runpy,sys; print(json.dumps(runpy.run_path(sys.argv[1])["inspect"]()))',
    join(here,'../disabled-macos/installed-inventory.py')],{cwd:root,timeout:180000,max:1024*1024,env:safeEnvironment()});
  assert.equal(result.code,0,'M4_INSTALLED_COPY_INSPECTION_FAILED:'+String(result.stderr??'').slice(-2000));
  return JSON.parse(result.stdout);
}
export function verifyM4InstalledCopies(observed,context,selection,installation,matrix) {
  sameIdentity(observed,context);assert.equal(observed.kind,'M6_MAC_DISABLED_INSTALLED_B_INVENTORY','M4_INSTALLED_COPY_SCHEMA_REQUIRED');
  assert.deepEqual(Object.keys(observed.copies).sort(),['dmg','zip']);
  assert.match(selection.inventorySha256,/^[a-f0-9]{64}$/);assert.equal(selection.inventorySha256,installation.sourceInventorySha256,'M4_SELECTION_SOURCE_INVENTORY_CHANGED');
  const result={schema:'m4/installation/run-macos.py:inventory_hash',sourceSha256:installation.sourceInventorySha256,copies:{}};
  for(const [kind,phase]of [['dmg','product'],['zip','shared']]) {
    const value=observed.copies[kind],saved=installation.installed[kind];
    assert.match(value.inventorySha256,/^[a-f0-9]{64}$/);assert.equal(value.inventorySha256,saved.inventorySha256,'M4_'+kind.toUpperCase()+'_SAVED_INVENTORY_CHANGED');
    assert.equal(value.inventorySha256,selection.inventorySha256,'M4_'+kind.toUpperCase()+'_SOURCE_BYTES_OR_LINKS_CHANGED');
    assert.equal(value.executable,resolve(root,matrix[phase]),'M4_'+kind.toUpperCase()+'_EXECUTABLE_CHANGED');
    assert.equal(value.executable,join(value.bundle,'Contents/MacOS/MultiZen'),'M4_'+kind.toUpperCase()+'_BUNDLE_PATH_CHANGED');
    assert.equal(value.readonly,true,'M4_'+kind.toUpperCase()+'_READONLY_CHANGED');assert.ok(Number.isSafeInteger(value.entries)&&value.entries>0);
    assert.equal(value.entries,installation.sourceInventoryEntries,'M4_'+kind.toUpperCase()+'_INVENTORY_ENTRIES_CHANGED');
    result.copies[kind]={sha256:value.inventorySha256,entries:value.entries,readonly:true};
  }
  assert.equal(observed.copies.dmg.executable,resolve(root,selection.executable),'M4_SELECTED_DMG_EXECUTABLE_CHANGED');return result;
}
export function verifyM6BPackageEquivalence(source,installed) {
  for(const field of ['appAsarSha256','executableSha256','bundleInventorySha256']) {
    assert.match(source[field],/^[a-f0-9]{64}$/,'SOURCE_B_MISSING_'+field);assert.match(installed[field],/^[a-f0-9]{64}$/,'INSTALLED_B_MISSING_'+field);
    assert.equal(source[field],installed[field],'M6_SOURCE_B_VS_INSTALLED_B_'+field+'_CHANGED');
  }
  return {schema:'m6/compatibility/posix/mac-package.mjs:inventoryHash',sourceB:source.bundleInventorySha256,installedB:installed.bundleInventorySha256};
}
export async function admissionStage(state,name,work,persist=async()=>{}) {
  const row={name,status:'RUNNING'};state.steps.push(row);state.currentStage=name;await persist(state);
  try {const result=await work();row.status='PASS';return result;}
  catch(error){const failure=error instanceof Error?error:Error(String(error));row.status='FAIL';row.error=String(failure.message).slice(0,2000);failure.admissionStage=name;
    failure.message='KEYCHAIN_ADMISSION['+name+']: '+failure.message;throw failure;}
  finally{await persist(state);}
}
export async function freezeFixtureEntry(context,report,persist,freeze=bindSources) {
  report.phase='freeze-fixture-entry-sources';await persist(report);
  const names=SOURCES.map(name=>portable(join(here,name))),sourceSha256=await freeze(names,context);
  assert.deepEqual(Object.keys(sourceSha256).sort(),[...names].sort(),'EARLY_FIXTURE_SOURCE_SET_CHANGED');
  for(const hash of Object.values(sourceSha256))assert.match(hash,/^[a-f0-9]{64}$/);
  report.sourceSha256=sourceSha256;report.sourceScope='Own fixture entry/helpers bound to current Git before admission; A/M4/D inputs are not yet admitted';
  report.phase='admission';await persist(report);return sourceSha256;
}
export function requireUnchangedEarlySources(earlySources,completeSources) {
  for(const [name,hash]of Object.entries(earlySources))assert.equal(completeSources[name],hash,'FIXTURE_SOURCE_CHANGED_DURING_ADMISSION:'+name);
}
async function admission(context,run,persist) {
  if (process.env.FROZEN_ATTEMPT) {
    const {admitFrozenPackages} = await import('./keychain-frozen.mjs');
    return admitFrozenPackages(context);
  }
  const diagnostics={steps:[],inventoryBindings:{}},step=(name,work)=>admissionStage(diagnostics,name,work,persist);
  const prep=join(here,'evidence/ci',context.platformKey),candidatePath=join(root,'scripts/xray-cross-platform/evidence/m4/product-ci',context.platformKey,'candidate.json');
  const {aenv,gate,build}=await step('genuine-A-preparation-receipts',async()=>{
    const aenv=await json(join(prep,'environment.json')),gate=await json(join(prep,'gate.json')),build=await json(join(prep,'baseline-build.json'));
    sameIdentity(aenv,context);sameIdentity(gate,context);assert.equal(gate.status,'PASS_GENUINE_MAC_BASELINE_PREPARATION','A_PREPARATION_GATE_NOT_PASS');
    validatePreparedBuild(build,context);assert.equal(await hashFile(join(prep,'baseline-build.json')),gate.baselineBuildSha256,'A_PREPARATION_RECEIPT_HASH_CHANGED');return {aenv,gate,build};});
  const candidate=await step('candidate-B-preparation-binding',async()=>{const value=await json(candidatePath);
    assert.equal(value.sourceCommit,context.sourceCommit,'B_CANDIDATE_SOURCE_CHANGED');assert.equal(value.platformKey,context.platformKey,'B_CANDIDATE_PLATFORM_CHANGED');
    assert.equal(await hashFile(candidatePath),build.candidateB.receiptSha256,'B_CANDIDATE_RECEIPT_HASH_CHANGED');
    assert.deepEqual(await bInputs(value),build.candidateB.files,'B_CANDIDATE_PREPARED_FILES_CHANGED');return value;});
  const a=await step('genuine-A-complete-package',async()=>{const desktop=join(build.staging.value.sourceDirectory,'apps/desktop');
    assert.deepEqual(await json(build.staging.marker),build.staging.value,'A_STAGING_OWNER_CHANGED');const actual=await inspectMacPackage(build.app,desktop,process.arch);
    assert.deepEqual(actual.evidence,build.package,'A_COMPLETE_PACKAGE_CHANGED');return actual;});
  const {environment,selection,values}=await step('same-job-M4-and-D-environment',()=>frozenEnvironment(context));
  const copies=await step('installed-B-M4-inventory-and-permissions',async()=>{
    diagnostics.inventoryBindings.expectedM4={schema:'m4/installation/run-macos.py:inventory_hash',sourceSha256:values.installation.sourceInventorySha256,
      entries:values.installation.sourceInventoryEntries,dmg:values.installation.installed.dmg.inventorySha256,zip:values.installation.installed.zip.inventorySha256};
    const value=await inspectInstalledCopies();
    diagnostics.inventoryBindings.m4=verifyM4InstalledCopies(value,context,selection,values.installation,values.matrix);return value;});
  const installedB=await step('installed-B-M6-package-and-signatures',async()=>{const value=await inspectCurrentMac(copies.copies.dmg.executable,run);
    assert.equal(value.bundle,copies.copies.dmg.bundle,'INSTALLED_B_OBSERVED_BUNDLE_CHANGED');
    for(const file of value.files)if(file.type!=='symlink')assert.equal((await lstat(join(value.bundle,file.path))).mode&0o222,0,'INSTALLED_B_NOT_READ_ONLY:'+file.path);
    diagnostics.inventoryBindings.m6={schema:'m6/compatibility/posix/mac-package.mjs:inventoryHash',installedB:value.evidence.bundleInventorySha256};return value;});
  const dp=join(here,'../disabled-macos/evidence',context.platformKey,'preparation.json');
  const dprep=await step('disabled-D-receipt-and-original-B-snapshot',async()=>{const value=await json(dp);sameIdentity(value,context);
    assert.equal(value.status,'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION','D_PREPARATION_NOT_PASS');
    validateMacPreparation({source:value.source,basePackage:value.baseBinding.package,disabledPackage:value.package,...value.validation});
    diagnostics.inventoryBindings.m6.preparedInstalledB=value.baseBinding.package.bundleInventorySha256;
    assert.deepEqual(installedB.evidence,value.baseBinding.package,'M6_INSTALLED_B_CHANGED_SINCE_D_PREPARATION');return value;});
  const d=await step('disabled-D-complete-package-and-signatures',async()=>{const value=await inspectCurrentMac(dprep.app,run);
    assert.deepEqual(value.evidence,dprep.package,'D_COMPLETE_PACKAGE_CHANGED_SINCE_PREPARATION');return value;});
  const sourceB=await step('source-B-versus-installed-B-full-package',async()=>{const value=await inspectCurrentMac(resolve(root,candidate.executable),run);
    Object.assign(diagnostics.inventoryBindings.m6,verifyM6BPackageEquivalence(value.evidence,installedB.evidence));return value;});
  const bundles=[{role:'A',bundle:build.app,executable:a.executable},{role:'B',bundle:sourceB.bundle,executable:sourceB.executable,aliasBundle:installedB.bundle},
    {role:'D',bundle:dprep.app,executable:d.executable}];
  await step('freeze-complete-selected-bundles',async()=>{const expected={A:a.evidence,B:sourceB.evidence,D:d.evidence};
    for(const row of bundles){assert.equal(await realpath(row.bundle),row.bundle,'BUNDLE_ALIAS:'+row.role);row.inventorySha256=inventoryHash(await inventory(row.bundle,process.arch));
      assert.equal(row.inventorySha256,expected[row.role].bundleInventorySha256,'BUNDLE_CHANGED_DURING_ADMISSION:'+row.role);}});
  return {bundles,diagnostics,priorSources:{...aenv.sourceSha256,...environment.sourceSha256},receiptSha256:{a:await hashFile(join(prep,'baseline-build.json')),aGate:await hashFile(join(prep,'gate.json')),b:await hashFile(candidatePath),d:await hashFile(dp)}};
}
export function plistFailureDiagnostic(result) {
  const last=String(result.stderr??'').trim().split(/\r?\n/).at(-1)??'',kind=/^(TypeError|ValueError|OverflowError|OSError):/.exec(last)?.[1]??'UnknownError';
  return {operation:'serialize-bound-config-plist',exitCode:result.code,errorClass:kind,
    diagnostic:last==="TypeError: unsupported type: <class 'NoneType'>"?last:'Fixed config-to-plist command failed; raw output omitted'};
}
export async function postAdmissionStage(report,name,work,persist) {
  report.phase=name;const row={name,status:'RUNNING'};(report.postAdmissionSteps??=[]).push(row);await persist(report);
  try{const result=await work();row.status='PASS';return result;}
  catch(error){row.status='FAIL';report.postAdmissionFailureStage=name;row.errorClass=error.name;
    if(error.safeDiagnostic)row.diagnostic=error.safeDiagnostic;throw error;}
  finally{await persist(report);}
}
export async function prepareFixtureDirectory(mode,context,{verify,make=mkdir,list=readdir}={}) {
  assert.ok(['gate','business'].includes(mode));let businessPrerequisites;
  if(mode==='business') {
    const admission=await import('./keychain-business-admission.mjs');
    businessPrerequisites=admission.admissionBinding(await (verify??admission.verifyBusinessAdmission)(context));
  }
  const outputDir=join(here,'evidence/keychain-fixture',context.platformKey);
  await make(outputDir,{recursive:true});assert.deepEqual(await list(outputDir),[],'FRESH_FIXTURE_EVIDENCE_REQUIRED');
  return {outputDir,businessPrerequisites};
}
export async function main(mode) {
  assert.ok(['gate','business','recover','business-gate'].includes(mode));const context={...nativeContext(),arch:process.arch};
  if(mode==='recover')return recoverFixture(context);
  if(mode==='business-gate')return createBusinessGate(context);
  const {outputDir,businessPrerequisites}=await prepareFixtureDirectory(mode,context);
  const output=join(outputDir,'fixture.json'),run=join(here,'.runtime/keychain-fixture',randomUUID());await mkdir(dirname(run),{recursive:true});await mkdir(run,{mode:0o700});
  const early={schemaVersion:1,kind:'M6_MAC_PREPROVISIONED_KEYCHAIN_FIXTURE',...context,status:'ADMITTING',nativeFixtureExecuted:false};
  await atomicJson(output,early);
  try {
    const ownSources=await freezeFixtureEntry(context,early,value=>writeFile(output,JSON.stringify(value,null,2)+'\n'));
    const compile=await json(join(here,'evidence/keychain-compile',context.platformKey,'compile.json'));sameIdentity(compile,context);
    assert.equal(compile.status,'PASS_NATIVE_KEYCHAIN_COMPILE_INSPECT_ONLY');
    for(const [name,hash]of Object.entries(compile.sourceSha256))assert.equal(await hashFile(join(root,name)),hash,'EARLY_COMPILE_SOURCE_CHANGED');
    const persist=value=>writeFile(output,JSON.stringify(value,null,2)+'\n'),post=(name,work)=>postAdmissionStage(early,name,work,persist);
    const prepared=await admission(context,run,async diagnostics=>{early.admission=structuredClone(diagnostics);await persist(early);}),
      names=[...Object.keys(prepared.priorSources),...SOURCES.map(x=>portable(join(here,x)))];
    const sourceSha256=await post('freeze-admitted-sources',async()=>{const value=await bindSources(names,context);requireUnchangedEarlySources(ownSources,value);
      for(const [name,hash]of Object.entries(prepared.priorSources))assert.equal(value[name],hash,'ADMITTED_SOURCE_CHANGED:'+name);return value;});
    const helper=await post('compile-admitted-fixture-helper',()=>compileHelper(run)),
      pythonIdentity=await post('bind-native-python-images',()=>discoverPythonIdentity(process.env.PRODUCT_PYTHON??'python3',helper,context)),pythonExecutable=pythonIdentity.launcher.path;
    const body={schemaVersion:1,runDirectory:run,projectRoot:root,keychainPath:join(run,'private.keychain-db'),label:'m6-keychain-'+randomUUID(),
      uid:process.getuid(),nodeExecutable:await realpath(process.execPath),pythonExecutable,pythonIdentity,context,sourceSha256,bundles:prepared.bundles,receiptSha256:prepared.receiptSha256,
      ...(businessPrerequisites?{businessPrerequisites}:{}),
      ...(prepared.frozenProducer ? {frozenProducer:prepared.frozenProducer} : {}),
      helperSha256:helper.binarySha256,output,roundtripOutput:join(here,'evidence/keychain-roundtrip',context.platformKey,'roundtrip.json'),
      disabledOutput:join(here,'../disabled-macos/evidence',context.platformKey,'runtime.json')};
    const config={...body,configSha256ForHooks:digest(stable(body))},configPath=join(run,'config.json');await post('write-bound-config-json',()=>atomicJson(configPath,config));
    await post('serialize-bound-config-plist',async()=>{const plist=await bounded(pythonExecutable,['-B','-c','import json,plistlib,os,sys; p=sys.argv[1]; v=json.load(open(p,encoding="utf-8")); f=os.open(sys.argv[2],os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600); s=os.fdopen(f,"wb"); plistlib.dump(v,s); s.flush(); os.fsync(s.fileno()); s.close()',configPath,join(run,'config.plist')],{max:65536,timeout:30000});
      if(plist.code!==0)throw Object.assign(Error('CONFIG_PLIST_SERIALIZATION_FAILED'),{safeDiagnostic:plistFailureDiagnostic(plist)});});
    await post('write-frozen-fixture-environment',()=>atomicJson(join(outputDir,'environment.json'),{schemaVersion:1,kind:'M6_MAC_KEYCHAIN_FIXTURE_ENVIRONMENT',status:'PASS_NATIVE_IDENTITY',...context,sourceSha256,
      receiptSha256:prepared.receiptSha256,helper,pythonIdentity,configSha256:config.configSha256ForHooks,runDirectory:run,admission:prepared.diagnostics,nativeFixtureExecuted:false}));
    if(mode==='business')await post('recheck-business-prerequisites-before-lease',async()=>{
      const admission=await import('./keychain-business-admission.mjs');
      assert.deepEqual(admission.admissionBinding(await admission.verifyBusinessAdmission(context)),businessPrerequisites,'K3_PREREQUISITES_CHANGED_BEFORE_LEASE');
    });
    early.phase='execute-native-fixture';await persist(early);
    // Output is deliberately bounded and contains no password, Keychain, userData or raw PTY stream.
    const execution=await bounded(pythonExecutable,['-B',join(here,'mac-keychain-lease.py'),'execute',configPath,mode],{timeout:55*60*1000,max:65536,env:safeEnvironment()});
    for(const row of prepared.bundles)assert.equal(inventoryHash(await inventory(row.bundle,process.arch)),row.inventorySha256,'PACKAGE_CHANGED_DURING_FIXTURE');
    assert.equal(execution.code,0,'NATIVE_FIXTURE_FAILED');
    const report=await json(output);assert.ok(report.status.startsWith('PASS_PREPROVISIONED_NATIVE_KEYCHAIN_'));console.log(JSON.stringify({status:report.status,...context}));
  }catch(error){const report=await json(output);report.status='FAIL';report.entryError=String(error.message).slice(0,2000);if(error.admissionStage)report.admissionFailureStage=error.admissionStage;
    await writeFile(output,JSON.stringify(report,null,2)+'\n');throw error;}
}
// Admission imports the recovery exports from this module. Complete module
// evaluation before awaiting its dynamic import; top-level await deadlocks the
// direct business entry. The rejection handler still preserves a failing exit.
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main(process.argv[2]).catch(error=>{
  console.error(JSON.stringify({status:'FAIL',error:String(error.message).slice(0,1000)}));process.exitCode=1;
});
