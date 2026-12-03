/** Explicit optional hooks: ordinary-account reports keep their original meaning. */
import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bounded, digest, safeEnvironment } from './mac-keychain-compile.mjs';
import { SCENARIO, stable } from './keychain-fixture-contract.mjs';
const here=dirname(fileURLToPath(import.meta.url));
export const FIXTURE_SOURCE_FILES=Object.freeze(['mac-keychain-fixture.c','mac-keychain-compile.mjs','mac-keychain-lease.py','mac-python-identity.py',
  'mac-keychain-partition-pty.py','mac-keychain-child.py','keychain-fixture-contract.mjs','keychain-fixture-contract.test.mjs',
  'keychain-fixture-verify.mjs','keychain-fixture-probe.mjs','keychain-fixture-hooks.mjs','keychain-fixture-ci.mjs',
  'test_keychain_lease.py','keychain-fixture-ci.test.mjs','mac-storage-diagnostics.mjs']);
export async function attachKeychainFixture(report,expectedStages) {
  const path=process.env.M6_KEYCHAIN_FIXTURE_CONFIG;
  if(!path)return {beforeStage:async()=>{},afterStage:async()=>{},finish:async()=>{}};
  const config=JSON.parse(await readFile(path,'utf8')),ready=JSON.parse(await readFile(join(config.runDirectory,'sealed-ready.json'),'utf8'));
  assert.equal(await realpath(path),join(config.runDirectory,'config.json'));assert.equal(process.getuid(),config.uid);
  const {configSha256ForHooks,...body}=config;assert.equal(configSha256ForHooks,digest(stable(body)));
  assert.equal(ready.status,'SEALED');assert.equal(ready.scenario,SCENARIO);assert.equal(ready.configSha256,configSha256ForHooks);
  for(const key of ['sourceCommit','platformKey','runId','runAttempt'])assert.equal(report[key],config.context[key]);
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
    assert.equal(result.code,0,'SEALED_KEYCHAIN_AUDIT_FAILED');fixture.stageAudits.push({name,status:'PASS_READ_ONLY_SEALED_AUDIT'});
  }
  await audit('before-business');
  return {async beforeStage(name){await audit('before:'+name);},async afterStage(name){await audit('after:'+name);},
    async finish(){for(const name of expectedStages)for(const prefix of ['before:','after:'])assert.equal(fixture.stageAudits.filter(x=>x.name===prefix+name).length,1);
      await audit('after-business');fixture.sealedPolicyUnchanged=true;}};
}
