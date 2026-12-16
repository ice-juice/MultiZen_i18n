/** Explicit optional hooks: ordinary-account reports keep their original meaning. */
import assert from 'node:assert/strict';
import { readFile, realpath, lstat } from 'node:fs/promises';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bounded, digest, safeEnvironment } from './mac-keychain-compile.mjs';
import { SCENARIO, stable } from './keychain-fixture-contract.mjs';
import { FAULT_SOURCE_FILES } from './keychain-fault-contract.mjs';
const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../../..');
export const FIXTURE_SOURCE_FILES=Object.freeze(['mac-keychain-fixture.c','mac-keychain-compile.mjs','mac-keychain-lease.py','mac-python-identity.py','mac-process-lifecycle-probe.py',
  'mac-keychain-partition-pty.py','mac-keychain-child.py','keychain-fixture-contract.mjs','keychain-fixture-contract.test.mjs',
  'keychain-fixture-verify.mjs','keychain-fixture-probe.mjs','keychain-fixture-hooks.mjs','keychain-fixture-ci.mjs',
  'test_keychain_lease.py','test_keychain_identity_chain.py','keychain-fixture-ci.test.mjs','mac-storage-diagnostics.mjs',
  'keychain-business-gate.mjs','keychain-business-gate.test.mjs','keychain-business-test-fixture.mjs','keychain-fixture-hooks.test.mjs',
  'keychain-business-prerequisites.mjs','keychain-business-artifact.mjs','keychain-business-admission.mjs','keychain-frozen.mjs',
  'keychain-business-admission.test.mjs','keychain-business-admission-test-fixture.mjs',...FAULT_SOURCE_FILES]);
