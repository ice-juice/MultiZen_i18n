/** Same-job receipt admission; no application launch or native preparation. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,lstat} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {BASELINE_REMOTE,assertDistinctPackages,assertRoundTripStages} from './inputs.mjs';
import {noLinks} from './baseline-support.mjs';
import {hashFile} from '../../m4/product/support.mjs';

export const M4_WINDOWS_CHECKS=[
  'same frozen source and commit','exact tools and private ABI inputs unchanged','all bounded phases executed successfully',
  'same app and resources across every product phase','engine metadata authorization scope and child environment',
  'real isolated build, native module guard and package receipts','actual product startup, storage, ABI and normal exit',
  'private real Electron component and exact package Xray','actual ready-phase faults and independent witnesses',
  'actual copied-package runtime asset rejection','fresh system-route browser engines and immutable inventory',
  'actual two-engine product routes and fail closed','actual three-instance six-browser shared matrix',
  'same NSIS installed product after browser matrices',
];
export const PACKAGE_HASH_FIELDS=['executableSha256','appAsarSha256','runtimeManifestSha256','coreSha256','hostSha256','packagedSqliteSha256'];

export function requireRunIdentity(value,context,label) {
  for(const key of ['sourceCommit','runId','runAttempt'])assert.equal(value[key],context[key],label+' differs: '+key);
  assert.equal(value.platformKey,'win32-x64',label+' must be Windows x64');
}
export function requirePortablePath(path,prefix) {
  assert.ok(typeof path==='string'&&path.startsWith(prefix+'/')&&!path.includes('\\')&&!path.includes(':')
    &&path.split('/').every(part=>part&&part!=='.'&&part!=='..'),'Unsafe or out-of-scope package path');
  return path;
}

/** M4 appends engineReceiptSha256 after NSIS input binding; preserve raw bytes. */
export function candidateBeforeEnginesSha256(raw) {
  const text=Buffer.isBuffer(raw)?raw.toString('utf8'):raw,value=JSON.parse(text);
  assert.match(value.engineReceiptSha256??'',/^[a-f0-9]{64}$/);
  const original=text.replace(/,\r?\n  "engineReceiptSha256": "[a-f0-9]{64}"(?=\r?\n\})/,'');
  const parsed=JSON.parse(original),{engineReceiptSha256,...rest}=value;
  assert.deepEqual(parsed,rest,'M4 engine-only receipt extension is not the expected final field');
  return createHash('sha256').update(original).digest('hex');
}

