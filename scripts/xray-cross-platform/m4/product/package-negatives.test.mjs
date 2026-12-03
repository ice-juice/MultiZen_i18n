/** Small resource fixtures and acceptance-oracle tests; never copies/runs a product. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { negativePlan, mutateResource, guardedPath, auditPackageLinks, uiErrorCode, assertRuntimeRejection, classifyPreIpcFailure } from './package-negatives.mjs';
import { runtimeVerifier, taskRoot, hashFile } from './support.mjs';
import { targetContract } from '../../../../apps/desktop/src/shared/xray/asset-contract.mjs';

const root=join(taskRoot,'m4/product/.runtime/negative-logic',randomUUID());await mkdir(root,{recursive:true});
const verify=await runtimeVerifier(root),key=process.platform+'-'+process.arch,contract=targetContract(key);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
function nativeHeader() {
  const bytes=Buffer.alloc(256);
  if(process.platform==='win32') {
    bytes.writeUInt16LE(0x5a4d,0);bytes.writeUInt32LE(64,0x3c);bytes.writeUInt32LE(0x4550,64);
    bytes.writeUInt16LE(0x8664,68);bytes.writeUInt16LE(1,70);bytes.writeUInt16LE(112,84);bytes.writeUInt16LE(2,86);bytes.writeUInt16LE(0x20b,88);
  }else if(process.platform==='darwin') {
    bytes.writeUInt32LE(0xfeedfacf,0);bytes.writeUInt32LE(process.arch==='arm64'?0x100000c:0x1000007,4);
    bytes.writeUInt32LE(2,12);bytes.writeUInt32LE(1,16);bytes.writeUInt32LE(8,20);bytes.writeUInt32LE(8,36);
  }else {
    bytes.writeUInt32LE(0x464c457f,0);bytes[4]=2;bytes[5]=1;bytes[6]=1;bytes.writeUInt16LE(2,16);bytes.writeUInt16LE(process.arch==='arm64'?183:62,18);
    bytes.writeUInt32LE(1,20);bytes.writeBigUInt64LE(64n,32);bytes.writeUInt16LE(64,52);bytes.writeUInt16LE(56,54);bytes.writeUInt16LE(1,56);
  }
  return bytes;
}
async function fixture(name) {
  const ownedRoot=join(root,name),runtimeDirectory=join(ownedRoot,'resources/xray');await mkdir(runtimeDirectory,{recursive:true});
  const bytes=nativeHeader(),hash=sha(bytes);
  const manifest={schemaVersion:2,platformKey:key,version:'26.11.9',sourceCommit:'1'.repeat(40),sourceManifestSha256:'2'.repeat(64),
    core:{file:contract.coreFile,sha256:hash,upstreamSha256:hash},host:{file:contract.hostFile,sha256:hash,protocolVersion:contract.hostProtocolVersion},
    entryProtocol:contract.entryProtocol,signing:{mode:process.platform==='darwin'?'ad-hoc':'none'}};
  await writeFile(join(runtimeDirectory,'manifest.runtime.json'),JSON.stringify(manifest));
  await writeFile(join(runtimeDirectory,contract.coreFile),bytes,{mode:0o755});await writeFile(join(runtimeDirectory,contract.hostFile),bytes,{mode:0o755});
  return {ownedRoot,runtimeDirectory,coreFile:contract.coreFile,hostFile:contract.hostFile};
}
test('small native-format resources: baseline valid, every planned corruption maps to its production verifier code',async t=>{
  for(const item of negativePlan())await t.test(item.name,async()=>{
    const input=await fixture(item.name);assert.equal((await verify(input.runtimeDirectory)).integrity,true);
    const receipt=await mutateResource({...input,name:item.name});assert.equal(receipt.name,item.name);
    await assert.rejects(verify(input.runtimeDirectory),error=>error.errorCode===item.expectedCode);
    assert.equal(receipt.changes[0].path,'resources/xray');
  });
});
test('mutations affect only their small owned copy, not the independent baseline',async()=>{
  const pristine=await fixture('independent-baseline'),changed=await fixture('independent-changed');
  const original=await hashFile(join(pristine.runtimeDirectory,contract.coreFile));
  await mutateResource({...changed,name:'core-truncated'});
  assert.equal(await hashFile(join(pristine.runtimeDirectory,contract.coreFile)),original);assert.equal((await verify(pristine.runtimeDirectory)).integrity,true);
});
test('mutation guard rejects traversal and symlinked parents before changing external bytes',async()=>{
  const owned=join(root,'guard-owned'),foreign=join(root,'guard-foreign');await mkdir(owned);await mkdir(foreign);
  await writeFile(join(foreign,'keep'),'unchanged');await symlink(foreign,join(owned,'redirect'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(guardedPath(owned,join(owned,'../guard-foreign/keep')),/escaped owned copy/);
  await assert.rejects(guardedPath(owned,join(owned,'redirect/keep')),/parent escaped owned copy/);
  assert.equal(await readFile(join(foreign,'keep'),'utf8'),'unchanged');
  await assert.rejects(auditPackageLinks(owned),/outside its owned copy/);
});
const rejection=()=>({expectedCode:'XRAY_INTEGRITY_FAILED',preflight:{ok:false,errorCode:'XRAY_INTEGRITY_FAILED'},create:{ok:true,id:'owned'},
  enable:{ok:false,errorCode:'XRAY_INTEGRITY_FAILED'},states:[{status:'failed',enabled:false}],observedRuntimeRoles:[]});
test('runtime oracle rejects false positives: successful enable, wrong error, retained PID/port or an independent OS role',()=>{
  assertRuntimeRejection(rejection());
  for(const modify of [x=>{x.enable={ok:true};},x=>{x.preflight.errorCode='XRAY_ASSET_MISSING';},x=>{x.states[0].pid=4242;},
    x=>{x.states[0].port=12345;},x=>{x.states[0].enabled=true;},x=>{x.observedRuntimeRoles=[{pid:4242}];}]) {
    const input=rejection();modify(input);assert.throws(()=>assertRuntimeRejection(input));
  }
});
test('create rejection is accepted only for the exact asset error, without enable or persisted state',()=>{
  const input=rejection();input.create={ok:false,errorCode:input.expectedCode};input.enable=null;input.states=[];assertRuntimeRejection(input);
  input.enable={ok:false,errorCode:input.expectedCode};assert.throws(()=>assertRuntimeRejection(input));
});
test('public UI error parsing is structured; generic failure and malformed JSON cannot pass',()=>{
  assert.equal(uiErrorCode('MULTIZEN_UI_ERROR:{"errorCode":"XRAY_ASSET_MISSING"}'),'XRAY_ASSET_MISSING');
  assert.equal(uiErrorCode('XRAY_EXEC_PERMISSION_DENIED'),'XRAY_EXEC_PERMISSION_DENIED');
  assert.equal(uiErrorCode('oops XRAY_ASSET_MISSING'),null);assert.equal(uiErrorCode('MULTIZEN_UI_ERROR:{broken'),null);
});
test('an invalid deep signature or launch timeout alone is not attributed to OS signature rejection',()=>{
  assert.equal(classifyPreIpcFailure('launch timed out',{deepValid:false}),'PRE_IPC_LAUNCH_FAILED');
  assert.equal(classifyPreIpcFailure('Namespace CODESIGNING: code signature invalid',{}),'SYSTEM_SIGNATURE_REJECTED');
  assert.equal(classifyPreIpcFailure('Process exited with SIGKILL',{deepValid:false}),'PRE_IPC_LAUNCH_FAILED');
});
