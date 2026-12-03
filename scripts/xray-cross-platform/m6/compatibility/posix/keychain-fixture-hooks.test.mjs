/** Simulated file I/O, no native process or Keychain access. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {fixtureChildEnvironment,validateFixtureBinding} from './keychain-fixture-hooks.mjs';
import {childEnvironment} from './mac-baseline-ci.mjs';
import {SCENARIO,sha256,stable} from './keychain-fixture-contract.mjs';
function harness() {
  const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../../..'),run=join(here,'.runtime/keychain-fixture/12345678-1234-4123-8123-123456789abc'),
    path=join(run,'config.json'),context={sourceCommit:'a'.repeat(64),platformKey:'darwin-x64',runId:'123',runAttempt:'1'};
  const body={context,runDirectory:run,projectRoot:root,uid:501,sourceSha256:{'bound.mjs':'b'.repeat(64)},receiptSha256:{a:'c'.repeat(64)},helperSha256:'d'.repeat(64),pythonIdentity:{runtime:{path:'/native/python'}}};
  const config={...body,configSha256ForHooks:sha256(stable(body))},environment={...context,kind:'M6_MAC_KEYCHAIN_FIXTURE_ENVIRONMENT',status:'PASS_NATIVE_IDENTITY',
    runDirectory:run,sourceSha256:body.sourceSha256,receiptSha256:body.receiptSha256,helper:{binarySha256:body.helperSha256},pythonIdentity:body.pythonIdentity,configSha256:config.configSha256ForHooks};
  const sealed=Buffer.from('{"synthetic":"sealed metadata"}'),actor={pid:100,start:'1000',uid:501,executable:'/native/python'},
    ready={status:'SEALED',scenario:SCENARIO,configSha256:config.configSha256ForHooks,sealedSha256:sha256(sealed),owner:actor,guardian:{...actor,pid:101}};
  const files=new Map(),put=(name,value)=>files.set(name,Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value))),refresh=()=>{
    put(path,config);put(join(run,'sealed-ready.json'),ready);put(join(run,'sealed.json'),sealed);put(join(here,'evidence/keychain-fixture/darwin-x64/environment.json'),environment);};refresh();
  const io={uid:()=>501,readFile:async name=>{assert.ok(files.has(name));return files.get(name);},realpath:async name=>name,
    lstat:async name=>{assert.ok(files.has(name));return {isFile:()=>true,isSymbolicLink:()=>false,nlink:1,uid:501,mode:0o100600,size:files.get(name).length};}};
  return {context,path,config,environment,ready,sealed,io,refresh};
}
test('only a validated fixed worker receives the fixture config and general clean environments still drop it',async()=>{
  const h=harness(),clean=childEnvironment({PATH:'/bin',M6_KEYCHAIN_FIXTURE_CONFIG:h.path,GH_TOKEN:'synthetic-token',NODE_OPTIONS:'--inspect'});
  assert.ok(!('M6_KEYCHAIN_FIXTURE_CONFIG'in clean));assert.ok(!('GH_TOKEN'in clean));assert.ok(!('NODE_OPTIONS'in clean));
  const actual=await fixtureChildEnvironment(h.context,clean,h.path,h.io);assert.deepEqual(actual,{...clean,M6_KEYCHAIN_FIXTURE_CONFIG:h.path});
  assert.deepEqual(await fixtureChildEnvironment(h.context,clean,undefined,h.io),clean);
});
test('foreign path/context, changed normalized config, sealed hash, helper or UID are rejected before launch',async()=>{
  for(const edit of [h=>h.environment.runAttempt='2',h=>h.config.uid=502,h=>h.ready.sealedSha256='f'.repeat(64),
    h=>h.ready.configSha256='f'.repeat(64),h=>h.environment.helper.binarySha256='f'.repeat(64),h=>h.config.sourceSha256={unknown:'f'.repeat(64)}]) {
    const h=harness();edit(h);h.refresh();await assert.rejects(fixtureChildEnvironment(h.context,{},h.path,h.io));
  }
  const h=harness();await assert.rejects(fixtureChildEnvironment(h.context,{},join(dirname(h.path),'other.json'),h.io));
  await assert.rejects(fixtureChildEnvironment(h.context,{M6_KEYCHAIN_FIXTURE_CONFIG:h.path},h.path,h.io));
});
test('normalized config hash is not interchangeable with raw config file hash',()=>{
  const h=harness();validateFixtureBinding(h.context,h.config,h.environment,h.ready,h.sealed);
  h.environment.configSha256=sha256(JSON.stringify(h.config));assert.throws(()=>validateFixtureBinding(h.context,h.config,h.environment,h.ready,h.sealed));
});
