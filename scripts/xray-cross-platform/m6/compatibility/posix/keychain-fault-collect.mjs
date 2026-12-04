/** Bounded fixed originals only. Never walks a directory or copies Keychains/userData/packages. */
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {digest} from './mac-keychain-compile.mjs';
import {validateFaultConfig} from './keychain-fault-contract.mjs';
export const RUN_ORIGINALS=Object.freeze(['config.json','config.plist','original.json','journal.json','sealed.json','sealed-ready.json','fixture-before-recovery.json',
  'keychain-create-intent.plist','created-keychain.plist',
  'cleanup.json','guardian.json','fault-checkpoint-ready.json','fault-checkpoint-journal.json','fault-injection.json','fault-release.json',
  'fault-release-consumed.json','fault-worker-ready.json','probe-0-A.json',...['owner','guardian','worker'].flatMap(role=>['fault-action-'+role+'.json','fault-stopped-'+role+'.json'])]);
export const EVIDENCE_ORIGINALS=Object.freeze(['environment.json','fixture.json','recovery.json','admission.json']);
export const COLLECTION_LIMITS=Object.freeze({fileBytes:2*1024*1024,totalBytes:16*1024*1024});
const forbidden=new Set(['password','secret','token','accessToken','refreshToken','privateKey','keychainBytes','rawPty','plaintext','ciphertext']);
export function validateNonSecretOriginal(name,bytes){
  assert.ok([...RUN_ORIGINALS,...EVIDENCE_ORIGINALS].includes(name),'FAULT_COLLECTION_PATH_NOT_ALLOWED');
  assert.ok(bytes.length>0&&bytes.length<=COLLECTION_LIMITS.fileBytes,'FAULT_COLLECTION_FILE_LIMIT');
  if(name.endsWith('.plist')){
    const text=bytes.toString('utf8');assert.ok(text.startsWith('<?xml')&&text.includes('<plist')&&!text.includes('<data>'),'FAULT_CONFIG_PLIST_SCHEMA');
    if(name!=='config.plist')assert.ok(bytes.length<16384,'FAULT_CREATION_MARKER_LIMIT');
    for(const key of forbidden)assert.ok(!text.includes('<key>'+key+'</key>'),'FAULT_COLLECTION_SECRET_FIELD');return;
  }
  const value=JSON.parse(bytes);assert.ok(value&&typeof value==='object'&&!Array.isArray(value),'FAULT_ORIGINAL_OBJECT_REQUIRED');
  const visit=(row,depth)=>{assert.ok(depth<=32,'FAULT_COLLECTION_DEPTH');if(row&&typeof row==='object')for(const [key,child]of Object.entries(row)){
    assert.ok(!forbidden.has(key),'FAULT_COLLECTION_SECRET_FIELD');visit(child,depth+1);}};visit(value,0);
}
export async function collectFault(config,here,io){
  const {paths}=validateFaultConfig(config,here),originals={};let totalBytes=0;
  for(const [base,names]of [[paths.run,RUN_ORIGINALS],[paths.outputDir,EVIDENCE_ORIGINALS]])for(const name of names){
    let bytes;try{bytes=await io.readPrivate(join(base,name),COLLECTION_LIMITS.fileBytes);}catch(error){if(error.code!=='ENOENT')throw error;
      originals[name]={status:'NOT_GENERATED',reason:'ABSENT_AT_COLLECTION'};continue;}
    validateNonSecretOriginal(name,bytes);totalBytes+=bytes.length;assert.ok(totalBytes<=COLLECTION_LIMITS.totalBytes,'FAULT_COLLECTION_TOTAL_LIMIT');
    const path='originals/'+name;await io.writeExclusive(join(paths.outputDir,path),bytes);originals[name]={path,sha256:digest(bytes),bytes:bytes.length};
  }
  return {originals,totalBytes,privateKeychainCollected:false,businessDataCollected:false,packageBytesCollected:false,rawPtyCollected:false};
}