export function validateM4Admission({context,environment,gate,candidate,candidateRaw,installation,matrix,product,shared}) {
  for(const name of ['runId','runAttempt'])assert.match(context[name],/^[1-9][0-9]*$/);
  requireRunIdentity(environment,context,'M4 environment');requireRunIdentity(gate,context,'M4 gate');
  assert.equal(environment.status,'PASS_NATIVE_IDENTITY');
  assert.deepEqual(environment.node,{version:'v22.23.5',platform:'win32',arch:'x64',abi:'127'});
  assert.equal(gate.status,'PASS_PRODUCT_AND_NSIS_INSTALLATION','A preparation requires the complete same-job Windows B gate');
  assert.deepEqual(gate.checks.map(value=>value.name),M4_WINDOWS_CHECKS);assert.ok(gate.checks.every(value=>value.passed===true));
  assert.equal(candidate.platformKey,'win32-x64');assert.equal(candidate.sourceCommit,context.sourceCommit);
  assert.deepEqual(JSON.parse(candidateRaw.toString()),candidate,'Candidate object differs from its original raw receipt');
  const output=`apps/desktop/release/xray-product-ci/product-ci-${context.runId}-${context.runAttempt}/win32-x64`;
  assert.equal(candidate.executable,output+'/win-unpacked/MultiZen.exe','NORMAL_SOURCE_EXECUTABLE_PATH_REQUIRED');
  assert.equal(installation.status,'PASS_WINDOWS_NSIS_INSTALLATION');assert.equal(installation.platformKey,'win32-x64');
  assert.equal(installation.sourceCommit,context.sourceCommit);assert.equal(installation.sourceAppUnchanged,true);
  assert.deepEqual(installation.cleanupErrors,[]);
  assert.deepEqual(installation.checks.map(value=>value.name),['genuine_nsis_exact_payload_installation','installed_cold_start_system_path']);
  assert.ok(installation.checks.every(value=>value.passed===true));
  const installed=installation.installed,producer=installation.producer;
  requirePortablePath(installed.executable,'apps/desktop/release/xray-installation/windows');
  assert.equal(matrix.product,installed.executable);assert.equal(matrix.shared,installed.executable,'B cannot switch between two installation paths');
  assert.equal(installed.platformKey,'win32-x64');assert.equal(installed.sourceCommit,context.sourceCommit);
  assert.equal(producer.sourceCommit,context.sourceCommit);assert.equal(producer.publish,'never');assert.equal(producer.sourceCandidateUnmodified,true);
  assert.equal(producer.candidateSha256,installation.candidateSha256);assert.equal(installation.candidateSha256,candidateBeforeEnginesSha256(candidateRaw));
  assert.equal(installed.installerSha256,producer.installerSha256);
  assert.match(installed.inventorySha256??'',/^[a-f0-9]{64}$/);assert.match(installed.installerSha256??'',/^[a-f0-9]{64}$/);
  const artifact=candidate.nsisInstaller,version=product.appVersion;
  assert.match(version??'',/^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/,'MATRIX_PACKAGE_VERSION_REQUIRED');
  assert.equal(shared.appVersion,version,'Browser matrices used different package versions');
  assert.deepEqual(Object.keys(artifact??{}).sort(),['bytes','config','configSha256','path','publish','sha256']);
  assert.equal(artifact.path,output+'/MultiZen-'+version+'-windows-x64-setup.exe','CURRENT_NORMAL_NSIS_OUTPUT_REQUIRED');
  assert.equal(artifact.config,`scripts/xray-cross-platform/m4/.runtime/product-ci-${context.runId}-${context.runAttempt}/win32-x64/builder.json`,'CURRENT_NORMAL_BUILDER_PATH_REQUIRED');
  assert.match(artifact.sha256,/^[a-f0-9]{64}$/);assert.match(artifact.configSha256,/^[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(artifact.bytes)&&artifact.bytes>0,'EXACT_NORMAL_NSIS_SIZE_REQUIRED');assert.equal(artifact.publish,'never');
  assert.equal(producer.mode,'normal-package-existing-installer','NORMAL_NSIS_MUST_NOT_BE_REPACKAGED');assert.equal(producer.builder,'25.1.8');
  assert.equal(producer.installer,artifact.path);assert.equal(producer.installerSha256,artifact.sha256);
  assert.equal(producer.configSha256,artifact.configSha256,'NORMAL_PRODUCER_CONFIGURATION_CHANGED');
  assert.deepEqual(installed.nsisInstaller,artifact,'Installed B came from another normal installer');
  assert.match(candidate.updaterConfigSha256??'',/^[a-f0-9]{64}$/);assert.equal(installed.updaterConfigSha256,candidate.updaterConfigSha256);
  assert.equal(installation.updaterConfiguration?.status,'PASS_PACKAGED_UPDATER_CONFIGURATION');
  assert.equal(installation.updaterConfiguration.automaticUpdateExecuted,false);
  assert.equal(installation.updaterConfiguration.sha256,candidate.updaterConfigSha256,'Installed updater metadata differs');
  for(const field of PACKAGE_HASH_FIELDS) {
    assert.match(candidate[field]??'',/^[a-f0-9]{64}$/);assert.equal(installed[field],candidate[field],'Installed B differs: '+field);
  }
  for(const [name,report,count]of [['product',product,22],['shared',shared,9]]) {
    assert.equal(report.result,'PASS',name+' matrix must have passed');assert.equal(report.platformKey,'win32-x64');assert.equal(report.packaged,true);
    assert.equal(report.applicationExecutable,installed.executable,name+' matrix used another installed application');
    assert.equal(report.checks.length,count);assert.equal(new Set(report.checks).size,count);assert.deepEqual(report.cleanupErrors,[]);assert.deepEqual(report.pageErrors,[]);
    for(const field of PACKAGE_HASH_FIELDS.filter(field=>field!=='packagedSqliteSha256'))assert.equal(report.candidate[field],candidate[field],name+' matrix package differs');
    assert.equal(report.applicationCleanup.confirmed,true);assert.equal(report.productCleanup.confirmed,true);assert.equal(report.browserCleanup.confirmed,true);
  }
  return {executable:installed.executable,packageHashes:Object.fromEntries(PACKAGE_HASH_FIELDS.map(key=>[key,candidate[key]])),
    installedInventorySha256:installed.inventorySha256,installerSha256:installed.installerSha256,sourceCommit:context.sourceCommit,
    normalInstaller:{...artifact},updaterConfigSha256:candidate.updaterConfigSha256};
}

/** Re-read the exact same-job NSIS/config originals. Never create or repackage. */
export async function verifyM4AdmissionFiles(root,receipts) {
  const selected=validateM4Admission(receipts),artifact=selected.normalInstaller;root=await noLinks(resolve(root));
  const observe=async(path,limit)=>{path=await noLinks(path);const stat=await lstat(path);
    assert.ok(stat.isFile()&&stat.nlink===1&&stat.size>0&&stat.size<=limit,'NORMAL_PACKAGE_REGULAR_ORIGINAL_REQUIRED');return {path,stat};};
  const unchanged=async value=>{const after=await lstat(value.path);for(const key of ['dev','ino','size','mtimeMs','nlink'])assert.equal(after[key],value.stat[key],'Normal package input changed during inspection');};
  const installer=await observe(join(root,artifact.path),2*1024*1024*1024);
  assert.equal(installer.stat.size,artifact.bytes,'NORMAL_NSIS_SIZE_CHANGED');assert.equal(await hashFile(installer.path),artifact.sha256,'NORMAL_NSIS_BYTES_CHANGED');await unchanged(installer);
  const builder=await observe(join(root,artifact.config),65536),raw=await readFile(builder.path);
  assert.equal(createHash('sha256').update(raw).digest('hex'),artifact.configSha256,'NORMAL_BUILDER_BYTES_CHANGED');await unchanged(builder);
  const config=JSON.parse(raw.toString('utf8'));
  assert.deepEqual(Object.keys(config).sort(),['electronDist','electronVersion','extends'],'NORMAL_BUILDER_OVERRIDES_REFUSED');
  assert.equal(config.extends,join(root,'apps/desktop/packaging/windows/x64.json'),'NORMAL_X64_CONFIGURATION_REQUIRED');
  assert.equal(config.electronDist,join(root,'scripts/xray-cross-platform/m0/platform-acceptance/.runtime/ci-electron-33.4.11/node_modules/electron/dist'),'NORMAL_PRIVATE_ELECTRON_REQUIRED');
  assert.equal(config.electronVersion,'33.4.11');return selected;
}

export function validateRoundTripReport(report,{baseline,candidate,baselineInventory,candidateInventory,finalBaselineInventory,finalCandidateInventory}) {
  assertDistinctPackages(baseline,candidate);
  assert.equal(baseline.provenance.kind,'M6_GENUINE_BASELINE_SOURCE_BUILD');assert.equal(baseline.provenance.sourceCommit,BASELINE_REMOTE);
  assert.equal(report.result,'PASS_APPLICATION_PACKAGE_ROUNDTRIP');assert.deepEqual(report.inputs,{baseline,candidate});
  assert.equal(report.dataReusedWithoutReset,true);assert.equal(report.databaseEditedByHarness,false);assert.deepEqual(report.cleanupErrors,[]);
  assertRoundTripStages(report.stages);
  assert.deepEqual(report.stages[0].package,baseline.package);assert.deepEqual(report.stages[1].package,candidate.package);
  assert.equal(report.stages.reduce((sum,stage)=>sum+stage.requests.length,0),12);
  assert.equal(report.fixtureProcesses.length,1,'One independently owned VLESS peer must be present');
  const peer=report.fixtureProcesses[0];assert.equal(peer.role,'test-peer-direct-core');assert.ok(Number.isInteger(peer.pid)&&peer.pid>1);assert.equal(peer.stopped,true);
  assert.equal(peer.credentialInArgvOrEnv,false);assert.equal(peer.credentialInOutput,false);
  const starts=[];
  for(const stage of report.stages) {
    assert.deepEqual(stage.runtime,{electron:'33.4.11',modules:'130'});assert.equal(stage.isolation.userProfilesReused,false);
    assert.equal(stage.independentAfter.roles.length,1);const role=stage.independentAfter.roles[0];
    assert.equal(role.kind,'independent-vless-peer');assert.equal(role.pid,peer.pid);assert.match(role.start,/^[1-9][0-9]*$/);starts.push(role.start);
    const owner=stage.independentAfter.sentinel.ownerPid;assert.ok(Number.isInteger(owner)&&owner>1);assert.equal(role.parentPid,owner);
  }
  assert.equal(new Set(starts).size,1,'An independent witness was replaced between stages');
  assert.deepEqual(finalBaselineInventory,baselineInventory,'The complete genuine A directory changed');
  assert.deepEqual(finalCandidateInventory,candidateInventory,'The complete NSIS-installed B directory changed');
  return {stages:3,authenticatedRouteRequests:12,baselineSourceCommit:BASELINE_REMOTE,candidateSourceCommit:candidate.provenance.sourceCommit,
    sameVersionString:baseline.package.version===candidate.package.version,installerSemverUpgradeTested:false};
}

export function credentialFreeChildEnvironment(environment) {
  const result={...environment};
  for(const key of Object.keys(result))if(/^(?:GH_TOKEN|GITHUB_TOKEN|XRAY_ENGINE_GITHUB_TOKEN|ACTIONS_RUNTIME_TOKEN|ACTIONS_ID_TOKEN_REQUEST_TOKEN|NODE_AUTH_TOKEN|NPM_TOKEN)$/i.test(key)
    ||/^GIT_(?:CONFIG|TRACE)|^GIT_CURL_VERBOSE$/i.test(key))delete result[key];
  return result;
}
