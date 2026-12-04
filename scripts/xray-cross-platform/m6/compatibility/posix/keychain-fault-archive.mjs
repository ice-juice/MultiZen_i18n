/** Metadata-only ZIP/XML decoder. No subprocess, network, Keychain or package execution. */
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {dirname,resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PROOF_FILES} from './keychain-fault-admission.mjs';
import {digest} from './mac-keychain-compile.mjs';
import {validateCreationChain,TRANSITION_FILES} from './keychain-fault-identity.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../../../../..');
const dependency=createRequire(join(root,'apps/desktop/package.json'));
export function parseMetadataPlist(bytes){assert.ok(bytes&&bytes.length<=2*1024*1024);const text=bytes.toString('utf8');
  assert.ok(!/<!ENTITY|<data[\s>]/i.test(text),'FAULT_XML_ENTITY_OR_BINARY_REFUSED');return dependency('plist').parse(text);}
export function verifyConfigPlist(config,bytes){assert.deepEqual(parseMetadataPlist(bytes),config,'K2A_CONFIG_REPRESENTATION_CHANGED');}
export function validateMetadataPlists(raw){
  const parse=parseMetadataPlist,config=JSON.parse(raw['config.json']);verifyConfigPlist(config,raw['config.plist']);
  for(const name of ['keychain-create-intent.plist','created-keychain.plist'])assert.ok(raw[name]?.length>0&&raw[name].length<16384,'K2A_CREATION_MARKER_LIMIT');
  const intent=parse(raw['keychain-create-intent.plist']),created=parse(raw['created-keychain.plist']);
  for(const [value,kind]of [[intent,'M6_PRIVATE_KEYCHAIN_CREATE_INTENT'],[created,'M6_PRIVATE_KEYCHAIN_CREATED_IDENTITY']]){
    assert.equal(value.kind,kind);assert.equal(value.schemaVersion,1);assert.equal(value.uid,config.uid);assert.equal(value.keychainPath,config.keychainPath);
    assert.equal(value.configSha256,config.configSha256ForHooks);assert.equal(value.helperSha256,config.helperSha256);}
  const identity=created.identity;assert.equal(created.apiReturnedSuccess,true);assert.equal(identity.path,config.keychainPath);assert.equal(identity.apiPath,config.keychainPath);
  assert.equal(identity.uid,config.uid);assert.equal(identity.nlink,1);assert.ok(Number.isInteger(identity.mode)&&identity.mode>=0&&identity.mode<=0o7777);
  for(const field of ['dev','ino'])assert.match(identity[field],/^(0|[1-9][0-9]*)$/);
  const fixture=JSON.parse(raw['fixture.json']),permissions=fixture.creationPermissions;assert.equal(permissions.status,'PASS_EXACT_CREATED_KEYCHAIN_PERMISSIONS');
  assert.deepEqual(permissions.createdIdentity,identity);assert.equal(permissions.observedMode,identity.mode);assert.equal(permissions.securedMode,0o600);
  assert.deepEqual(permissions.keychain,Object.fromEntries(Object.entries({...identity,mode:0o600}).filter(([name])=>name!=='nlink')));
  validateCreationChain(config,raw,parse,identity,{identities:fixture.identities,sealedAudit:fixture.sealedAudit,permissions:raw['cleanup.json']?JSON.parse(raw['cleanup.json']).creationPermissions:undefined});return config;
}
export async function decodeK2aArchive(bytes,{checkpoint=()=>{}}={}){
  checkpoint();assert.ok(bytes.length>0&&bytes.length<=24*1024*1024,'K2A_ARCHIVE_LIMIT');const yauzl=dependency('yauzl');
  const zip=await new Promise((yes,no)=>yauzl.fromBuffer(bytes,{lazyEntries:true,validateEntrySizes:true,strictFileNames:true},(error,value)=>error?no(error):yes(value)));
  const allowed=new Set([...PROOF_FILES,'proof.json']),raw={};let total=0;
  try{await new Promise((yes,no)=>{
    const fail=error=>{zip.close();no(error);};zip.on('error',fail);zip.on('end',yes);
    zip.on('entry',entry=>{(async()=>{checkpoint();assert.ok(allowed.has(entry.fileName)&&!Object.hasOwn(raw,entry.fileName),'K2A_ARCHIVE_FIXED_NAMES');
      const kind=(entry.externalFileAttributes>>>16)&0o170000;assert.ok(kind===0||kind===0o100000);assert.equal(entry.generalPurposeBitFlag&1,0);
      assert.ok([0,8].includes(entry.compressionMethod));assert.ok(entry.uncompressedSize>0&&entry.uncompressedSize<=2*1024*1024);
      total+=entry.uncompressedSize;assert.ok(total<=16*1024*1024);const stream=await new Promise((a,b)=>zip.openReadStream(entry,(error,value)=>error?b(error):a(value)));
      const chunks=[];let length=0;for await(const chunk of stream){checkpoint();length+=chunk.length;assert.ok(length<=entry.uncompressedSize);chunks.push(chunk);}
      assert.equal(length,entry.uncompressedSize);raw[entry.fileName]=Buffer.concat(chunks);zip.readEntry();})().catch(fail);});zip.readEntry();});
  }finally{zip.close();}
  assert.deepEqual(Object.keys(raw).sort(),[...allowed].sort());const proof=JSON.parse(raw['proof.json']);assert.deepEqual(Object.keys(proof.originals).sort(),[...PROOF_FILES].sort());
  for(const name of PROOF_FILES)assert.equal(digest(raw[name]),proof.originals[name],'K2A_PROOF_HASH');validateMetadataPlists(raw);checkpoint();return raw;
}
export async function decodeFaultOriginals(raw,options){
  const decoded={};for(const target of ['darwin-x64','darwin-arm64']){const archive=raw['intake-'+target+'.zip'],values=await decodeK2aArchive(archive,options);
    decoded[target]={archiveSha256:digest(archive),proofSha256:digest(values['proof.json']),proof:JSON.parse(values['proof.json']),
      originals:Object.fromEntries(PROOF_FILES.map(name=>[name,digest(values[name])]))};}
  validateMetadataPlists(raw);decoded._localPlists=Object.fromEntries(['config.json','config.plist','fixture.json','keychain-create-intent.plist','created-keychain.plist',...TRANSITION_FILES].map(name=>[name,digest(raw[name])]));return decoded;
}
