import test from 'node:test';
import assert from 'node:assert/strict';
import {join,basename} from 'node:path';
import {collectFault,validateNonSecretOriginal,RUN_ORIGINALS,EVIDENCE_ORIGINALS,COLLECTION_LIMITS} from './keychain-fault-collect.mjs';
import {protocolFixture,here} from './keychain-fault-test-fixture.mjs';
import {digest} from './mac-keychain-compile.mjs';
test('collector reads only fixed files, preserves raw failure bytes and explicitly records missing originals',async()=>{
  const f=protocolFixture(),failure=Buffer.from('{"status":"FAIL","error":"original failure"}\n'),reads=[],writes=new Map();
  const value=await collectFault(f.config,here,{readPrivate:async path=>{reads.push(path);if(path===f.config.output)return failure;
    throw Object.assign(Error('absent'),{code:'ENOENT'});},writeExclusive:async(path,bytes)=>{assert.equal(writes.has(path),false);writes.set(path,bytes);}});
  assert.deepEqual(writes.get(join(f.paths.outputDir,'originals/fixture.json')),failure);assert.equal(value.originals['fixture.json'].sha256,digest(failure));
  assert.equal(value.originals['guardian.json'].status,'NOT_GENERATED');assert.equal(value.privateKeychainCollected,false);
  assert.equal(reads.length,RUN_ORIGINALS.length+EVIDENCE_ORIGINALS.length);assert.ok(reads.every(path=>!path.endsWith('private.keychain-db')));
  assert.ok(reads.every(path=>[...RUN_ORIGINALS,...EVIDENCE_ORIGINALS].includes(basename(path))));
});
test('arbitrary paths, secrets, oversized bytes and non-JSON originals are refused',()=>{
  for(const name of ['private.keychain-db','../config.json','.runtime','probe-data-A','package.app','raw-pty.log'])assert.throws(()=>validateNonSecretOriginal(name,Buffer.from('{}')));
  for(const data of [Buffer.from('{"nested":{"password":"never copy"}}'),Buffer.from('private binary'),Buffer.alloc(COLLECTION_LIMITS.fileBytes+1)])
    assert.throws(()=>validateNonSecretOriginal('fixture.json',data));
  assert.throws(()=>validateNonSecretOriginal('config.plist',Buffer.from('<?xml version="1.0"?><plist><data>abc</data></plist>')));
});
test('aggregate bound applies even when every individual original is within its own limit',async()=>{
  const f=protocolFixture(),bytes=Buffer.from(JSON.stringify({diagnostic:'x'.repeat(COLLECTION_LIMITS.fileBytes-32)}));let count=0;
  await assert.rejects(collectFault(f.config,here,{readPrivate:async path=>{if(path.endsWith('.plist')||path.endsWith('.zip'))throw Object.assign(Error(),{code:'ENOENT'});return bytes;},writeExclusive:async()=>{count++;}}),/TOTAL_LIMIT/);
  assert.ok(count< RUN_ORIGINALS.length+EVIDENCE_ORIGINALS.length);
});
