import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,relative,isAbsolute,sep} from 'node:path';
import {collect,main} from './ci.mjs';
import {reserveReceipt} from '../../../../../apps/desktop/scripts/xray/build-support.mjs';
test('collector preserves bounded failure evidence without turning it into runtime acceptance',async t=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'m6-linux-d-collect-')));
  t.after(async()=>{const suffix=relative(await realpath(tmpdir()),directory);assert.ok(suffix&&!isAbsolute(suffix)&&suffix!=='..'&&!suffix.startsWith('..'+sep));await rm(directory,{recursive:true,force:true});});
  const source=join(directory,'source'),out=join(directory,'out');await mkdir(source);
  await writeFile(join(source,'preparation.json'),JSON.stringify({status:'FAIL',runtimeResult:'NOT_EXECUTED'}));
  const result=await collect(source,out);assert.equal(result.nativeAcceptance,false);assert.equal(result.files.length,1);
  assert.equal(JSON.parse(await readFile(join(out,'preparation.json'),'utf8')).status,'FAIL');
  await writeFile(join(source,'D.AppImage'),'not evidence');await assert.rejects(()=>collect(source,join(directory,'blocked')),/Unexpected preparation payload/);
});
test('unknown CI modes refuse before starting a native preparation',async()=>{
  await assert.rejects(()=>main(['publish']));await assert.rejects(()=>main(['prepare','--source','foreign']));
});

test('complete large source manifest survives bounded receipt and collection without dropping entries',async t=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'m6-linux-d-large-')));
  t.after(async()=>{const suffix=relative(await realpath(tmpdir()),directory);assert.ok(suffix&&!isAbsolute(suffix)&&suffix!=='..'&&!suffix.startsWith('..'+sep));await rm(directory,{recursive:true,force:true});});
  const source=join(directory,'source'),out=join(directory,'out');await mkdir(source);
  const rows=Array.from({length:23000},(_,i)=>({path:'scripts/evidence/'+String(i)+'/'+ 'x'.repeat(100)+'.json',mode:'100644',object:'a'.repeat(64),bytes:500,sha256:'b'.repeat(64)}));
  const report={status:'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION',source:{sourceFiles:rows},runtimeResult:'NOT_EXECUTED'};
  const limit=8*1024*1024;assert.ok(Buffer.byteLength(JSON.stringify(report,null,2)+'\n')>limit);
  assert.ok(Buffer.byteLength(JSON.stringify(report)+'\n')<=limit);
  const path=join(source,'preparation.json'),receipt=await reserveReceipt(path);
  try{
    await receipt.write(report,{compact:true,maxBytes:limit});const before=await readFile(path);
    await assert.rejects(()=>receipt.write(report,{maxBytes:limit}),/XRAY_BUILD_RECEIPT_SIZE_LIMIT/);
    assert.deepEqual(await readFile(path),before,'Rejected oversized write must preserve the original receipt');
    const result=await collect(source,out);assert.equal(result.nativeAcceptance,false);assert.equal(result.files[0].bytes,before.length);
    assert.deepEqual(await readFile(join(out,'preparation.json')),before);
    assert.deepEqual(JSON.parse(before).source.sourceFiles,rows);
    await receipt.write({status:'FAIL',error:'shorter final receipt'},{compact:true,maxBytes:limit});
    assert.deepEqual(JSON.parse(await readFile(path)),{status:'FAIL',error:'shorter final receipt'});
  }finally{await receipt.close();}
});
