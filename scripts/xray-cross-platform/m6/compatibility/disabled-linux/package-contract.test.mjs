import assert from 'node:assert/strict';
import test from 'node:test';
import {validatePreparation,compareAdmittedPackages} from './package-contract.mjs';

import {fixture} from './test-fixtures.mjs';
for(const target of ['linux-x64','linux-arm64'])test(target+' D preparation requires no B package and never claims runtime',()=>{
  const result=validatePreparation(fixture(target));assert.equal(result.candidateBPackage,'NOT_REQUIRED_BEFORE_M5_SESSION');
  assert.equal(result.compatibilityResult,'NOT_EXECUTED');assert.equal(result.guiApplicationLaunched,false);
});
test('wrong D parent/policy/manifest, ABI, helper, native guard or original updater cannot pass',()=>{
  for(const edit of [v=>v.source.soleParent='foreign',v=>v.source.policy.disabledPlatforms=['win32-x64'],v=>v.disabledPackage.manifestSourceCommit=v.source.baseCommit,
    v=>v.embeddedRuntime.abi='127',v=>v.disabledPackage.helperMetadata.mode=0o755,v=>v.guard.changed=['new.node'],v=>v.entry.publish='always',
    v=>v.native.nativeFiles=[],v=>delete v.disabledPackage.updaterConfiguration,v=>v.disabledPackage.updaterConfiguration.configuration.provider='generic']) {
    const value=fixture();edit(value);assert.throws(()=>validatePreparation(value));
  }
});
test('late B admission dynamically matches version/updater/core and requires different rebuilt main',()=>{
  const {source,disabledPackage:d}=fixture(),b={...structuredClone(d),manifestSourceCommit:source.baseCommit,mainSha256:'8'.repeat(64),appAsarSha256:'a'.repeat(64)};
  assert.equal(compareAdmittedPackages(b,d,source).nativeAcceptance,false);
  b.version=d.version='0.4.99';compareAdmittedPackages(b,d,source);
  for(const key of ['version','updaterConfigSha256','coreSha256','mainSha256']) {
    const changed=structuredClone(d);changed[key]=key==='mainSha256'?b.mainSha256:'different';assert.throws(()=>compareAdmittedPackages(b,changed,source));
  }
});
