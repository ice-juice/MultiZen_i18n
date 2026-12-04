import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256, stable, validateIdentities, validateAcl, validateSelection, sealedPolicy, validateFinal,validateAccessTemplate,validateMemoryAccessProbe,validateTransitionAudit } from './keychain-fixture-contract.mjs';
const identities = ['A','B','D'].map((role,i) => { const cdhash = String(i+1).repeat(40), requirementHex = 'abcd' + String(i+1).repeat(8);
  return { role, bundle: '/owned/'+role+'.app', signatureValid: true, adHoc: true, identifier: 'com.multizen.desktop', cdhash,
    requirementHex, requirementSha256: sha256(Buffer.from(requirementHex,'hex')), requirementText: `cdhash H"${cdhash}"` }; });
const prompt = { kind: 'PROMPT', slots: [{word:3},{data:'0000000000000000'},{data:'4100'}] };
const threshold = rows => ({kind:'THRESHOLD',slots:[{word:1},{word:1},{word:rows.length+1}, ...rows.map(x=>({list:{kind:'CODE_SIGNATURE',requirementValid:true,signatureTypeSupported:true,
  slots:[{word:2},{word:1},{data:'11'.repeat(20)},{data:'2f4100'},{data:x.requirementHex}]}})), {list:prompt}]});
const acl = () => ({owner:{delegate:false,subject:threshold([])},entries:[{delegate:false,authorizations:['DECRYPT'],subject:threshold(identities)},
  {delegate:false,authorizations:['PARTITION_ID'],subject:{kind:'PARTITION',slots:[],payload:{Partitions:identities.map(x=>'cdhash:'+x.cdhash)}}}]});
