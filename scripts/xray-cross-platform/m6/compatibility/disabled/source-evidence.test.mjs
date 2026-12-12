import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,readFile,writeFile,rm} from 'node:fs/promises';
import {join,relative,isAbsolute,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {writeJson,MAX_JSON_BYTES} from '../baseline-support.mjs';
import {writeSourceEvidence,readSourceEvidence,sourceEvidenceLimit,MAX_SOURCE_EVIDENCE_BYTES} from './source-evidence.mjs';

test('complete inventories roundtrip under a specific bound while runtime evidence retains its original limit',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'m6-source-evidence-')));
  t.after(async()=>{const suffix=relative(await realpath(tmpdir()),root);assert.ok(suffix&&!isAbsolute(suffix)&&suffix!=='..'&&!suffix.startsWith('..'+sep));await rm(root,{recursive:true,force:true});});
  const files=Array.from({length:23000},(_,i)=>({path:'scripts/evidence/'+i+'/'+'x'.repeat(100)+'.json',mode:'100644',object:'a'.repeat(64),bytes:500,sha256:'b'.repeat(64)}));
  const original={head:'c'.repeat(64),tree:'d'.repeat(64),files,nativeFiles:[],refs:[]};
  const preparation={kind:'M6_DECLARED_DISABLED_PACKAGE_PREPARATION',status:'RUNNING',source:{sourceFiles:files}};
  for(const [name,value]of [['original-b.json',original],['preparation.json',preparation]]){
    const path=join(root,name);assert.ok(Buffer.byteLength(JSON.stringify(value))>MAX_JSON_BYTES);
    await assert.rejects(()=>writeJson(path,value),/JSON evidence exceeds/);
    await writeSourceEvidence(path,value);assert.deepEqual(await readSourceEvidence(path),value);
    const bytes=await readFile(path);assert.ok(bytes.length<=MAX_SOURCE_EVIDENCE_BYTES);
    await assert.rejects(()=>writeSourceEvidence(path,{...value,padding:'x'.repeat(MAX_SOURCE_EVIDENCE_BYTES)}),/Source evidence exceeds/);
    assert.deepEqual(await readFile(path),bytes,'Refused source write must preserve the existing original');
  }
  assert.equal(sourceEvidenceLimit('runtime.json'),MAX_JSON_BYTES);
  assert.equal(sourceEvidenceLimit('gate.json'),MAX_JSON_BYTES);
  await assert.rejects(()=>writeSourceEvidence(join(root,'runtime.json'),preparation),/Fixed source evidence name/);
  await writeFile(join(root,'preparation.json'),JSON.stringify({kind:'arbitrary'}));
  await assert.rejects(()=>readSourceEvidence(join(root,'preparation.json')));
  await writeFile(join(root,'preparation.json'),'x'.repeat(MAX_SOURCE_EVIDENCE_BYTES+1));
  await assert.rejects(()=>readSourceEvidence(join(root,'preparation.json')),/bounded original source evidence/);
});
