/** Recovery I/O is simulated: no process, Keychain or filesystem mutation occurs. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, relative, resolve } from 'node:path';
import { recoverFixture, recoveryLayout, SOURCES, RECOVERY_TIMEOUT_MS, fixedRecoveryInvocation,
  inspectInstalledCopies,verifyM4InstalledCopies,verifyM6BPackageEquivalence,admissionStage,freezeFixtureEntry,requireUnchangedEarlySources,
  validatePythonBinding,discoverPythonIdentity,postAdmissionStage,plistFailureDiagnostic } from './keychain-fixture-ci.mjs';
import {recoverFaultFixture,validateRecoveryBinding} from './keychain-fixture-ci.mjs';
import {caseSpec,FAULT_SCENARIO,BUDGETS} from './keychain-fault-contract.mjs';
import { digest } from './mac-keychain-compile.mjs';
import { stable } from './keychain-fixture-contract.mjs';

test('post-admission failures preserve the exact phase and only bounded non-secret diagnostics',async()=>{
  const report={status:'ADMITTING',phase:'admission'},snapshots=[];
  const native={code:1,stderr:'Traceback with /private/config/path and synthetic secret\nTypeError: unsupported type: <class \'NoneType\'>\n'};
  const safe=plistFailureDiagnostic(native);
  await assert.rejects(postAdmissionStage(report,'serialize-bound-config-plist',async()=>{
    throw Object.assign(Error('CONFIG_PLIST_SERIALIZATION_FAILED'),{safeDiagnostic:safe});
  },async value=>snapshots.push(structuredClone(value))),/CONFIG_PLIST_SERIALIZATION_FAILED/);
  assert.equal(report.phase,'serialize-bound-config-plist');assert.equal(report.postAdmissionFailureStage,report.phase);
  assert.equal(snapshots[0].postAdmissionSteps[0].status,'RUNNING');assert.equal(report.postAdmissionSteps[0].status,'FAIL');
  assert.equal(safe.exitCode,1);assert.equal(safe.errorClass,'TypeError');assert.ok(!JSON.stringify(report).includes('/private/config/path'));
  const unknown=plistFailureDiagnostic({code:2,stderr:'ValueError: secret='+('s'.repeat(100000))});
  assert.equal(unknown.errorClass,'ValueError');assert.ok(JSON.stringify(unknown).length<250);assert.ok(!unknown.diagnostic.includes('secret='));
});

function harness(scope) {
  const context={sourceCommit:'a'.repeat(64),platformKey:'darwin-x64',runId:'123',runAttempt:'1',arch:'x64'},layout=recoveryLayout(context,scope);
  const run=layout.run??join(layout.runParent,'123e4567-e89b-42d3-a456-426614174000'),files=new Map(),dirs=new Set([layout.root,layout.outputDir,layout.runParent,run]);
  const paths={environment:join(layout.outputDir,'environment.json'),recovery:join(layout.outputDir,'recovery.json'),fixture:join(layout.outputDir,'fixture.json'),
    config:join(run,'config.json'),journal:join(run,'journal.json'),cleanup:join(run,'cleanup.json'),original:join(run,'original.json'),
    helper:join(run,'mac-keychain-fixture'),keychain:join(run,'private.keychain-db'),python:join(layout.root,'native-python'),pythonRuntime:join(layout.root,'native-python-actual-image'),node:join(layout.root,'native-node')};
  const put=(path,value)=>files.set(path,Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value))),get=path=>JSON.parse(files.get(path));
  const sources={};for(const name of SOURCES){const path=join(layout.here,name),portable=relative(layout.root,path).split('\\').join('/');put(path,Buffer.from('bound-source:'+name));sources[portable]=digest(files.get(path));}
  put(paths.helper,Buffer.from('exact native helper'));put(paths.python,Buffer.from('python'));put(paths.pythonRuntime,Buffer.from('actual Python image'));put(paths.node,Buffer.from('node'));
  const launcher={path:paths.python,sha256:digest(files.get(paths.python))},runtime={path:paths.pythonRuntime,sha256:digest(files.get(paths.pythonRuntime))};
  const proof=pid=>{const actor={status:'running',pid,ppid:900,pgid:900,uid:501,start:String(pid*10),executable:paths.pythonRuntime};
    return {schemaVersion:1,kind:'M6_NATIVE_PYTHON_IDENTITY_PROBE',status:'PASS_NATIVE_PYTHON_IDENTITY_PROBE',launcher,runtime,observations:[actor,{...actor}],
      helperSha256:digest(files.get(paths.helper)),probeSha256:sources[relative(layout.root,join(layout.here,'mac-python-identity.py')).split('\\').join('/')],
      platform:'darwin',machine:'x86_64',...(pid===700?{}:{expectedLauncher:paths.python}),keychainAccessed:false};};
  const pythonIdentity={schemaVersion:1,kind:'M6_PYTHON_LAUNCHER_RUNTIME_BINDING',launcher,runtime,probes:[proof(700),proof(701)]};
  const body={schemaVersion:1,context,runDirectory:run,projectRoot:layout.root,keychainPath:paths.keychain,output:paths.fixture,
    uid:501,nodeExecutable:paths.node,pythonExecutable:paths.python,pythonIdentity,sourceSha256:sources,helperSha256:digest(files.get(paths.helper))};
  if(scope){const spec=caseSpec(scope.caseId);body.fault={schemaVersion:1,scenario:FAULT_SCENARIO,...scope,nonce:'b'.repeat(64),checkpoint:spec.checkpoint,
    victims:[...spec.victims],expectedOutcome:'RESTORATION_VERIFIED',checkpointTimeoutMs:BUDGETS.checkpointMs,admissionSha256:'c'.repeat(64),
    nodeSha256:digest(files.get(paths.node)),twoArchitectureK2aVerified:true,currentJobK2aVerified:true,businessAllowed:false};}
  if(scope)body.label='m6-keychain-'+scope.executionId;
  const config={...body,configSha256ForHooks:digest(stable(body))};put(paths.config,config);
  const environment={schemaVersion:1,kind:'M6_MAC_KEYCHAIN_FIXTURE_ENVIRONMENT',status:'PASS_NATIVE_IDENTITY',...context,
    runDirectory:run,sourceSha256:sources,configSha256:config.configSha256ForHooks,pythonIdentity,
    helper:{binary:paths.helper,binarySha256:config.helperSha256,sourceSha256:sources[relative(layout.root,join(layout.here,'mac-keychain-fixture.c')).split('\\').join('/')]}};
  put(paths.environment,environment);
  const original={userDefault:{path:'/login.keychain-db'},effectiveDefault:{path:'/login.keychain-db'},user:[{path:'/login.keychain-db'}],effective:[{path:'/login.keychain-db'}],common:[],system:[],dynamic:[]};
  const owner={pid:500,start:'1000',uid:501,executable:paths.pythonRuntime},guardian={pid:550,start:'1500',uid:501,executable:paths.pythonRuntime},actor={pid:600,start:'2000',uid:501,executable:paths.node};
  put(paths.original,original);put(paths.journal,{owner,guardian,original,actors:{'600:2000':actor},ownedGroups:[600]});
  const cleanup={restoreVerified:true,privateKeychainDeletionVerified:true,allOwnedActorsStopped:true,restoredConfiguration:original};
  put(paths.fixture,{status:'FAIL',originalFailure:'must remain unchanged'});put(paths.keychain,Buffer.from('inert private file'));
  let clock=0,ownerAlive=false,guardianAlive=false,actorAlive=false,pythonCalls=0,gitHead=context.sourceCommit;const calls=[];
  const enoent=()=>Object.assign(Error('missing simulated file'),{code:'ENOENT'});
  const io={uid:()=>501,node:()=>paths.node,now:()=>clock,workspace:()=>layout.root,server:()=>'https://github.com',
    mkdir:async path=>{dirs.add(path);},realpath:async path=>{if(!files.has(path)&&!dirs.has(path))throw enoent();return path;},
    lstat:async path=>{if(dirs.has(path))return {isDirectory:()=>true,isSymbolicLink:()=>false,uid:501,mode:0o40700};if(!files.has(path))throw enoent();
      return {isFile:()=>true,isSymbolicLink:()=>false,nlink:1,uid:501,size:files.get(path).length,mode:path===paths.helper?0o100755:0o100600};},
    readFile:async path=>{if(!files.has(path))throw enoent();return files.get(path);},
    writeFile:async(path,value,options)=>{if(options.flag==='wx'&&files.has(path))throw Object.assign(Error('exists'),{code:'EEXIST'});files.set(path,Buffer.from(value));},
    execute:async(command,args,options)=>{
      calls.push({command,args,options});assert.ok(options.timeout>0&&options.timeout<=RECOVERY_TIMEOUT_MS);
      if(command==='git') {
        if(args[0]==='rev-parse'&&args[1]==='HEAD')return {code:0,stdout:gitHead+'\n'};
        const path=args[0]==='hash-object'?args[2]:join(layout.root,args[1].slice(context.sourceCommit.length+1));
        assert.ok(files.has(path));return {code:0,stdout:digest(Buffer.concat([Buffer.from('git-object:'),files.get(path)]))+'\n'};
      }
      if(command===paths.helper&&args[0]==='process') {
        const pid=Number(args[1]),alive=pid===500?ownerAlive:pid===550?guardianAlive:actorAlive;
        return {code:0,stdout:JSON.stringify(alive?{status:'running',...(pid===500?owner:pid===550?guardian:actor)}:{status:'absent',pid})};
      }
      if(command===paths.python){assert.deepEqual(args,['-B',join(layout.here,'mac-keychain-lease.py'),'recover',paths.config]);pythonCalls++;
        put(paths.cleanup,cleanup);files.delete(paths.keychain);return {code:0,stdout:''};}
      if(command==='/bin/ps'){assert.deepEqual(args,['-axo','pid=,pgid=,uid=']);return {code:0,stdout:'900 900 501\n'};}
      if(command===paths.helper&&args[0]==='snapshot'){assert.deepEqual(args,['snapshot',join(run,'config.plist')]);return {code:0,stdout:JSON.stringify(original)};}
      assert.fail('Unexpected command: '+command);
    }};
  return {context,layout,run,paths,files,put,get,io,calls,config,environment,cleanup,original,
    pythonCalls:()=>pythonCalls,setClock:value=>{clock=value;},setOwnerAlive:value=>{ownerAlive=value;},setGuardianAlive:value=>{guardianAlive=value;},setActorAlive:value=>{actorAlive=value;},setGitHead:value=>{gitHead=value;}};
}

test('absent environment is NOT_REQUIRED and cannot upgrade the original fixture failure',async()=>{
  const h=harness(),original=h.files.get(h.paths.fixture);h.files.delete(h.paths.environment);
  const report=await recoverFixture(h.context,h.io);assert.equal(report.status,'NOT_REQUIRED');assert.equal(report.leasePreparationEntered,false);
  assert.equal(h.calls.length,0);assert.deepEqual(h.files.get(h.paths.fixture),original);assert.equal(h.get(h.paths.recovery).fixtureStatusModified,false);
});

test('fixed fault scope reuses complete independent recovery and preserves the original failure',async()=>{
  const scope={caseId:'KF04-owner-and-guardian',executionId:'12345678-1234-4123-8123-123456789abc'},h=harness(scope),original=h.files.get(h.paths.fixture);
  const report=await recoverFaultFixture(h.context,scope,120000,h.io);
  assert.equal(report.status,'PASS_INDEPENDENT_KEYCHAIN_RECOVERY');assert.equal(report.totalTimeoutMs,120000);assert.equal(h.pythonCalls(),1);
  assert.deepEqual(h.files.get(h.paths.fixture),original);assert.ok(h.calls.every(call=>call.options.timeout<=120000));
  assert.equal(h.paths.recovery,join(h.layout.outputDir,'recovery.json'));
});
test('fault recovery refuses arbitrary scope, changed UUID and widened deadline before recovery',async()=>{
  const scope={caseId:'KF01-owner-after-seal',executionId:'12345678-1234-4123-8123-123456789abc'},h=harness(scope);
  for(const bad of [undefined,null,{...scope,path:'/tmp'}, {...scope,caseId:'shell'}, {...scope,executionId:'../outside'}]){
    await assert.rejects(recoverFaultFixture(h.context,bad,120000,h.io));assert.equal(h.pythonCalls(),0);
  }
  for(const budget of [0,2000,300001])await assert.rejects(recoverFaultFixture(h.context,scope,budget,h.io),/BUDGET/);
  assert.throws(()=>validateRecoveryBinding(h.context,h.environment,h.config,{...scope,executionId:'22345678-1234-4123-8123-123456789abc'}));
  const normal=harness();normal.config.fault=h.config.fault;
  assert.throws(()=>validateRecoveryBinding(normal.context,normal.environment,normal.config),/NORMAL_RECOVERY_REFUSES_FAULT_CONFIG/);
});
test('environment present but missing journal is UNKNOWN, not an assumption of no changes',async()=>{
  const h=harness();h.files.delete(h.paths.journal);await assert.rejects(recoverFixture(h.context,h.io),/JOURNAL_MISSING_UNKNOWN/);
  assert.equal(h.pythonCalls(),0);assert.equal(h.get(h.paths.recovery).status,'FAIL_CLEANUP_UNKNOWN');assert.equal(h.get(h.paths.fixture).status,'FAIL');
});
test('wrong run/source/path/config/helper binding is rejected before the recovery command',async()=>{
  const mutations=[
    h=>{const e=h.get(h.paths.environment);e.runId='999';h.put(h.paths.environment,e);},
    h=>{const e=h.get(h.paths.environment);e.sourceCommit='b'.repeat(64);h.put(h.paths.environment,e);},
    h=>{const e=h.get(h.paths.environment);e.runDirectory=join(h.layout.runParent,'not-a-uuid');h.put(h.paths.environment,e);},
    h=>{const e=h.get(h.paths.environment);e.runDirectory=join(h.layout.root,'123e4567-e89b-42d3-a456-426614174000');h.put(h.paths.environment,e);},
    h=>{h.io.realpath=async path=>path===h.run?join(h.layout.root,'alias'):path;},
    h=>{h.put(join(h.layout.here,'mac-keychain-lease.py'),Buffer.from('changed source'));},
    h=>{const c=h.get(h.paths.config);c.uid=502;h.put(h.paths.config,c);},
    h=>{h.put(h.paths.helper,Buffer.from('changed helper'));},
    h=>h.setGitHead('c'.repeat(64)),h=>{h.io.workspace=()=>h.run;},h=>{h.io.server=()=>'https://unbound.example';}];
  for(const mutate of mutations){const h=harness();mutate(h);await assert.rejects(recoverFixture(h.context,h.io));assert.equal(h.pythonCalls(),0);assert.equal(h.get(h.paths.recovery).status,'FAIL_CLEANUP_UNKNOWN');}
});
test('still-live owner and an already failed cleanup both prohibit recovery writes',async()=>{
  for(const mutate of [h=>h.setOwnerAlive(true),h=>h.put(h.paths.cleanup,{...h.cleanup,restoreVerified:false,error:'unknown'})]) {
    const h=harness();mutate(h);await assert.rejects(recoverFixture(h.context,h.io));assert.equal(h.pythonCalls(),0);assert.equal(h.get(h.paths.recovery).status,'FAIL_CLEANUP_UNKNOWN');
  }
});
test('only fixed Python recovery with rechecked native restoration/deletion/actor evidence can pass',async()=>{
  const h=harness(),oldFixture=h.files.get(h.paths.fixture);const report=await recoverFixture(h.context,h.io);
  assert.equal(report.status,'PASS_INDEPENDENT_KEYCHAIN_RECOVERY');assert.equal(h.pythonCalls(),1);assert.deepEqual(h.files.get(h.paths.fixture),oldFixture);
  assert.equal(report.originalConfigurationVerified,true);assert.equal(report.privateKeychainAbsenceVerified,true);assert.equal(report.ownedActorsStoppedVerified,true);
  assert.equal(report.guardianStoppedVerified,true);
  assert.equal(report.actorObservations.length,1);assert.equal(h.get(h.paths.recovery).status,report.status);
  assert.deepEqual(fixedRecoveryInvocation(h.config,300000),{command:h.paths.python,args:['-B',join(h.layout.here,'mac-keychain-lease.py'),'recover',h.paths.config],timeout:300000});
  assert.throws(()=>fixedRecoveryInvocation(h.config,300001));assert.throws(()=>fixedRecoveryInvocation(h.config,0));
});
test('a live independent guardian prevents competing recovery and cannot be omitted from cleanup',async()=>{
  const h=harness();h.setGuardianAlive(true);
  await assert.rejects(recoverFixture(h.context,h.io),/REFUSE_RECOVERY_WHILE_GUARDIAN_RUNNING/);
  assert.equal(h.pythonCalls(),0);assert.equal(h.get(h.paths.recovery).status,'FAIL_CLEANUP_UNKNOWN');
});
test('a false cleanup success with a surviving actor cannot earn PASS',async()=>{
  const h=harness();h.setActorAlive(true);await assert.rejects(recoverFixture(h.context,h.io),/OWNED_ACTOR_STILL_RUNNING/);
  assert.equal(h.pythonCalls(),1);assert.equal(h.get(h.paths.recovery).status,'FAIL_CLEANUP_UNKNOWN');
});
test('source checks and the fixed recovery command share the absolute 300 second budget',async()=>{
  const expired=harness(),execute=expired.io.execute;let seen=0;
  expired.io.execute=async(...args)=>{const result=await execute(...args);if(++seen===2)expired.setClock(RECOVERY_TIMEOUT_MS+1);return result;};
  await assert.rejects(recoverFixture(expired.context,expired.io),/DEADLINE_EXCEEDED/);assert.equal(expired.pythonCalls(),0);
  const timedOut=harness(),run=timedOut.io.execute;
  timedOut.io.execute=async(command,args,options)=>{if(command===timedOut.paths.python){assert.ok(options.timeout<=RECOVERY_TIMEOUT_MS);throw Error('COMMAND_TIMEOUT');}return run(command,args,options);};
  await assert.rejects(recoverFixture(timedOut.context,timedOut.io),/COMMAND_TIMEOUT/);assert.equal(timedOut.get(timedOut.paths.recovery).status,'FAIL_CLEANUP_UNKNOWN');
});

test('read-only Python discovery repeats the exact launcher and binds a distinct observed runtime image',async()=>{
  const h=harness(),calls=[],helper=h.environment.helper;
  const binding=await discoverPythonIdentity('configured-python',helper,h.context,{...h.io,pid:()=>900,
    execute:async(command,args,options)=>{calls.push({command,args,options});return {code:0,stdout:JSON.stringify(h.config.pythonIdentity.probes[calls.length-1])};}});
  assert.notEqual(binding.launcher.path,binding.runtime.path);assert.deepEqual(binding,h.config.pythonIdentity);
  assert.equal(calls.length,2);assert.equal(calls[0].command,'configured-python');assert.equal(calls[1].command,h.paths.python);
  assert.deepEqual(calls[0].args,['-B',join(h.layout.here,'mac-python-identity.py'),helper.binary,helper.binarySha256]);
  assert.deepEqual(calls[1].args,[...calls[0].args,h.paths.python]);assert.ok(calls.every(row=>row.options.timeout===15000&&row.options.max===65536));
  assert.ok(binding.probes.every(row=>row.keychainAccessed===false));
});
test('unobserved Python prefix aliases, changed PID/start/UID/helper/source and a missing exact relaunch are rejected',()=>{
  const h=harness(),proof=h.config.pythonIdentity,expected={uid:501,parentPid:900,helperSha256:h.config.helperSha256,
    probeSha256:proof.probes[0].probeSha256,arch:'x64'};
  for(const mutate of [x=>x.probes[1].observations[1].start='999',x=>x.probes[0].observations[0].uid=502,
    x=>x.probes[0].observations[0].executable+='/python',x=>x.probes[1].helperSha256='0'.repeat(64),
    x=>x.probes[0].probeSha256='0'.repeat(64),x=>x.probes[1].expectedLauncher=null,
    x=>x.probes[1].runtime={...x.runtime,sha256:'0'.repeat(64)},x=>x.probes[1]=structuredClone(x.probes[0])]) {
    const bad=structuredClone(proof);mutate(bad);assert.throws(()=>validatePythonBinding(bad,expected));
  }
});
test('both Python images and actual owner/guardian paths are mandatory before recovery',async()=>{
  for(const mutate of [h=>h.put(h.paths.python,Buffer.from('replaced entry')),h=>h.put(h.paths.pythonRuntime,Buffer.from('replaced runtime')),
    h=>{const j=h.get(h.paths.journal);j.owner.executable=h.paths.python;h.put(h.paths.journal,j);},
    h=>{const j=h.get(h.paths.journal);j.guardian.executable=h.paths.pythonRuntime+'-other';h.put(h.paths.journal,j);},
    h=>{const e=h.get(h.paths.environment);delete e.pythonIdentity;h.put(h.paths.environment,e);}]) {
    const h=harness(),old=h.files.get(h.paths.fixture);mutate(h);await assert.rejects(recoverFixture(h.context,h.io));
    assert.equal(h.pythonCalls(),0);assert.equal(h.get(h.paths.recovery).status,'FAIL_CLEANUP_UNKNOWN');assert.deepEqual(h.files.get(h.paths.fixture),old);
  }
});
test('changing the runtime image during recovery prevents a false restored PASS',async()=>{
  const h=harness(),execute=h.io.execute;
  h.io.execute=async(command,...args)=>{const result=await execute(command,...args);if(command===h.paths.python)h.put(h.paths.pythonRuntime,Buffer.from('changed during recovery'));return result;};
  await assert.rejects(recoverFixture(h.context,h.io),/RECOVERY_PYTHON_IMAGE_CHANGED_DURING_RECOVERY/);
  assert.equal(h.get(h.paths.recovery).status,'FAIL_CLEANUP_UNKNOWN');assert.equal(h.get(h.paths.fixture).status,'FAIL');
});

function inventoryProof() {
  const h=harness(),m4Hash='7'.repeat(64),m6Hash='8'.repeat(64),copies={},matrix={},installed={};
  for(const [kind,phase]of [['dmg','product'],['zip','shared']]) {
    const bundle=join(h.layout.root,'apps/desktop/release/xray-installation',kind,'MultiZen.app'),executable=join(bundle,'Contents/MacOS/MultiZen');
    copies[kind]={bundle,executable,inventorySha256:m4Hash,readonly:true,entries:123};matrix[phase]=relative(h.layout.root,executable);
    installed[kind]={inventorySha256:m4Hash};
  }
  const observed={kind:'M6_MAC_DISABLED_INSTALLED_B_INVENTORY',...h.context,copies},selection={executable:matrix.product,inventorySha256:m4Hash},
    installation={sourceInventorySha256:m4Hash,sourceInventoryEntries:123,installed},
    packageEvidence={appAsarSha256:'a'.repeat(64),executableSha256:'e'.repeat(64),bundleInventorySha256:m6Hash};
  return {...h,m4Hash,m6Hash,observed,selection,installation,matrix,packageEvidence};
}
test('M4 installed-copy and M6 complete-bundle proofs remain independent when their schemas hash differently',()=>{
  const h=inventoryProof();assert.notEqual(h.m4Hash,h.m6Hash);
  const m4=verifyM4InstalledCopies(h.observed,h.context,h.selection,h.installation,h.matrix);
  const m6=verifyM6BPackageEquivalence({...h.packageEvidence},h.packageEvidence);
  assert.equal(m4.sourceSha256,h.m4Hash);assert.equal(m6.sourceB,h.m6Hash);assert.equal(m6.installedB,h.m6Hash);
  assert.notEqual(m4.schema,m6.schema);
  const mixed=structuredClone(h.observed);mixed.copies.dmg.inventorySha256=h.m6Hash;
  assert.throws(()=>verifyM4InstalledCopies(mixed,h.context,h.selection,h.installation,h.matrix),/M4_DMG_SAVED_INVENTORY_CHANGED/);
  assert.throws(()=>verifyM6BPackageEquivalence({...h.packageEvidence,bundleInventorySha256:h.m4Hash},h.packageEvidence),/M6_SOURCE_B_VS_INSTALLED_B_bundleInventorySha256_CHANGED/);
});
test('changed M4 bytes, copy identity, readonly state or entry count cannot be dropped during admission',()=>{
  for(const mutate of [x=>x.copies.zip.inventorySha256='0'.repeat(64),x=>x.copies.dmg.readonly=false,
    x=>x.copies.dmg.entries--,x=>x.copies.zip.executable=join(x.copies.zip.bundle,'other'),x=>x.runId='another-run']) {
    const h=inventoryProof(),bad=structuredClone(h.observed);mutate(bad);assert.throws(()=>verifyM4InstalledCopies(bad,h.context,h.selection,h.installation,h.matrix));
  }
});
test('M6 source versus installed B still requires ASAR, executable and every other bundled byte',()=>{
  const h=inventoryProof();
  for(const field of ['appAsarSha256','executableSha256','bundleInventorySha256']) {
    assert.throws(()=>verifyM6BPackageEquivalence({...h.packageEvidence,[field]:'0'.repeat(64)},h.packageEvidence),new RegExp('M6_SOURCE_B_VS_INSTALLED_B_'+field+'_CHANGED'));
    const missing={...h.packageEvidence};delete missing[field];assert.throws(()=>verifyM6BPackageEquivalence(missing,h.packageEvidence));
  }
});
test('M4 reinspection uses the fixed read-only inspect function without an exclusive D output path',async()=>{
  const h=inventoryProof(),calls=[];
  const result=await inspectInstalledCopies('fixed-native-python',async(command,args,options)=>{calls.push({command,args,options});return {code:0,stdout:JSON.stringify(h.observed),stderr:''};});
  assert.deepEqual(result,h.observed);assert.equal(calls.length,1);assert.equal(calls[0].command,'fixed-native-python');
  assert.deepEqual(calls[0].args,['-B','-c','import json,runpy,sys; print(json.dumps(runpy.run_path(sys.argv[1])["inspect"]()))',
    resolve(h.layout.here,'../disabled-macos/installed-inventory.py')]);
  assert.equal(calls[0].options.timeout,180000);assert.ok(!calls[0].args.includes('--output'));
  await assert.rejects(inspectInstalledCopies('fixed-native-python',async()=>({code:1,stdout:'',stderr:'M4_INSTALLED_B_READONLY_CHANGED'})),/M4_INSTALLED_COPY_INSPECTION_FAILED:.*READONLY_CHANGED/);
});
test('failed admission preserves an exact stage and compared hashes before environment creation',async()=>{
  const state={steps:[],inventoryBindings:{}},saved=[];
  await assert.rejects(admissionStage(state,'source-B-versus-installed-B-full-package',async()=>{
    assert.equal('8'.repeat(64),'7'.repeat(64),'M6_FULL_BUNDLE_CHANGED');
  },async value=>saved.push(structuredClone(value))),error=>error.admissionStage==='source-B-versus-installed-B-full-package'&&/KEYCHAIN_ADMISSION\[.*\]: M6_FULL_BUNDLE_CHANGED/.test(error.message));
  assert.deepEqual(saved.map(x=>x.steps[0].status),['RUNNING','FAIL']);assert.match(saved[1].steps[0].error,/88888888/);assert.match(saved[1].steps[0].error,/77777777/);
  assert.equal(state.currentStage,'source-B-versus-installed-B-full-package');
});
test('own Git sources are frozen into the early non-PASS report and must survive later admission',async()=>{
  const h=harness(),early={status:'ADMITTING',nativeFixtureExecuted:false},snapshots=[];
  const own=await freezeFixtureEntry(h.context,early,async row=>snapshots.push(structuredClone(row)),async(names,context)=>{
    assert.deepEqual(context,h.context);assert.deepEqual(names,SOURCES.map(name=>relative(h.layout.root,join(h.layout.here,name)).split('\\').join('/')));
    return Object.fromEntries(names.map(name=>[name,'f'.repeat(64)]));});
  assert.equal(snapshots[0].phase,'freeze-fixture-entry-sources');assert.equal(snapshots[1].status,'ADMITTING');assert.equal(snapshots[1].nativeFixtureExecuted,false);
  assert.deepEqual(snapshots[1].sourceSha256,own);assert.match(snapshots[1].sourceScope,/not yet admitted/);
  requireUnchangedEarlySources(own,{...own,'another-admitted-source':'a'.repeat(64)});
  const changed={...own,[Object.keys(own)[0]]:'0'.repeat(64)};assert.throws(()=>requireUnchangedEarlySources(own,changed),/FIXTURE_SOURCE_CHANGED_DURING_ADMISSION/);
});
