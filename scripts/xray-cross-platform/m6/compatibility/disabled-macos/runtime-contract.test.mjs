import test from 'node:test';
import assert from 'node:assert/strict';
import {assertMacStageSecurity} from './runtime-contract.mjs';
function stage() {return {packageRole:'B',package:{platformKey:'darwin-arm64'},nativeApplicationArchitecture:'arm64',
  account:{uid:501,euid:501,homeSha256:'a'.repeat(64),applicationName:'MultiZen',appId:'com.multizen.desktop'},
  cryptoOptions:{passwordStore:false,mockKeychain:false,runAsNode:false,preparedRuntimeOverride:false},
  storage:{available:true,platform:'darwin'},storageProbe:{status:'AVAILABLE',attempts:1,completed:true},
  steps:[{name:'identity-account-options'},{name:'safeStorage-availability'}],allApplicationActorsStopped:{confirmed:true},runtimeCleanup:{confirmed:true},runtimeRoles:[{kind:'guardian'}]};}
test('Mac account/options identity and one completed crypto probe remain distinct conditions',()=>{
  const value=stage();assertMacStageSecurity(value,structuredClone(value));
  const unavailable=stage();unavailable.storageProbe={status:'UNKNOWN',attempts:1,completed:false};
  assert.throws(()=>assertMacStageSecurity(unavailable,value));
});
test('Keychain substitutes, account switches, retries, emulation and incomplete child cleanup are rejected',()=>{
  const edits=[v=>v.cryptoOptions.mockKeychain=true,v=>v.cryptoOptions.passwordStore=true,v=>v.cryptoOptions.runAsNode=true,
    v=>v.account.homeSha256='b'.repeat(64),v=>v.account.uid=502,v=>v.nativeApplicationArchitecture='x64',v=>v.storage.available=false,
    v=>v.storageProbe.attempts=2,v=>v.steps.reverse(),v=>v.allApplicationActorsStopped.confirmed=false,v=>v.runtimeCleanup.forced=true,v=>v.runtimeRoles=[]];
  for(const [index,edit]of edits.entries()){const value=stage();edit(value);assert.throws(()=>assertMacStageSecurity(value,stage()),'Mutation '+index+' must fail');}
});
