/** Decode one fixed K2b metadata artifact; independently reject repaired failures. No extraction or execution. */
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {dirname,resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {BUSINESS_LIMITS} from './keychain-business-prerequisites.mjs';
import {UUID,sameContext} from './keychain-fault-contract.mjs';
import {RUN_ORIGINALS,EVIDENCE_ORIGINALS,validateNonSecretOriginal} from './keychain-fault-collect.mjs';
import {decodeFaultOriginals} from './keychain-fault-archive.mjs';
import {reduceFaultOriginals} from './keychain-fault-reduce.mjs';
import {sha256 as digest} from './keychain-fixture-contract.mjs';
const require=createRequire(join(resolve(dirname(fileURLToPath(import.meta.url)),'../../../../..'),'apps/desktop/package.json'));
const ROOT_FILES=Object.freeze([...EVIDENCE_ORIGINALS,'case-report.json','collection.json','reduction.json']);
export async function decodeBusinessFaultArtifact(bytes,{context,caseId,k2aRunId,checkpoint=()=>{},frozen=false}){
  assert.ok(bytes.length>0&&bytes.length<=BUSINESS_LIMITS.faultZip);checkpoint();const yauzl=require('yauzl'),rawFiles={},allowedOriginals=new Set([...RUN_ORIGINALS,...EVIDENCE_ORIGINALS]);
  const zip=await new Promise((yes,no)=>yauzl.fromBuffer(bytes,{lazyEntries:true,validateEntrySizes:true,strictFileNames:true},(error,value)=>error?no(error):yes(value)));
  let executionId,total=0,count=0;try{await new Promise((yes,no)=>{const fail=error=>{zip.close();no(error);};zip.on('error',fail);zip.on('end',yes);
    zip.on('entry',entry=>{(async()=>{checkpoint();assert.ok(++count<=allowedOriginals.size+ROOT_FILES.length);const parts=entry.fileName.split('/');assert.match(parts[0],UUID);
      executionId??=parts[0];assert.equal(parts[0],executionId,'K3_MULTIPLE_FAULT_EXECUTIONS');const name=parts.slice(1).join('/');
      assert.ok(parts.length===2&&ROOT_FILES.includes(parts[1])||parts.length===3&&parts[1]==='originals'&&allowedOriginals.has(parts[2]),'K3_FAULT_ARCHIVE_FIXED_PATH');
      assert.ok(!Object.hasOwn(rawFiles,name),'K3_FAULT_ARCHIVE_DUPLICATE');const mode=(entry.externalFileAttributes>>>16)&0o170000;assert.ok(mode===0||mode===0o100000);
      assert.equal(entry.generalPurposeBitFlag&1,0);assert.ok([0,8].includes(entry.compressionMethod));const max=name.endsWith('.zip')?BUSINESS_LIMITS.k2aZip:BUSINESS_LIMITS.json;
      assert.ok(entry.uncompressedSize>0&&entry.uncompressedSize<=max);total+=entry.uncompressedSize;assert.ok(total<=BUSINESS_LIMITS.faultExpanded);
      const stream=await new Promise((a,b)=>zip.openReadStream(entry,(error,value)=>error?b(error):a(value))),chunks=[];let length=0;
      for await(const chunk of stream){checkpoint();length+=chunk.length;assert.ok(length<=entry.uncompressedSize);chunks.push(chunk);}assert.equal(length,entry.uncompressedSize);
      rawFiles[name]=Buffer.concat(chunks);zip.readEntry();})().catch(fail);});zip.readEntry();});}finally{zip.close();}
  for(const name of ROOT_FILES)assert.ok(rawFiles[name],'K3_MISSING_FAULT_ROOT_ORIGINAL:'+name);
  const report=JSON.parse(rawFiles['case-report.json']),collection=JSON.parse(rawFiles['collection.json']),savedReduction=JSON.parse(rawFiles['reduction.json']),originals={};
  for(const wrapper of [report,collection]){assert.equal(wrapper.status,'PASS_RECOVERY_VERIFIED','K3_ORIGINAL_FAULT_REPORT_NOT_PASS');sameContext(wrapper.context,context);
    assert.equal(wrapper.schemaVersion,1);assert.equal(wrapper.kind,'M6_MAC_KEYCHAIN_FAULT_CASE');
    assert.equal(wrapper.caseId,caseId);assert.equal(wrapper.executionId,executionId);assert.equal(wrapper.expectedOutcome,'RESTORATION_VERIFIED');}
  assert.equal(report.checkpointConfirmed,true);assert.equal(report.faultObserved,true);assert.equal(report.originalFixtureModified,false);assert.equal(report.restoreVerified,true);
  for(const name of ['businessAcceptanceGranted','publicationAuthorized','writeIntentApiWindowsCovered'])assert.equal(report[name],false);
  assert.deepEqual(collection.originals,report.originals,'K3_LATE_REPAIR_CANNOT_UPGRADE_ORIGINAL_FAULT');
  assert.deepEqual(Object.keys(report.originals).sort(),[...allowedOriginals].sort(),'K3_EXACT_ORIGINAL_GRAPH_REQUIRED');
  for(const [name,ref]of Object.entries(report.originals)){assert.ok(allowedOriginals.has(name));if(ref.path){assert.equal(ref.path,'originals/'+name);assert.ok(rawFiles[ref.path]);originals[name]=rawFiles[ref.path];validateNonSecretOriginal(name,originals[name]);}
    else assert.equal(rawFiles['originals/'+name],undefined,'K3_UNREFERENCED_FAULT_ORIGINAL');}
  assert.deepEqual(Object.keys(rawFiles).filter(name=>name.startsWith('originals/')).sort(),Object.keys(originals).map(name=>'originals/'+name).sort());
  for(const name of EVIDENCE_ORIGINALS)assert.deepEqual(rawFiles[name],originals[name],'K3_ROOT_ORIGINAL_MISMATCH');
  const manifest=JSON.parse(originals['intake-admission.json']);assert.equal(manifest.prerequisiteRunId,k2aRunId,'K3_FAULT_USED_DIFFERENT_K2A');
  if (frozen) {
    const producer = JSON.parse(originals['prerequisite-' + context.platformKey + '-config.json']);
    const current = JSON.parse(originals['config.json']);
    assert.equal(manifest.apiRun.path,'.github/workflows/release.yml');
    assert.deepEqual(current.receiptSha256, producer.receiptSha256, 'FROZEN_RECEIPTS_CHANGED');
    const inventories = config => config.bundles.map(row => [row.role, row.inventorySha256]);
    assert.deepEqual(inventories(current), inventories(producer), 'FROZEN_APPLICATION_CHANGED');
  }
  const decoded=await decodeFaultOriginals(originals,{checkpoint}),computed=reduceFaultOriginals(report,originals,decoded);assert.equal(computed.status,'PASS_RECOVERY_VERIFIED');
  assert.deepEqual(savedReduction,computed);assert.deepEqual(report.independentReduction,computed);assert.deepEqual(collection.independentReduction,computed);
  return {context,caseId,executionId,status:computed.status,originalReportSha256:digest(rawFiles['case-report.json']),collectionSha256:digest(rawFiles['collection.json']),
    reductionSha256:digest(rawFiles['reduction.json']),sourceSha256:JSON.parse(originals['config.json']).sourceSha256,
    k2aArtifacts:manifest.artifacts,k2aRunAttempt:manifest.prerequisiteRunAttempt,businessAcceptanceGranted:false,publicationAuthorized:false};
}