export function validateFixtureBinding(context,config,environment,ready,sealedBytes) {
  for(const value of [config.context,environment])for(const key of ['sourceCommit','platformKey','runId','runAttempt'])assert.equal(value[key],context[key],'FIXTURE_CONTEXT_CHANGED:'+key);
  assert.ok(['darwin-arm64','darwin-x64'].includes(context.platformKey));
  assert.equal(environment.kind,'M6_MAC_KEYCHAIN_FIXTURE_ENVIRONMENT');assert.equal(environment.status,'PASS_NATIVE_IDENTITY');
  const {configSha256ForHooks,...body}=config;assert.match(configSha256ForHooks,/^[a-f0-9]{64}$/);
  assert.equal(configSha256ForHooks,digest(stable(body)),'FIXTURE_NORMALIZED_CONFIG_CHANGED');
  assert.equal(environment.configSha256,configSha256ForHooks);assert.equal(environment.runDirectory,config.runDirectory);
  assert.deepEqual(environment.sourceSha256,config.sourceSha256);assert.deepEqual(environment.receiptSha256,config.receiptSha256);
  assert.equal(environment.helper.binarySha256,config.helperSha256);assert.deepEqual(environment.pythonIdentity,config.pythonIdentity);
  assert.equal(ready.status,'SEALED');assert.equal(ready.scenario,SCENARIO);assert.equal(ready.configSha256,configSha256ForHooks);
  assert.equal(ready.sealedSha256,digest(sealedBytes),'FIXTURE_SEALED_BYTES_CHANGED');
  for(const actor of [ready.owner,ready.guardian]) {
    assert.ok(Number.isSafeInteger(actor.pid)&&actor.pid>1);assert.match(actor.start,/^[1-9][0-9]*$/);assert.equal(actor.uid,config.uid);
    assert.equal(actor.executable,config.pythonIdentity.runtime.path);
  }
}
const fixtureIO={readFile,realpath,lstat,uid:()=>process.getuid()};
export async function loadBoundFixture(context,path,io=fixtureIO) {
  assert.equal(typeof path,'string');assert.equal(resolve(path),path,'EXPLICIT_FIXTURE_CONFIG_PATH_REQUIRED');
  const run=dirname(path);assert.equal(dirname(run),join(here,'.runtime/keychain-fixture'));assert.equal(basename(path),'config.json');
  assert.match(basename(run),/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  const read=async name=>{const info=await io.lstat(name);assert.ok(info.isFile()&&!info.isSymbolicLink()&&info.nlink===1&&info.size>0&&info.size<=2*1024*1024);
    assert.equal(await io.realpath(name),name);assert.equal(info.uid,io.uid());assert.equal(info.mode&0o077,0);const bytes=await io.readFile(name);assert.ok(bytes.length<=2*1024*1024);return bytes;};
  const config=JSON.parse(await read(path)),environment=JSON.parse(await read(join(here,'evidence/keychain-fixture',context.platformKey,'environment.json'))),
    ready=JSON.parse(await read(join(run,'sealed-ready.json'))),sealedBytes=await read(join(run,'sealed.json'));
  assert.equal(config.runDirectory,run);assert.equal(config.projectRoot,root);assert.equal(config.uid,io.uid());
  validateFixtureBinding(context,config,environment,ready,sealedBytes);
  return {config,ready};
}
export async function fixtureChildEnvironment(context,clean,path=process.env.M6_KEYCHAIN_FIXTURE_CONFIG,io=fixtureIO) {
  assert.ok(!Object.hasOwn(clean,'M6_KEYCHAIN_FIXTURE_CONFIG'),'UNBOUND_FIXTURE_CONFIG_IN_CLEAN_ENV');
  if(path===undefined)return clean;
  await loadBoundFixture(context,path,io);
  return {...clean,M6_KEYCHAIN_FIXTURE_CONFIG:path};
}
export async function attachKeychainFixture(report,expectedStages) {
  const path=process.env.M6_KEYCHAIN_FIXTURE_CONFIG;
  if(!path)return {beforeStage:async()=>{},afterStage:async()=>{},finish:async()=>{}};
  const {config,ready}=await loadBoundFixture(report,path),{configSha256ForHooks}=config;
  const fixture={schemaVersion:1,scenario:SCENARIO,configSha256:configSha256ForHooks,preprovisionedBeforeBusiness:true,
    applicationFirstSystemItemCreateCovered:false,existingLoginItemUpgradeCovered:false,developerIdNoPromptCovered:false,
    keychainOrAclModifiedScope:'false means no modification during these business stages; fixture was provisioned before them',
    sealedPolicyUnchanged:false,expectedStages,stageAudits:[],sourceSha256:config.sourceSha256};
  report.keychainFixture=fixture;
  async function audit(name) {
    assert.equal(digest(await readFile(join(config.runDirectory,'sealed.json'))),ready.sealedSha256);
    for(const actor of [ready.owner,ready.guardian]) {
      const r=await bounded(join(config.runDirectory,'mac-keychain-fixture'),['process',String(actor.pid)],{timeout:5000});assert.equal(r.code,0);
      const current=JSON.parse(r.stdout);for(const k of ['pid','start','uid','executable'])assert.equal(current[k],actor[k]);
    }
    const result=await bounded(config.pythonExecutable,['-B',join(here,'mac-keychain-lease.py'),'audit',path],{timeout:30000,env:safeEnvironment()});
    assert.equal(result.code,0,'SEALED_KEYCHAIN_AUDIT_FAILED');const observed=JSON.parse(result.stdout);
    assert.equal(observed.status,'PASS_READ_ONLY_SEALED_AUDIT');assert.equal(observed.configSha256,configSha256ForHooks);assert.equal(observed.sealedSha256,ready.sealedSha256);
    assert.equal(dirname(observed.auditReport.path),config.runDirectory);assert.match(basename(observed.auditReport.path),/^audit-hook-[1-9][0-9]*-[1-9][0-9]*\.json$/);
    assert.equal(digest(await readFile(observed.auditReport.path)),observed.auditReport.sha256,'RAW_STAGE_AUDIT_CHANGED');
    fixture.stageAudits.push({name,...observed});
  }
  await audit('before-business');
  return {async beforeStage(name){await audit('before:'+name);},async afterStage(name){await audit('after:'+name);},
    async finish(){for(const name of expectedStages)for(const prefix of ['before:','after:'])assert.equal(fixture.stageAudits.filter(x=>x.name===prefix+name).length,1);
      await audit('after-business');fixture.sealedPolicyUnchanged=true;}};
}