test('partition transition verifies exact item and ACL before default/search selection and never treats it as a sealed audit',()=>{
  const config={keychainPath:'/owned/private.keychain-db',label:'m6-keychain-fixture',uid:501};
  const base={passwordDataRead:false,itemCount:1,legacyItemCount:0,service:'MultiZen Safe Storage',account:'MultiZen Key',label:config.label,
    keychain:{path:config.keychainPath,apiPath:config.keychainPath,uid:501,mode:0o600},persistentReferenceSha256:'a'.repeat(64),acl:acl()};
  validateTransitionAudit(base,identities,config);
  for(const mutate of [v=>v.passwordDataRead=true,v=>v.itemCount=2,v=>v.legacyItemCount=1,v=>v.label='foreign',
    v=>v.keychain.path='/foreign',v=>v.keychain.uid=502,v=>v.keychain.mode=0o644,v=>delete v.persistentReferenceSha256,
    v=>v.acl.entries[1].subject.payload.Partitions.push('apple-tool:'),v=>v.acl.entries[0].authorizations=['ANY']]) {
    const value=structuredClone(base);mutate(value);assert.throws(()=>validateTransitionAudit(value,identities,config));
  }
  const changed={...base,persistentReferenceSha256:'b'.repeat(64)};
  assert.notEqual(stable(sealedPolicy(base)),stable(sealedPolicy(changed)),'sealed persistent identity may not drift');
});
function template(probe=false) {
  const narrowed=acl(),partitionIds=(probe?[identities[0]]:identities).map(x=>'cdhash:'+x.cdhash);
  if(probe){narrowed.entries[0].subject=threshold([identities[0],identities[0],identities[0]]);narrowed.entries[1].subject.payload.Partitions=partitionIds;}
  return {status:probe?'PASS_MEMORY_ACCESS_TEMPLATE_ONLY':'PASS_EXACT_NATIVE_ACCESS_TEMPLATE',productIdentitiesTested:!probe,keychainCreated:false,
    ownerUnchanged:true,unlimitedEncryptRemoved:true,decryptOnly:true,exactPartitionList:true,partitionIds,...(probe?{selfCdhash:identities[0].cdhash}:{}),initialComponents:[
      {index:0,role:'owner',appsNull:false,appCount:0,rightsMask:1,promptFlags:0},
      {index:1,role:'remove-encrypt',appsNull:true,appCount:0,rightsMask:2,promptFlags:0},
      {index:2,role:'limited',appsNull:false,appCount:3,rightsMask:252,promptFlags:0}],acl:narrowed};
}
test('the prompt-only owner and DECRYPT rights are preserved with exactly the three product partitions',()=>{
  validateAccessTemplate(template(),identities);
  for(const mutate of [v=>v.initialComponents[0].appsNull=true,v=>v.initialComponents[0].appCount=3,v=>v.initialComponents[2].appCount=0,
    v=>v.initialComponents[2].appsNull=true,v=>v.initialComponents[2].rightsMask|=256,v=>v.initialComponents[1].role='owner',
    v=>v.initialComponents[0].promptFlags=1,v=>v.ownerUnchanged=false,v=>v.acl.entries.push(v.acl.entries[0]),
    v=>v.acl.entries[0].authorizations=['ANY'],v=>v.acl.entries[0].subject.slots[3].list.slots[4].data=identities[1].requirementHex,
    v=>v.acl.owner.subject=threshold([identities[0]]),v=>v.acl.entries.pop(),v=>v.exactPartitionList=false,
    v=>v.acl.entries[1].subject.payload.Partitions.push('apple-tool:'),v=>v.partitionIds=['cdhash:'+'0'.repeat(40)]]) {
    const value=template();mutate(value);assert.throws(()=>validateAccessTemplate(value,identities));
  }
  const unseeded=template();unseeded.acl.entries=unseeded.acl.entries.slice(0,1);
  assert.throws(()=>validateAccessTemplate(unseeded,identities),'The updater command cannot create a missing partition entry');
});
test('early memory-only API probing uses explicit self references and never grants product identity or K2 acceptance',()=>{
  const value=template(true);assert.deepEqual(validateMemoryAccessProbe(value),{status:'PASS_MEMORY_ACCESS_TEMPLATE_ONLY',productIdentitiesTested:false,keychainCreated:false});
  assert.throws(()=>validateAccessTemplate(value,identities));
  for(const mutate of [v=>v.productIdentitiesTested=true,v=>v.keychainCreated=true,v=>v.status='PASS_NATIVE_FIXTURE_GATE',
    v=>v.acl.entries[0].subject.slots[4].list.slots[4].data=identities[1].requirementHex,v=>v.acl.owner.subject.kind='ANY',
    v=>v.acl.entries.pop(),v=>v.partitionIds.push('apple-tool:'),v=>v.selfCdhash='0'.repeat(40)]) {
    const bad=template(true);mutate(bad);assert.throws(()=>validateMemoryAccessProbe(bad));
  }
});
test('normalized fixture digests use fixed ASCII key order independent of ICU locale',()=>{
  const value={'a_path':4,'a-path':3,'Z/path':2,'A/path':1,'nested':{'z':2,'A':1}};
  assert.equal(stable(value),'{"A/path":1,"Z/path":2,"a-path":3,"a_path":4,"nested":{"A":1,"z":2}}');
});
test('accept exact native DR and partition identities and reject broad requirements',()=>{
  validateIdentities(identities); validateAcl(acl(),identities);
  const bad=structuredClone(identities);bad[0].requirementText='identifier "com.multizen.desktop"'; assert.throws(()=>validateIdentities(bad));
});
test('reject extra trusted identity, legacy-only signed subject, ANY rights and broad partitions',()=>{
  for(const mutate of [x=>x.entries[0].subject.slots.splice(3,0,x.entries[0].subject.slots[3]),
    x=>x.entries[0].subject.slots[3].list.slots.pop(),x=>x.entries[0].authorizations.push('ANY'),
    x=>x.entries[0].authorizations=[],x=>x.entries[1].subject.payload.Partitions.push('apple-tool:'),
    x=>x.owner.subject={kind:'ANY',slots:[]}]) {const x=acl();mutate(x);assert.throws(()=>validateAcl(x,identities));}
});
test('effective lookup accounts for common and rejects preceding dynamic or changed default',()=>{
  const privateItem={path:'/owned/test.keychain-db',dev:'1',ino:'2'}, common={path:'/Library/System.keychain',dev:'1',ino:'3'};
  const original={common:[common],system:[common]}, current={dynamic:[],common:[common],system:[common],user:[privateItem],effective:[privateItem,common],userDefault:privateItem,effectiveDefault:privateItem};
  validateSelection(current,original,privateItem.path);
  assert.throws(()=>validateSelection({...current,dynamic:[common]},original,privateItem.path));
  assert.throws(()=>validateSelection({...current,effective:[privateItem]},original,privateItem.path));
  assert.throws(()=>validateSelection({...current,userDefault:common},original,privateItem.path));
});
test('policy comparison excludes OS integrity bookkeeping but includes permissions',()=>{
  const a={acl:acl(),itemCount:1,legacyItemCount:0};const b=structuredClone(a);
  b.acl.entries.push({delegate:false,authorizations:['INTEGRITY'],subject:{kind:'INTEGRITY',slots:[{data:'ffff'}]}});
  assert.deepEqual(sealedPolicy(a),sealedPolicy(b));b.acl.entries[0].authorizations=['ANY'];assert.notDeepEqual(sealedPolicy(a),sealedPolicy(b));
});
test('missing restoration, unknown cleanup, retries, absent denial and a bypass cannot pass',()=>{
  const privateItem={path:'/owned/private.keychain-db'},login={path:'/login.keychain-db'},original={dynamic:[],common:[],system:[],user:[login],effective:[login],userDefault:login,effectiveDefault:login};
  const sealedAudit={passwordDataRead:false,itemCount:1,legacyItemCount:0,service:'MultiZen Safe Storage',account:'MultiZen Key',label:'m6-test',
    keychain:privateItem,firstMatchKeychain:privateItem,snapshot:{...original,user:[privateItem],effective:[privateItem],userDefault:privateItem,effectiveDefault:privateItem},acl:acl(),
    nativeSettings:{noTimeout:true,lockOnSleep:false,exitCode:0,rawTextSha256:'a'.repeat(64)}};
  const cleanup={restoreVerified:true,privateKeychainDeletionVerified:true,allOwnedActorsStopped:true,guardianObservedCompletion:true,restoredConfiguration:original};
  const good={scenario:'m6-macos-preprovisioned-private-keychain-v1',preprovisionedBeforeBusiness:true,identities,
    applicationFirstSystemItemCreateCovered:false,existingLoginItemUpgradeCovered:false,developerIdNoPromptCovered:false,mode:'gate',
    nativeGate:{status:'PASS_NATIVE_FIXTURE_GATE',probes:['A','B','D','A'].map(role=>({role,status:'PASS_REAL_SAFESTORAGE',cleanup:{confirmed:true},requestCount:1,mockKeychain:false,passwordStorePresent:false})),
      denied:{returnedBytes:0,status:'PASS_UNAUTHORIZED_READ_DENIED'}},policyUnchangedWhileSealed:true,cleanupErrors:[],
    cleanup,originalKeychainConfiguration:original,sealedAudit,guardianEvidence:{status:'PASS_INDEPENDENT_RESTORE_OBSERVATION',cleanup}};
  validateFinal(good);
  for(const mutate of [x=>delete x.cleanup.restoreVerified,x=>x.cleanup.allOwnedActorsStopped=null,x=>x.cleanup.guardianObservedCompletion=false,
    x=>x.nativeGate.probes[0].requestCount=2,x=>x.nativeGate.denied.returnedBytes=24,x=>x.nativeGate.probes[0].mockKeychain=true,
    x=>x.applicationFirstSystemItemCreateCovered=true,x=>x.cleanupErrors.push('unknown'),x=>x.policyUnchangedWhileSealed=false,
    x=>x.sealedAudit.nativeSettings.lockOnSleep=true,x=>x.cleanup.restoredConfiguration={},x=>delete x.guardianEvidence]) {
    const bad=structuredClone(good);mutate(bad);assert.throws(()=>validateFinal(bad));
  }
  const business={...good,mode:'business',business:[{name:'roundtrip',exitCode:0,fixtureHooksVerified:true},{name:'disabled',exitCode:0,fixtureHooksVerified:true}]};
  validateFinal(business);business.business[0].fixtureHooksVerified=false;assert.throws(()=>validateFinal(business));
});
