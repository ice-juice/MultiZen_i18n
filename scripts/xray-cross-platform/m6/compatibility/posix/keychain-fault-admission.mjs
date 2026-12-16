/** Two-architecture originals + this job's normal K2a; never admits another runner's package paths. */
import assert from 'node:assert/strict';
import {readFile,lstat,realpath,open} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join,dirname,relative} from 'node:path';
import {digest,bindSources,bounded} from './mac-keychain-compile.mjs';
import {validateK2aPair,sameContext,FAULT_SOURCE_FILES,validateFaultContext} from './keychain-fault-contract.mjs';
import {FIXTURE_SOURCE_FILES,validateFixtureBinding} from './keychain-fixture-hooks.mjs';
import {recoveryLayout,validateRecoveryBinding} from './keychain-fixture-ci.mjs';
import {validateFinal,sealedPolicy} from './keychain-fixture-contract.mjs';
import {inventory,inventoryHash} from './mac-package.mjs';
import {TRANSITION_FILES} from './keychain-fault-identity.mjs';
export const PROOF_FILES=Object.freeze(['fixture.json','environment.json','recovery.json','config.json','config.plist','sealed-ready.json','sealed.json','original.json','cleanup.json','guardian.json','keychain-create-intent.plist','created-keychain.plist',...TRANSITION_FILES]);
export async function privateBytes(path,limit=8*1024*1024){
  const before=await lstat(path);assert.ok(before.isFile()&&!before.isSymbolicLink()&&before.nlink===1&&before.size>0&&before.size<=limit,'FAULT_REGULAR_BOUNDED_FILE');
  assert.equal(before.uid,process.getuid());assert.equal(before.mode&0o077,0);assert.equal(await realpath(path),path);
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);let data;
  try{const opened=await handle.stat();for(const key of ['dev','ino','size','mtimeMs','uid','mode','nlink'])assert.equal(opened[key],before[key],'FAULT_OPENED_FILE_CHANGED');data=await handle.readFile();}
  finally{await handle.close();}
  const after=await lstat(path);for(const key of ['dev','ino','size','mtimeMs','uid','mode','nlink'])assert.equal(after[key],before[key],'FAULT_FILE_CHANGED_WHILE_READ');
  assert.equal(data.length,before.size);return data;
}
export async function imageBytes(path){
  const before=await lstat(path);assert.ok(before.isFile()&&!before.isSymbolicLink()&&before.nlink===1&&before.size>0&&before.size<=128*1024*1024,'FAULT_IMAGE_FILE');
  assert.equal(before.mode&0o022,0);assert.equal(await realpath(path),path);const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);let data;
  try{const opened=await handle.stat();for(const key of ['dev','ino','size','mtimeMs','uid','mode','nlink'])assert.equal(opened[key],before[key],'FAULT_OPENED_IMAGE_CHANGED');data=await handle.readFile();}
  finally{await handle.close();}
  const after=await lstat(path);for(const key of ['dev','ino','size','mtimeMs','uid','mode','nlink'])assert.equal(after[key],before[key],'FAULT_IMAGE_CHANGED_WHILE_READ');assert.equal(data.length,before.size);return data;
}
export async function verifyPythonImages(config,{readImage=imageBytes,canonical=realpath}={}){
  assert.equal(config.pythonExecutable,config.pythonIdentity.launcher.path,'FAULT_PYTHON_LAUNCHER_CHANGED');
  for(const name of ['launcher','runtime']){const image=config.pythonIdentity[name];assert.match(image.sha256,/^[a-f0-9]{64}$/);
    assert.equal(await canonical(image.path),image.path,'FAULT_PYTHON_IMAGE_ALIAS');assert.equal(digest(await readImage(image.path)),image.sha256,'FAULT_PYTHON_IMAGE_CHANGED:'+name);}
  return config.pythonExecutable;
}
export async function inspectFaultPackage(row,config,here,{execute=bounded,within=work=>work()}={}){
  assert.ok(['A','B','D'].includes(row.role));assert.equal(row.executable,join(row.bundle,'Contents/MacOS/MultiZen'));
  const receiptPath=row.role==='A'?join(here,'evidence/ci',config.context.platformKey,'baseline-build.json'):join(here,'../disabled-macos/evidence',config.context.platformKey,'preparation.json');
  const bytes=await within(()=>readFile(receiptPath));assert.ok(bytes.length<2*1024*1024);assert.equal(digest(bytes),config.receiptSha256[row.role==='A'?'a':'d'],'FAULT_PREPARATION_RECEIPT_CHANGED');
  const receipt=JSON.parse(bytes),evidence=row.role==='B'?receipt.baseBinding.package:receipt.package;
  if(config.frozenProducer){
    assert.equal(row.bundle,join(here,'.runtime/frozen-apps',config.context.platformKey,row.role,'MultiZen.app'));
    assert.equal(config.frozenProducer.sourceCommit,config.context.sourceCommit);
    assert.equal(receipt.runId,config.frozenProducer.runId);
    assert.equal(receipt.runAttempt,config.frozenProducer.runAttempt);
  }else if(row.role==='A'||row.role==='D')assert.equal(receipt.app,row.bundle);
  assert.equal(evidence.platformKey,config.context.platformKey);assert.equal(evidence.bundleInventorySha256,row.inventorySha256);
  // The current K2a admitted these exact receipts. Rehash every byte/link/execute bit;
  // never rebuild/import a runtime verifier or execute packaged code during inspection.
  const files=await within(()=>inventory(row.bundle,config.context.arch));assert.equal(inventoryHash(files),row.inventorySha256,'FAULT_FULL_PACKAGE_CHANGED');
  const entry=name=>{const matches=files.filter(value=>value.path===name);assert.equal(matches.length,1);assert.equal(matches[0].type,'file');return matches[0];};
  assert.equal(entry('Contents/MacOS/MultiZen').sha256,evidence.executableSha256);assert.equal(entry('Contents/Resources/app.asar').sha256,evidence.appAsarSha256);
  const signed=[['bundle',row.bundle]];
  if(row.role!=='A'){
    const manifest=JSON.parse(await within(()=>readFile(join(row.bundle,'Contents/Resources/xray/manifest.runtime.json'))));
    for(const role of ['core','host']){assert.match(manifest[role].file,/^[A-Za-z0-9._-]+$/);assert.ok(!['.','..'].includes(manifest[role].file));
      const path='Contents/Resources/xray/'+manifest[role].file;assert.equal(entry(path).sha256,evidence[role+'Sha256']);signed.push([role,join(row.bundle,path)]);}
  }
  const checks=[];for(const [role,path]of signed){const verify=await execute('/usr/bin/codesign',['--verify',...(role==='bundle'?['--deep']:[]),'--strict',path],{timeout:90000,max:65536});assert.equal(verify.code,0);
    const details=await execute('/usr/bin/codesign',['--display','--verbose=4',path],{timeout:30000,max:65536});assert.equal(details.code,0);assert.match(details.stdout+details.stderr,/^Signature=adhoc\r?$/m);
    if(role==='bundle')assert.match(details.stdout+details.stderr,/^Identifier=com\.multizen\.desktop\r?$/m);checks.push({role,verified:true,adHoc:true});}
  return {bundle:row.bundle,executable:row.executable,evidence,signature:row.role==='A'?{status:'PASS_MAC_ADHOC_SIGNATURE',adHoc:true,verified:true}:
    {status:'PASS_MAC_ADHOC_SIGNATURE',checks,developerIdTrusted:false,notarizationTested:false}};
}
export function validateProofGraph(proof,sourceCommit,platformKey){
  const {fixture,environment,recovery,config,ready,sealedBytes,original,cleanup,guardian}=proof;
  assert.equal(fixture.sourceCommit,sourceCommit);assert.equal(fixture.platformKey,platformKey);assert.equal(fixture.mode,'gate');assert.equal(config.fault,undefined);
  assert.equal(fixture.status,'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_GATE');validateFinal(fixture);
  assert.equal(fixture.nativeFixtureExecuted,true);assert.deepEqual(JSON.parse(sealedBytes),sealedPolicy(fixture.sealedAudit));
  assert.equal(fixture.sealedAudit.keychain.path,config.keychainPath);assert.equal(fixture.sealedAudit.label,config.label);
  assert.deepEqual(config.bundles.map(row=>row.role),['A','B','D']);
  for(const identity of fixture.identities)assert.equal(identity.bundle,config.bundles.find(row=>row.role===identity.role).bundle);
  validateFixtureBinding(fixture,config,environment,ready,sealedBytes);sameContext(config.context,fixture);sameContext(recovery,fixture);
  assert.equal(recovery.status,'PASS_INDEPENDENT_KEYCHAIN_RECOVERY');assert.equal(recovery.runDirectory,config.runDirectory);
  assert.equal(recovery.configSha256,config.configSha256ForHooks);assert.equal(recovery.helperSha256,config.helperSha256);
  assert.equal(recovery.fixtureStatusModified,false);assert.deepEqual(recovery.sourceSha256,environment.sourceSha256);
  assert.deepEqual(fixture.sourceSha256,environment.sourceSha256);assert.deepEqual(fixture.originalKeychainConfiguration,original);
  assert.deepEqual(fixture.guardianEvidence,guardian);assert.equal(guardian.status,'PASS_INDEPENDENT_RESTORE_OBSERVATION');
  for(const report of [cleanup,recovery.cleanup,guardian.cleanup]){
    assert.equal(report.restoreVerified,true);assert.equal(report.privateKeychainDeletionVerified,true);assert.equal(report.allOwnedActorsStopped,true);
    assert.ok(!report.error);assert.deepEqual(report.restoredConfiguration,original);
  }
  for(const key of ['originalConfigurationVerified','privateKeychainAbsenceVerified','ownedActorsStoppedVerified','guardianStoppedVerified'])assert.equal(recovery[key],true);
  return proof;
}
export function proofGraph(raw){return {fixture:JSON.parse(raw['fixture.json']),environment:JSON.parse(raw['environment.json']),recovery:JSON.parse(raw['recovery.json']),
  config:JSON.parse(raw['config.json']),ready:JSON.parse(raw['sealed-ready.json']),sealedBytes:raw['sealed.json'],original:JSON.parse(raw['original.json']),
  cleanup:JSON.parse(raw['cleanup.json']),guardian:JSON.parse(raw['guardian.json'])};}
