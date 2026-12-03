/** Recovery I/O is simulated: no process, Keychain or filesystem mutation occurs. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, relative } from 'node:path';
import { recoverFixture, recoveryLayout, SOURCES, RECOVERY_TIMEOUT_MS, fixedRecoveryInvocation } from './keychain-fixture-ci.mjs';
import { digest } from './mac-keychain-compile.mjs';
import { stable } from './keychain-fixture-contract.mjs';

function harness() {
  const context={sourceCommit:'a'.repeat(64),platformKey:'darwin-x64',runId:'123',runAttempt:'1',arch:'x64'},layout=recoveryLayout(context);
  const run=join(layout.runParent,'123e4567-e89b-42d3-a456-426614174000'),files=new Map(),dirs=new Set([layout.root,layout.outputDir,layout.runParent,run]);
  const paths={environment:join(layout.outputDir,'environment.json'),recovery:join(layout.outputDir,'recovery.json'),fixture:join(layout.outputDir,'fixture.json'),
    config:join(run,'config.json'),journal:join(run,'journal.json'),cleanup:join(run,'cleanup.json'),original:join(run,'original.json'),
    helper:join(run,'mac-keychain-fixture'),keychain:join(run,'private.keychain-db'),python:join(layout.root,'native-python'),node:join(layout.root,'native-node')};
  const put=(path,value)=>files.set(path,Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value))),get=path=>JSON.parse(files.get(path));
  const sources={};for(const name of SOURCES){const path=join(layout.here,name),portable=relative(layout.root,path).split('\\').join('/');put(path,Buffer.from('bound-source:'+name));sources[portable]=digest(files.get(path));}
  put(paths.helper,Buffer.from('exact native helper'));put(paths.python,Buffer.from('python'));put(paths.node,Buffer.from('node'));
  const body={schemaVersion:1,context,runDirectory:run,projectRoot:layout.root,keychainPath:paths.keychain,output:paths.fixture,
    uid:501,nodeExecutable:paths.node,pythonExecutable:paths.python,sourceSha256:sources,helperSha256:digest(files.get(paths.helper))};
  const config={...body,configSha256ForHooks:digest(stable(body))};put(paths.config,config);
  const environment={schemaVersion:1,kind:'M6_MAC_KEYCHAIN_FIXTURE_ENVIRONMENT',status:'PASS_NATIVE_IDENTITY',...context,
    runDirectory:run,sourceSha256:sources,configSha256:config.configSha256ForHooks,
    helper:{binary:paths.helper,binarySha256:config.helperSha256,sourceSha256:sources[relative(layout.root,join(layout.here,'mac-keychain-fixture.c')).split('\\').join('/')]}};
  put(paths.environment,environment);
  const original={userDefault:{path:'/login.keychain-db'},effectiveDefault:{path:'/login.keychain-db'},user:[{path:'/login.keychain-db'}],effective:[{path:'/login.keychain-db'}],common:[],system:[],dynamic:[]};
  const owner={pid:500,start:'1000',uid:501,executable:paths.python},guardian={pid:550,start:'1500',uid:501,executable:paths.python},actor={pid:600,start:'2000',uid:501,executable:paths.node};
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
