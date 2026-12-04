import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,relative,isAbsolute,sep} from 'node:path';
import {collect,main} from './ci.mjs';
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
