/** Pure original-byte identity-chain verifier shared by export, intake and fault reduction. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {validateAcl} from './keychain-fixture-contract.mjs';
export const TRANSITION_OPERATIONS=Object.freeze(['create-item','set-settings','partition']);
export const transitionName=(step,complete=false)=>{assert.ok(Number.isInteger(step)&&step>=1&&step<=3);return 'keychain-'+String(step).padStart(2,'0')+'-'+TRANSITION_OPERATIONS[step-1]+'-'+(complete?'complete':'intent')+'.plist';};
export const TRANSITION_FILES=Object.freeze(TRANSITION_OPERATIONS.flatMap((_,index)=>[transitionName(index+1),transitionName(index+1,true)]));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex'),keys=(value,names)=>assert.deepEqual(Object.keys(value).sort(),[...names].sort());
const IDENTITY_FIELDS=['path','apiPath','dev','ino','uid','mode','nlink'];
const ITEM_FIELDS=['service','account','label','itemCount','legacyItemCount','persistentReferenceSha256','acl'];
export function validateChainIdentity(value,config,{secured=true}={}){
  keys(value,IDENTITY_FIELDS);assert.equal(value.path,config.keychainPath);assert.equal(value.apiPath,config.keychainPath);assert.equal(value.uid,config.uid);
  assert.ok(Number.isSafeInteger(value.uid)&&value.uid>0);assert.equal(value.nlink,1);assert.ok(Number.isInteger(value.mode)&&value.mode>=0&&value.mode<=0o7777);
  if(secured)assert.equal(value.mode,0o600);for(const name of ['dev','ino'])assert.match(value[name],/^(0|[1-9][0-9]*)$/);return value;
}
export function itemFromAudit(audit){return Object.fromEntries(ITEM_FIELDS.map(name=>[name,audit[name]]));}
function item(value,config){keys(value,ITEM_FIELDS);assert.equal(value.service,'MultiZen Safe Storage');assert.equal(value.account,'MultiZen Key');assert.equal(value.label,config.label);
  assert.equal(value.itemCount,1);assert.equal(value.legacyItemCount,0);assert.match(value.persistentReferenceSha256,/^[a-f0-9]{64}$/);assert.ok(value.acl&&typeof value.acl==='object');}
function partition(before,after,expected,identities){
  assert.deepEqual(expected.slice().sort(),identities.map(value=>'cdhash:'+value.cdhash).sort());assert.equal(new Set(expected).size,3);
  const {acl:old,...oldItem}=before,{acl:next,...nextItem}=after;assert.deepEqual(nextItem,oldItem);assert.deepEqual(next.owner,old.owner);
  validateAcl(old,identities);validateAcl(next,identities);
  assert.deepEqual(next.entries.filter(entry=>entry.authorizations[0]==='DECRYPT'),old.entries.filter(entry=>entry.authorizations[0]==='DECRYPT'));
  const normalized=acl=>{const entry=structuredClone(acl.entries.find(row=>row.authorizations[0]==='PARTITION_ID'));
    // security reserializes the partition XML. Compare its parsed exact policy and
    // slot structure, not formatting bytes; owner and DECRYPT remain byte-exact metadata.
    entry.subject.slots=entry.subject.slots.map(slot=>{if(!Object.hasOwn(slot,'data'))return slot;
      assert.match(slot.data,/^(?:[a-f0-9]{2})+$/);assert.ok(slot.data.length<=131072);return {...slot,data:'parsed-partition-payload'};});
    entry.subject.payload.Partitions.sort();return entry;};
  assert.deepEqual(normalized(next),normalized(old),'PARTITION_UPDATE_CHANGED_SEEDED_POLICY');
}
export function validateCreationChain(config,raw,parse,initialIdentity,{identities,sealedAudit,journalIdentity,permissions}={}){
  validateChainIdentity(initialIdentity,config,{secured:false});let previous={...initialIdentity,mode:0o600},previousItem,parent='created-keychain.plist';
  const binding={schemaVersion:1,keychainPath:config.keychainPath,uid:config.uid,configSha256:config.configSha256ForHooks,helperSha256:config.helperSha256},chain=[];
  for(const [index,operation]of TRANSITION_OPERATIONS.entries()){
    const step=index+1,intentName=transitionName(step),completeName=transitionName(step,true);
    for(const name of [intentName,completeName])assert.ok(Buffer.isBuffer(raw[name])&&raw[name].length>0&&raw[name].length<16384,'PRIVATE_TRANSITION_DURABILITY_GAP_UNKNOWN:'+name);
    const intent=parse(raw[intentName]),complete=parse(raw[completeName]),common={...binding,step,operation,previousRecordSha256:hash(raw[parent]),previousIdentity:previous};
    for(const [record,kind]of [[intent,'M6_PRIVATE_KEYCHAIN_TRANSITION_INTENT'],[complete,'M6_PRIVATE_KEYCHAIN_TRANSITION_COMPLETE']]){
      for(const [name,value]of Object.entries({...common,kind}))assert.deepEqual(record[name],value,'TRANSITION_CHAIN_CHANGED:'+name);}
    const intentFields=[...Object.keys(common),'kind',step===1?'expectedAcl':'itemBefore',...(step===3?['expectedPartitions']:[])];keys(intent,intentFields);
    keys(complete,[...Object.keys(common),'kind','intentSha256','identity','apiSucceeded','semanticChecksPassed','previousFileState','itemAfter',...(step===2?['settingsAfter']:[])]);
    assert.equal(complete.intentSha256,hash(raw[intentName]));assert.equal(complete.apiSucceeded,true);assert.equal(complete.semanticChecksPassed,true);
    const next=validateChainIdentity(complete.identity,config);assert.equal(next.dev,previous.dev);assert.equal(complete.previousFileState,previous.ino===next.ino?'same-inode':'unlinked');
    const observed=complete.itemAfter;item(observed,config);
    if(step===1){assert.deepEqual(observed.acl,intent.expectedAcl);assert.equal(observed.acl.entries.length,2);validateAcl(observed.acl,identities);}
    else{assert.deepEqual(intent.itemBefore,previousItem);assert.equal(observed.persistentReferenceSha256,previousItem.persistentReferenceSha256);
      if(step===2){assert.deepEqual(observed,previousItem);assert.deepEqual(complete.settingsAfter,{noTimeout:true,lockOnSleep:false});}
      else partition(previousItem,observed,intent.expectedPartitions,identities);}
    chain.push({step,operation,intentSha256:hash(raw[intentName]),completionSha256:hash(raw[completeName]),identity:next});
    previous=next;previousItem=observed;parent=completeName;
  }
  const fileIdentity=Object.fromEntries(Object.entries(previous).filter(([name])=>name!=='nlink'));
  if(sealedAudit){item(itemFromAudit(sealedAudit),config);assert.deepEqual(sealedAudit.keychain,fileIdentity,'SEALED_IDENTITY_NOT_LATEST_COMPLETION');
    assert.deepEqual(Object.fromEntries(ITEM_FIELDS.filter(name=>name!=='acl').map(name=>[name,sealedAudit[name]])),Object.fromEntries(ITEM_FIELDS.filter(name=>name!=='acl').map(name=>[name,previousItem[name]])));
    validateAcl(sealedAudit.acl,identities);const policy=acl=>({...acl,entries:acl.entries.filter(row=>row.authorizations[0]!=='INTEGRITY')});assert.deepEqual(policy(sealedAudit.acl),policy(previousItem.acl));}
  if(journalIdentity)assert.deepEqual(journalIdentity,fileIdentity,'FAULT_SEALED_JOURNAL_IDENTITY_CHANGED');
  if(permissions){assert.equal(permissions.status,'PASS_EXACT_CREATED_KEYCHAIN_PERMISSIONS');assert.deepEqual(permissions.createdIdentity,previous);assert.equal(permissions.observedMode,0o600);
    assert.equal(permissions.securedMode,0o600);assert.deepEqual(permissions.keychain,fileIdentity);}
  return {count:3,initialIdentity:structuredClone(initialIdentity),identity:previous,item:previousItem,chain,latestRecordSha256:hash(raw[parent])};
}
