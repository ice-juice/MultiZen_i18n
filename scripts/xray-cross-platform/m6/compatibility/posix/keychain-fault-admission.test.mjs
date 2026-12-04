import test from 'node:test';
import assert from 'node:assert/strict';
import {join,resolve} from 'node:path';
import {validateProofGraph} from './keychain-fault-admission.mjs';
import {freshFaultConfig} from './keychain-fault-ci.mjs';
import {normalK2aProof as proof,context,rawNormalK2aGraph} from './keychain-fault-test-fixture.mjs';
import {recoveryLayout} from './keychain-fixture-ci.mjs';
import {exportK2a,validateExport} from './keychain-fault-intake.mjs';
import {PROOF_FILES} from './keychain-fault-admission.mjs';
import {stable,sealedPolicy,SCENARIO} from './keychain-fixture-contract.mjs';
import {digest} from './mac-keychain-compile.mjs';
test('normal K2a raw graph binds sealed policy, actual packages, original configuration and independent recovery',()=>{
  const good=proof();validateProofGraph(good,context.sourceCommit,context.platformKey);
  const mutations=[p=>p.fixture.nativeFixtureExecuted=false,p=>p.config.fault={businessAllowed:false},p=>p.recovery.cleanup.restoreVerified=false,
    p=>p.recovery.configSha256='0'.repeat(64),p=>p.environment.sourceSha256={},p=>p.ready.sealedSha256='0'.repeat(64),
    p=>p.fixture.identities[0].bundle='/different/A.app',p=>p.guardian.status='OWNER_EXITED_RECOVERY_ONLY',
    p=>p.cleanup.restoredConfiguration={user:[]},p=>p.fixture.status='PASS_PREPROVISIONED_NATIVE_KEYCHAIN_BUSINESS'];
  for(const mutate of mutations){const bad=proof();mutate(bad);assert.throws(()=>validateProofGraph(bad,context.sourceCommit,context.platformKey));}
});
test('fresh cases retain this job A/B/D paths and generate independent UUID paths; cross-architecture paths are never reused',()=>{
  const current=proof(),other=proof('darwin-arm64'),admission={current,pair:{targets:{'darwin-x64':current,'darwin-arm64':other}},
    manifestSha256:'5'.repeat(64),nodeSha256:'6'.repeat(64)};
  const a=freshFaultConfig(admission,context,'KF01-owner-after-seal'),b=freshFaultConfig(admission,context,'KF01-owner-after-seal');
  assert.notEqual(a.runDirectory,b.runDirectory);assert.notEqual(a.fault.nonce,b.fault.nonce);assert.notEqual(a.keychainPath,current.config.keychainPath);
  assert.deepEqual(a.bundles,current.config.bundles);assert.equal(a.fault.businessAllowed,false);assert.equal(a.keychainPath,join(a.runDirectory,'private.keychain-db'));
  assert.equal(a.context.runId,current.fixture.runId);assert.equal(a.helperSha256,current.config.helperSha256);
  const {configSha256ForHooks,...body}=a;assert.equal(configSha256ForHooks,digest(stable(body)));
  const changed=structuredClone(admission);changed.current.fixture.runId='different';assert.throws(()=>freshFaultConfig(changed,context,'KF01-owner-after-seal'));
});
test('first normal K2a export emits the complete nineteen-file graph including all six immutable transition records',async()=>{
  const graph=proof(),layout=recoveryLayout(context),run=join(layout.runParent,'12345678-1234-4123-8123-123456789abc'),config=graph.config;
  Object.assign(config,{projectRoot:layout.root,runDirectory:run,keychainPath:join(run,'private.keychain-db'),output:join(layout.outputDir,'fixture.json')});
  Object.assign(graph.fixture.sealedAudit.keychain,{path:config.keychainPath,apiPath:config.keychainPath});
  const launcher={path:resolve('synthetic-python-launcher'),sha256:'1'.repeat(64)},runtime={...config.pythonIdentity.runtime,path:resolve('synthetic-python-runtime')};
  graph.ready.owner.executable=runtime.path;graph.ready.guardian.executable=runtime.path;
  config.pythonExecutable=launcher.path;config.pythonIdentity={schemaVersion:1,kind:'M6_PYTHON_LAUNCHER_RUNTIME_BINDING',launcher,runtime,probes:[0,1].map(index=>{
    const actor={status:'running',pid:700+index,ppid:900,pgid:900,uid:501,start:String(7000+index),executable:runtime.path};
    return {schemaVersion:1,kind:'M6_NATIVE_PYTHON_IDENTITY_PROBE',status:'PASS_NATIVE_PYTHON_IDENTITY_PROBE',launcher,runtime,observations:[actor,{...actor}],
      helperSha256:config.helperSha256,probeSha256:config.sourceSha256['scripts/xray-cross-platform/m6/compatibility/posix/mac-python-identity.py'],
      platform:'darwin',machine:'x86_64',keychainAccessed:false,...(index?{expectedLauncher:launcher.path}:{})};})};
  Object.assign(graph.environment,{runDirectory:run,pythonIdentity:config.pythonIdentity,helper:{binary:join(run,'mac-keychain-fixture'),binarySha256:config.helperSha256,
    sourceSha256:config.sourceSha256['scripts/xray-cross-platform/m6/compatibility/posix/mac-keychain-fixture.c']}});graph.recovery.runDirectory=run;
  const {raw}=rawNormalK2aGraph(graph),files=new Map(PROOF_FILES.map(name=>[join(['fixture.json','environment.json','recovery.json'].includes(name)?layout.outputDir:run,name),raw[name]])),written={};
  await exportK2a(context,{read:async path=>{assert.ok(files.has(path));return files.get(path);},freeze:async()=>config.sourceSha256,
    mkdir:async path=>assert.equal(path,join(layout.outputDir,'k2a-proof')),writeFile:async(path,bytes,options)=>{assert.equal(options.flag,'wx');assert.equal(options.mode,0o600);written[path.slice(join(layout.outputDir,'k2a-proof').length+1)]=Buffer.from(bytes);}});
  assert.equal(PROOF_FILES.length,18);assert.equal(Object.keys(written).length,19);validateExport(written,context);
  assert.deepEqual(JSON.parse(written['proof.json']).originals,Object.fromEntries(PROOF_FILES.map(name=>[name,digest(raw[name])])));
});
