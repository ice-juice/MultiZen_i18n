import test from 'node:test';
import assert from 'node:assert/strict';
import {join,resolve} from 'node:path';
import {validateProofGraph} from './keychain-fault-admission.mjs';
import {freshFaultConfig} from './keychain-fault-ci.mjs';
import {normalK2aProof as proof,context} from './keychain-fault-test-fixture.mjs';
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
