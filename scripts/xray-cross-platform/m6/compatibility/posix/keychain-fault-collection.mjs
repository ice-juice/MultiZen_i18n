/** Collection capability: fixed metadata reads and evidence writes only. No child_process/native adapter. */
import assert from 'node:assert/strict';
import {readFile,realpath} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {privateBytes} from './keychain-fault-admission.mjs';
import {decodeK2aArchive,decodeFaultOriginals} from './keychain-fault-archive.mjs';
import {FIXTURE_SOURCE_FILES} from './keychain-fixture-hooks.mjs';
import {validateFaultConfig,caseSpec,faultLayout,sameContext} from './keychain-fault-contract.mjs';
import {collectFault,RUN_ORIGINALS,EVIDENCE_ORIGINALS} from './keychain-fault-collect.mjs';
import {reduceFaultOriginals} from './keychain-fault-reduce.mjs';
import {digest} from './mac-keychain-compile.mjs';
import {stable} from './keychain-fixture-contract.mjs';
import {deadlineBudget,preserveOwnedFile} from './keychain-fault-io.mjs';
const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../../..');
export async function loadCollectionConfig(context,caseId,read=privateBytes){
  caseSpec(caseId);const marker=JSON.parse(await read(join(here,'evidence/keychain-fault',context.platformKey,caseId,'active.json')));sameContext(marker.context,context);
  assert.equal(marker.caseId,caseId);const paths=faultLayout(here,context,caseId,marker.executionId),config=JSON.parse(await read(join(paths.run,'config.json')));
  sameContext(config.context,context);validateFaultConfig(config,here);assert.equal(config.projectRoot,root);
  const {configSha256ForHooks,...body}=config;assert.equal(configSha256ForHooks,marker.configSha256);assert.equal(digest(stable(body)),configSha256ForHooks);return config;
}
export function metadataCollector(config,{budget=deadlineBudget(160000),read=privateBytes,write=preserveOwnedFile,decode=decodeFaultOriginals,archive=decodeK2aArchive}={}){
  const {paths}=validateFaultConfig(config,here),allowed=new Set([...RUN_ORIGINALS.map(name=>join(paths.run,name)),...EVIDENCE_ORIGINALS.map(name=>join(paths.outputDir,name)),
    ...[...RUN_ORIGINALS,...EVIDENCE_ORIGINALS].map(name=>join(paths.outputDir,'originals',name))]);
  const outputAllowed=new Set(['collection.json','reduction.json',...[...RUN_ORIGINALS,...EVIDENCE_ORIGINALS].map(name=>'originals/'+name)].map(name=>join(paths.outputDir,name)));
  const readPrivate=(path,limit)=>{assert.ok(allowed.has(path),'FAULT_COLLECTION_READ_SCOPE');return budget.run(()=>read(path,limit));};
  const save=(path,bytes)=>{assert.ok(outputAllowed.has(path),'FAULT_COLLECTION_WRITE_SCOPE');return budget.run(()=>write(path,bytes,{checkpoint:budget.remaining}));};
  return Object.freeze({readPrivate,writeExclusive:save,writeCollection:save,
    validateArchive:(_name,bytes)=>budget.run(()=>archive(bytes,{checkpoint:budget.remaining})),
    reduce:async(_config,report)=>{assert.deepEqual(_config,config);const raw={};
      for(const [name,ref]of Object.entries(report.originals))if(ref.path){assert.ok([...RUN_ORIGINALS,...EVIDENCE_ORIGINALS].includes(name));assert.equal(ref.path,'originals/'+name);
        raw[name]=await readPrivate(join(paths.outputDir,ref.path),name.endsWith('.zip')?24*1024*1024:2*1024*1024);}
      const decoded=await budget.run(()=>decode(raw,{checkpoint:budget.remaining}));const result=reduceFaultOriginals(report,raw,decoded);
      await save(join(paths.outputDir,'reduction.json'),JSON.stringify(result,null,2)+'\n');return result;}});
}
export async function collectMetadata(context,caseId,{budget=deadlineBudget(160000)}={}){
  const config=await budget.run(()=>loadCollectionConfig(context,caseId));
  // Compare the actual parser/reducer source bytes; collection does not invoke Git,
  // inspect products, run helpers, observe processes, signal, or recover anything.
  for(const name of FIXTURE_SOURCE_FILES){const path=join(here,name),key='scripts/xray-cross-platform/m6/compatibility/posix/'+name;
    assert.equal(await realpath(path),path);assert.equal(digest(await budget.run(()=>readFile(path))),config.sourceSha256[key],'FAULT_COLLECTION_SOURCE_CHANGED');}
  const io=metadataCollector(config,{budget}),report={schemaVersion:1,kind:'M6_MAC_KEYCHAIN_FAULT_CASE',context,caseId,
    executionId:config.fault.executionId,expectedOutcome:'RESTORATION_VERIFIED',...await collectFault(config,here,io)};
  const output=join(dirname(config.output),'collection.json');try{const result=await io.reduce(config,report);await io.writeCollection(output,JSON.stringify({...report,status:result.status,independentReduction:result},null,2)+'\n');return result;}
  catch(error){await io.writeCollection(output,JSON.stringify({...report,status:'FAIL_RECOVERY_UNKNOWN',restoreVerified:false,businessAcceptanceGranted:false,publicationAuthorized:false,error:String(error.message).slice(0,160)},null,2)+'\n');throw error;}
}
