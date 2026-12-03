import test from 'node:test';
import assert from 'node:assert/strict';
import {requireMacRuntimePass,validateCollectionIdentity} from './ci.mjs';
const ctx={platformKey:'darwin-arm64',sourceCommit:'a'.repeat(64),runId:'123',runAttempt:'1'};
test('preparation PASS and startup with unknown crypto cannot become Mac B/D/B PASS',()=>{
  for(const result of ['PASS_DECLARED_DISABLED_PACKAGE_PREPARATION','RUNNING','FAIL','NOT_EXECUTED'])
    assert.throws(()=>requireMacRuntimePass({...ctx,kind:'M6_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP',result},ctx));
});
test('failure collection preserves the original freeze and requires separate Git binding for new sources',()=>{
  const original={...ctx,status:'PASS_NATIVE_IDENTITY',sourceSha256:{'old.mjs':'1'.repeat(64)}},originalHash='b'.repeat(64);
  const environment={...ctx,kind:'M6_MAC_DISABLED_ENVIRONMENT',status:'PASS_NATIVE_IDENTITY',originalEnvironmentSha256:originalHash,
    sourceSha256:{...original.sourceSha256,'new.mjs':'2'.repeat(64)},gitSourceObjects:{'old.mjs':'3'.repeat(64),'new.mjs':'4'.repeat(64)}};
  validateCollectionIdentity(environment,original,ctx,originalHash);
  for(const change of [v=>v.runAttempt='2',v=>delete v.gitSourceObjects['new.mjs'],v=>v.sourceSha256['old.mjs']='changed',v=>v.originalEnvironmentSha256='different']) {
    const value=structuredClone(environment);change(value);assert.throws(()=>validateCollectionIdentity(value,original,ctx,originalHash));
  }
});
