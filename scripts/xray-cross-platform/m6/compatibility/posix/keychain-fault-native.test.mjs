/** Production invocation guards only; native processes and Keychains are never invoked. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {assertNoIntakeCredential,fixedOwnerInvocation,authorizeNativeSignal,validateRecordedRecovery,bindAdmittedFault} from './keychain-fault-native.mjs';
import {freshFaultConfig} from './keychain-fault-ci.mjs';
import {normalK2aRaw,protocolFixture,context} from './keychain-fault-test-fixture.mjs';
function fixture(caseId='KF04-owner-and-guardian'){
  const current=normalK2aRaw('darwin-x64',context.runId,context.runAttempt).graph;
  current.config.pythonExecutable='/native/python-launcher';current.config.pythonIdentity.launcher={path:'/native/python-launcher',sha256:'9'.repeat(64)};
  const config=freshFaultConfig({current,pair:{targets:{'darwin-x64':{},'darwin-arm64':{}}},manifestSha256:'7'.repeat(64),nodeSha256:'f'.repeat(64)},context,caseId),f=protocolFixture(caseId);
  Object.assign(f.checkpoint,config.fault,{context,configSha256:config.configSha256ForHooks});return {config,checkpoint:f.checkpoint,current};
}
test('owner invocation is fixed gate with fixed config and no command/path/signal options',()=>{
  const f=fixture(),call=fixedOwnerInvocation(f.config);assert.equal(call.command,f.config.pythonExecutable);assert.equal(call.args.at(-1),'gate');
  assert.equal(call.args.at(-2),f.config.runDirectory.replace(/[\\/]$/,'')+(process.platform==='win32'?'\\':'/')+'config.json');
  const bad=structuredClone(f.config);bad.runDirectory='/foreign';assert.throws(()=>fixedOwnerInvocation(bad));
  const launcher=structuredClone(f.config);launcher.pythonExecutable='/foreign/python';assert.throws(()=>fixedOwnerInvocation(launcher));
});
test('production signal gate enforces guardian then owner, no replay or unrelated PID and exact config nonce',()=>{
  const {config,checkpoint}=fixture();
  assert.deepEqual(authorizeNativeSignal(config,checkpoint,checkpoint.actors.guardian,0,10),{pid:checkpoint.actors.guardian.pid,signal:'SIGKILL'});
  assert.throws(()=>authorizeNativeSignal(config,checkpoint,checkpoint.actors.owner,0,10));
  assert.throws(()=>authorizeNativeSignal(config,checkpoint,checkpoint.actors.owner,2,10));
  assert.throws(()=>authorizeNativeSignal(config,checkpoint,checkpoint.actors.guardian,0,checkpoint.actors.guardian.pid));
  const changed=structuredClone(checkpoint);changed.nonce='0'.repeat(64);assert.throws(()=>authorizeNativeSignal(config,changed,checkpoint.actors.guardian,0,10));
});
test('execution credential inheritance and already UNKNOWN recovery are refused without actions',()=>{
  assertNoIntakeCredential({});for(const key of ['GH_TOKEN','GITHUB_TOKEN','XRAY_ENGINE_GITHUB_TOKEN'])assert.throws(()=>assertNoIntakeCredential({[key]:'synthetic'}),/CREDENTIAL/);
  const {config,current}=fixture(),result={...current.recovery,configSha256:config.configSha256ForHooks};validateRecordedRecovery(result,context,config);
  for(const mutate of [r=>r.status='FAIL_CLEANUP_UNKNOWN',r=>r.fixtureStatusModified=true,r=>r.originalConfigurationVerified=false,r=>r.cleanup.error='UNKNOWN',r=>r.runAttempt='99']){
    const bad=structuredClone(result);mutate(bad);assert.throws(()=>validateRecordedRecovery(bad,context,config));}
});
test('a self-consistent resumed config still must match this job admitted helper, Python and package bindings',()=>{
  const {config,current}=fixture(),admitted={current,manifestSha256:config.fault.admissionSha256,nodeSha256:config.fault.nodeSha256};assert.equal(bindAdmittedFault(config,admitted),true);
  for(const mutate of [c=>c.helperSha256='0'.repeat(64),c=>c.pythonIdentity.runtime.path='/other/python',c=>c.bundles[0].bundle='/other/A.app',
    c=>c.receiptSha256.a='0'.repeat(64),c=>c.context.runId='999',c=>c.sourceSha256={}]){const changed=structuredClone(config);mutate(changed);assert.throws(()=>bindAdmittedFault(changed,admitted));}
});