export async function admitFault(context,here,{read=privateBytes,readImage=imageBytes,freeze=bindSources,inspect=inspectFaultPackage,inspectPackages=true}={}){
  validateFaultContext(context);
  const layout=recoveryLayout(context),intake=join(here,'.runtime/keychain-fault-admission',context.sourceCommit),manifestBytes=await read(join(intake,'admission.json'));
  const manifest=JSON.parse(manifestBytes);assert.equal(manifest.kind,'M6_TWO_ARCHITECTURE_K2A_ORIGINALS');assert.equal(manifest.schemaVersion,1);
  assert.equal(manifest.sourceCommit,context.sourceCommit);assert.deepEqual(Object.keys(manifest.targets).sort(),['darwin-arm64','darwin-x64']);
  assert.equal(manifest.repository,'ice-juice/MultiZen_i18n');assert.match(manifest.prerequisiteRunId,/^[1-9][0-9]*$/);assert.match(manifest.prerequisiteRunAttempt,/^[1-9][0-9]*$/);
  assert.equal(manifest.status,'PASS_AUTHENTICATED_K2A_INTAKE');
  const {validateRun,selectArtifacts}=await import('./keychain-fault-intake.mjs');
  assert.equal(validateRun(manifest.apiRun,context.sourceCommit,manifest.prerequisiteRunId),manifest.prerequisiteRunAttempt);
  assert.equal(digest(JSON.stringify(manifest.apiRun)),manifest.runApiSha256);
  const authenticated=selectArtifacts(manifest.apiArtifacts,manifest.prerequisiteRunId,manifest.prerequisiteRunAttempt,context.sourceCommit);
  const pair={schemaVersion:1,kind:'M6_TWO_ARCHITECTURE_K2A_ADMISSION',sourceCommit:context.sourceCommit,targets:{}},crossRaw={},archives={};
  for(const target of ['darwin-x64','darwin-arm64']){
    const references=manifest.targets[target];assert.deepEqual(Object.keys(references).sort(),[...PROOF_FILES].sort());const raw={};
    for(const name of PROOF_FILES){assert.match(references[name],/^[a-f0-9]{64}$/);raw[name]=await read(join(intake,target,name));assert.equal(digest(raw[name]),references[name],'K2A_ORIGINAL_HASH_CHANGED');}
    pair.targets[target]=validateProofGraph(proofGraph(raw),context.sourceCommit,target);
    crossRaw[target]=raw;
    archives[target]=await read(join(intake,target+'.zip'),24*1024*1024);assert.equal(digest(archives[target]),manifest.artifacts[target].sha256);
    assert.equal(manifest.artifacts[target].id,authenticated[target].id);assert.equal(manifest.artifacts[target].sha256,authenticated[target].digest.slice(7));
    assert.equal(pair.targets[target].fixture.runId,manifest.prerequisiteRunId);assert.equal(pair.targets[target].fixture.runAttempt,manifest.prerequisiteRunAttempt);
    assert.equal(pair.targets[target].recovery.environmentSha256,digest(raw['environment.json']));
  }
  const sourceNames=[...new Set([...FIXTURE_SOURCE_FILES,...FAULT_SOURCE_FILES])].map(name=>relative(layout.root,join(here,name)).split('\\').join('/'));
  validateK2aPair(pair,context.sourceCommit,sourceNames);
  const normalEnvironment=JSON.parse(await read(join(layout.outputDir,'environment.json'))),run=normalEnvironment.runDirectory;
  // validateRecoveryBinding rejects a cross-job/cross-layout config before package inspection.
  assert.equal(dirname(run),layout.runParent);const raw={};
  for(const name of PROOF_FILES)raw[name]=await read(join(['fixture.json','environment.json','recovery.json'].includes(name)?layout.outputDir:run,name));
  const current=validateProofGraph(proofGraph(raw),context.sourceCommit,context.platformKey);sameContext(current.fixture,context);
  const {validateMetadataPlists}=await import('./keychain-fault-archive.mjs');validateMetadataPlists(raw);
  validateRecoveryBinding(context,current.environment,current.config);assert.equal(current.recovery.environmentSha256,digest(raw['environment.json']));
  const sourceSha256=await freeze(Object.keys(current.config.sourceSha256),context);
  assert.deepEqual(sourceSha256,current.config.sourceSha256,'CURRENT_K2A_SOURCE_CHANGED');
  for(const name of sourceNames)assert.equal(sourceSha256[name],pair.targets[context.platformKey].fixture.sourceSha256[name],'K2A_ADMITTED_IMPLEMENTATION_CHANGED');
  const config=current.config;assert.equal(config.uid,process.getuid());assert.equal(config.nodeExecutable,await realpath(process.execPath));
  if (config.frozenProducer) {
    const parent = pair.targets[context.platformKey].config;
    sameContext(config.frozenProducer, parent.context);
    assert.deepEqual(config.receiptSha256, parent.receiptSha256);
    assert.deepEqual(config.bundles.map(row => [row.role,row.inventorySha256]),
      parent.bundles.map(row => [row.role,row.inventorySha256]));
  }
  await verifyPythonImages(config,{readImage});
  assert.equal(digest(await readImage(join(config.runDirectory,'mac-keychain-fixture'))),config.helperSha256);
  const packages={};
  if(inspectPackages)for(const row of config.bundles){assert.ok(['A','B','D'].includes(row.role));assert.ok(!Object.hasOwn(packages,row.role));
    const value=await inspect(row,config,here);assert.equal(value.bundle,row.bundle);assert.equal(value.evidence.bundleInventorySha256,row.inventorySha256,'CURRENT_K2A_PACKAGE_CHANGED');
    packages[row.role]={evidence:value.evidence,signature:value.signature};}
  if(inspectPackages)assert.deepEqual(Object.keys(packages).sort(),['A','B','D']);
  return {current,pair,packages,manifest,manifestBytes,crossRaw,archives,currentRaw:raw,manifestSha256:digest(manifestBytes),sourceSha256,nodeSha256:digest(await readImage(config.nodeExecutable)),
    currentOriginalSha256:Object.fromEntries(PROOF_FILES.map(name=>[name,digest(raw[name])])),intake};
}
