/** Original metadata only: no process, Keychain, filesystem mutation or native acceptance. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {validateCreationChain,TRANSITION_FILES,transitionName} from './keychain-fault-identity.mjs';
import {parseMetadataPlist} from './keychain-fault-archive.mjs';
import {normalK2aRaw,syntheticPlist} from './keychain-fault-test-fixture.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
function fixture(target='darwin-x64'){
  const {raw,graph}=normalK2aRaw(target),initial=parseMetadataPlist(raw['created-keychain.plist']).identity;
  const options={identities:graph.fixture.identities,sealedAudit:graph.fixture.sealedAudit,
    journalIdentity:structuredClone(graph.fixture.sealedAudit.keychain),permissions:graph.cleanup.creationPermissions};
  return {raw,graph,initial,options,verify:()=>validateCreationChain(graph.config,raw,parseMetadataPlist,initial,options)};
}
function edit(f,name,mutate){const record=parseMetadataPlist(f.raw[name]);mutate(record);f.raw[name]=syntheticPlist(record);}
// Rehash the attacker's edited records so rejection must come from semantics,
// rather than a stale parent or intent digest masking a bad item/identity.
function rehash(f){
  let parent='created-keychain.plist';
  for(const step of [1,2,3]){
    const intent=transitionName(step),complete=transitionName(step,true),parentHash=sha(f.raw[parent]);
    edit(f,intent,value=>{value.previousRecordSha256=parentHash;});
    edit(f,complete,value=>{value.previousRecordSha256=parentHash;value.intentSha256=sha(f.raw[intent]);});
    parent=complete;
  }
}

test('both normal K2a architectures bind all six original markers without rewriting any bytes',()=>{
  for(const target of ['darwin-x64','darwin-arm64']){
    const f=fixture(target),before=Object.fromEntries(Object.entries(f.raw).map(([name,bytes])=>[name,Buffer.from(bytes)]));
    assert.equal(TRANSITION_FILES.length,6);
    const result=f.verify();assert.equal(result.count,3);
    assert.deepEqual(result.initialIdentity,f.initial);assert.equal(result.initialIdentity.mode,0o644);
    assert.deepEqual(result.identity,{...f.graph.fixture.sealedAudit.keychain,nlink:1});
    assert.equal(result.latestRecordSha256,sha(f.raw['keychain-03-partition-complete.plist']));
    assert.deepEqual(f.raw,before);
  }
});

test('a missing completion or a reordered operation remains unqualified even after digest rebinding',()=>{
  for(const step of [1,2,3]){
    const missing=fixture();delete missing.raw[transitionName(step,true)];
    assert.throws(()=>missing.verify(),/PRIVATE_TRANSITION_DURABILITY_GAP_UNKNOWN/);
  }
  const reordered=fixture();
  edit(reordered,transitionName(2),value=>{value.operation='partition';value.step=3;});
  edit(reordered,transitionName(2,true),value=>{value.operation='partition';value.step=3;});
  rehash(reordered);
  assert.throws(()=>reordered.verify(),/TRANSITION_CHAIN_CHANGED/);
});

test('equivalent parsed plist content cannot substitute for the exact parent bytes',()=>{
  const f=fixture(),name=transitionName(1,true),before=parseMetadataPlist(f.raw[name]);
  f.raw[name]=Buffer.from(f.raw[name].toString('utf8').replace('</plist>','\n</plist>'));
  assert.deepEqual(parseMetadataPlist(f.raw[name]),before);
  assert.throws(()=>f.verify(),/TRANSITION_CHAIN_CHANGED:previousRecordSha256/);
});

test('rehashed item replacement, widened ACL and a different partition allowlist are refused',()=>{
  const attacks=[
    f=>edit(f,transitionName(2,true),value=>{value.itemAfter.persistentReferenceSha256='9'.repeat(64);}),
    f=>edit(f,transitionName(3,true),value=>{value.itemAfter.acl.entries.find(row=>row.authorizations[0]==='DECRYPT').authorizations=['ANY'];}),
    f=>{
      edit(f,transitionName(3),value=>{value.expectedPartitions[0]='cdhash:'+'9'.repeat(40);});
      edit(f,transitionName(3,true),value=>{value.itemAfter.acl.entries.find(row=>row.authorizations[0]==='PARTITION_ID').subject.payload.Partitions[0]='cdhash:'+'9'.repeat(40);});
    },
  ];
  for(const attack of attacks){const f=fixture();attack(f);rehash(f);assert.throws(()=>f.verify(),assert.AssertionError);}
});

test('a rehashed completion cannot authorize an inode absent from the independently sealed evidence',()=>{
  const f=fixture();edit(f,transitionName(3,true),value=>{value.identity.ino='999999999999';value.previousFileState='unlinked';});
  rehash(f);
  assert.throws(()=>f.verify(),/SEALED_IDENTITY_NOT_LATEST_COMPLETION/);
  for(const [field,value]of [['dev','999'],['uid',502],['mode',0o644],['nlink',2]]){
    const changed=fixture();edit(changed,transitionName(3,true),row=>{row.identity[field]=value;});rehash(changed);
    assert.throws(()=>changed.verify(),assert.AssertionError);
  }
});

test('sealed admission rejects an ancestor journal and cleanup permissions for a different file',()=>{
  const ancestor=fixture();const {nlink:unused,...initialFile}=ancestor.initial;
  ancestor.options.journalIdentity={...initialFile,mode:0o600};
  assert.throws(()=>ancestor.verify(),/FAULT_SEALED_JOURNAL_IDENTITY_CHANGED/);
  const cleanup=fixture();cleanup.options.permissions=structuredClone(cleanup.options.permissions);
  cleanup.options.permissions.createdIdentity.ino='999999999999';
  assert.throws(()=>cleanup.verify(),assert.AssertionError);
});
