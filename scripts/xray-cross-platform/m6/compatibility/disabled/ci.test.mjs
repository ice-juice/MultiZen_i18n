import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,writeFile,readFile,rm,access} from 'node:fs/promises';
import {join,relative,isAbsolute,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {copyFrozenEnvironment} from './ci.mjs';
import {digest} from './source-variant.mjs';

test('failure artifact copies exact frozen source bytes and rejects missing or mismatched CI identity',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'m6d-collector-'))),source=join(root,'original.json');
  t.after(async()=>{const suffix=relative(await realpath(tmpdir()),root);assert.ok(suffix&&!isAbsolute(suffix)&&suffix!=='..'&&!suffix.startsWith('..'+sep));await rm(root,{recursive:true,force:true});});
  const context={sourceCommit:'a'.repeat(64),runId:'123',runAttempt:'2'};
  const value={schemaVersion:1,status:'PASS_NATIVE_IDENTITY',platformKey:'win32-x64',job:'product',...context,context,
    sourceSha256:{'scripts/frozen-source.mjs':'b'.repeat(64)},note:'保留原件换行与字段'};
  const raw=Buffer.from(JSON.stringify(value,null,2).replaceAll('\n','\r\n')+'\r\n');await writeFile(source,raw);
  const destination=join(root,'environment.json'),row=await copyFrozenEnvironment({context,source,destination});
  assert.equal(row.sha256,digest(raw));assert.equal(row.bytes,raw.length);assert.ok((await readFile(destination)).equals(raw));assert.ok((await readFile(source)).equals(raw));
  const exact=join(root,'gate-bound.json');await copyFrozenEnvironment({context,source,destination:exact,expectedSha256:digest(raw)});
  for(const [key,wrong]of [['runId','124'],['runAttempt','3'],['sourceCommit','c'.repeat(64)]]) {
    const target=join(root,key+'.json');await assert.rejects(()=>copyFrozenEnvironment({context:{...context,[key]:wrong},source,destination:target}));
    await assert.rejects(()=>access(target),{code:'ENOENT'});
  }
  await assert.rejects(()=>copyFrozenEnvironment({context,source:join(root,'missing.json'),destination:join(root,'missing-copy.json')}),{code:'ENOENT'});
  await assert.rejects(()=>copyFrozenEnvironment({context,source,destination:join(root,'wrong-hash.json'),expectedSha256:'0'.repeat(64)}),/gate hash/);
  await writeFile(source,JSON.stringify({...value,sourceSha256:{}}));
  await assert.rejects(()=>copyFrozenEnvironment({context,source,destination:join(root,'empty-source.json')}),/source hashes are missing/);
});
