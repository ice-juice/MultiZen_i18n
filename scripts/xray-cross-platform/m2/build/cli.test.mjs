import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../../../..');
const script=join(root,'apps/desktop/scripts/build-xray-host.mjs');
function reject(args,code,timeout=10000){const run=spawnSync(process.execPath,[script,...args],{cwd:root,encoding:'utf8',timeout});assert.equal(run.status,1,run.stdout+run.stderr);assert.equal(JSON.parse(run.stderr.trim()).errorCode,code);assert.equal(run.stdout,'');}
test('explicit target and output are mandatory',()=>{reject([],'XRAY_ARGUMENT_INVALID');reject(['--platform','linux','--arch','x64'],'XRAY_ARGUMENT_INVALID');});
test('Windows and unknown targets cannot enter the POSIX builder',()=>{for(const platform of ['win32','freebsd'])reject(['--platform',platform,'--arch','x64','--output','ignored'],'XRAY_ARGUMENT_INVALID');});
test('cross-target execution is rejected before creating output',()=>{reject(['--platform',process.platform==='linux'?'darwin':'linux','--arch',process.arch,'--output','ignored'],'XRAY_NATIVE_BUILD_REQUIRED');});
test('native builds cannot escape the dedicated staging layout',{skip:!['linux','darwin'].includes(process.platform)},()=>{reject(['--platform',process.platform,'--arch',process.arch,'--output','xray-host'],'XRAY_BUILD_PATH_INVALID');});
test('an existing host and receipt remain byte-identical on rejected rebuild',{skip:!['linux','darwin'].includes(process.platform)},async()=>{
  const output=join(root,'apps/desktop/release/xray-staging',`m2-build-guard-${randomUUID()}`,`${process.platform}-${process.arch}`,'host-build','xray-host');
  await mkdir(dirname(output),{recursive:true});const receipt=join(dirname(output),'host-build-receipt.json');
  await writeFile(output,'existing-owned-artifact');await writeFile(receipt,'existing-owned-receipt');
  reject(['--platform',process.platform,'--arch',process.arch,'--output',output],'XRAY_BUILD_OUTPUT_EXISTS');
  assert.equal(await readFile(output,'utf8'),'existing-owned-artifact');assert.equal(await readFile(receipt,'utf8'),'existing-owned-receipt');
});
for(const collision of ['output','receipt'])test(`compiler-time ${collision} collision preserves the concurrent file`,{skip:process.platform!=='linux'},async()=>{
  const directory=join(root,'apps/desktop/release/xray-staging',`m2-build-race-${randomUUID()}`,`${process.platform}-${process.arch}`,'host-build');
  await mkdir(directory,{recursive:true});const output=join(directory,'xray-host'),receipt=join(directory,'host-build-receipt.json'),compiler=join(directory,'compiler-fixture.mjs');
  const sentinel=`foreign-${collision}-must-survive`;
  await writeFile(compiler,`#!/usr/bin/env node
import {spawnSync} from 'node:child_process';
import {readFileSync,writeFileSync,unlinkSync} from 'node:fs';
import {dirname,join} from 'node:path';
const args=process.argv.slice(2),index=args.indexOf('-o');
if(index>=0){
  const temporary=args[index+1],output=temporary.replace(/\\.[0-9a-f-]+\\.building$/,'');
  if(output===temporary)throw Error('unexpected compiler output');
  const collision=${JSON.stringify(collision)},sentinel=${JSON.stringify(sentinel)};
  if(collision==='output'){try{writeFileSync(output,sentinel,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}}
  else {const receipt=join(dirname(temporary),'host-build-receipt.json');if(readFileSync(receipt,'utf8')!==sentinel){unlinkSync(receipt);writeFileSync(receipt,sentinel,{flag:'wx'});}}
}
const result=spawnSync('cc',args,{stdio:'inherit'});process.exit(result.status??99);
`,{mode:0o700});await chmod(compiler,0o700);
  reject(['--platform',process.platform,'--arch',process.arch,'--output',output,'--compiler',compiler],collision==='output'?'XRAY_BUILD_OUTPUT_EXISTS':'XRAY_BUILD_RECEIPT_REPLACED',30000);
  assert.equal(await readFile(collision==='output'?output:receipt,'utf8'),sentinel);
  if(collision==='output')assert.equal(JSON.parse(await readFile(receipt,'utf8')).status,'FAIL');
  else await assert.rejects(readFile(output),{code:'ENOENT'});
});
