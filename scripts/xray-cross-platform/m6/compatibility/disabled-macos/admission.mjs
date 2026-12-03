/** Bind current same-job Mac B and separately prove the new verifier's committed sources. */
import assert from 'node:assert/strict';
import {constants} from 'node:fs';
import {readFile,readdir,mkdir,copyFile,realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {sameIdentity,validateM4} from '../posix/mac-baseline-ci.mjs';
import {ordinaryGitEntry} from '../posix/contract.mjs';
import {candidateBeforeEnginesSha256} from '../roundtrip-contract.mjs';
import {FIXTURE_SOURCE_FILES} from '../posix/keychain-fixture-hooks.mjs';
import {git} from './source-variant.mjs';
import {inspectCurrentMac} from './package-contract.mjs';
import {root,here,paths,portable,json,writeJson,hashFile,hashBytes,ordinary,inside,command} from './mac-support.mjs';

export const M4_FILES={environment:'environment.json',gate:'gate.json',candidate:'candidate.json',product:'product/product.json',shared:'shared/shared.json',
  installation:'installation/evidence.json',matrix:'matrix-executables.json'};
export const DEPENDENCIES=[...FIXTURE_SOURCE_FILES.map(name=>'scripts/xray-cross-platform/m6/compatibility/posix/'+name),'scripts/xray-cross-platform/m6/compatibility/disabled/source-variant.mjs',
  'scripts/xray-cross-platform/m6/compatibility/disabled/runtime-contract.mjs','scripts/xray-cross-platform/m6/compatibility/posix/contract.mjs',
  'scripts/xray-cross-platform/m6/compatibility/posix/mac-baseline-ci.mjs','scripts/xray-cross-platform/m6/compatibility/posix/mac-package.mjs',
  'scripts/xray-cross-platform/m6/compatibility/posix/ciphertext-snapshot.py','scripts/xray-cross-platform/m6/compatibility/inputs.mjs',
  'scripts/xray-cross-platform/m6/compatibility/roundtrip-contract.mjs','scripts/xray-cross-platform/m6/compatibility/baseline-support.mjs',
  'scripts/xray-cross-platform/m4/product/support.mjs','scripts/xray-cross-platform/m4/product/process-observer.c','scripts/xray-cross-platform/m4/installation/windows/updater-config.mjs',
  'scripts/xray-cross-platform/m4/installation/run-macos.py','apps/desktop/scripts/xray/entry.mjs','apps/desktop/scripts/xray/packaging-hooks.mjs',
  'apps/desktop/scripts/xray/assets.mjs','apps/desktop/scripts/xray/build-support.mjs','apps/desktop/scripts/xray/workspace-native.mjs',
  'apps/desktop/scripts/xray/runtime-preparation.mjs','apps/desktop/scripts/xray/rebuild-stage.mjs',
  'apps/desktop/scripts/fixtures/xray-app-peers.mjs','apps/desktop/tests/fixtures/networkServers.ts',
  'apps/desktop/tests/fixtures/network-test-key.pem','apps/desktop/tests/fixtures/network-test-cert.pem','apps/desktop/tests/fixtures/network-geo-cert.pem'];
async function ownFiles() {
  const names=[],pending=[here];while(pending.length)for(const entry of await readdir(pending.pop(),{withFileTypes:true})) {
    if(['evidence','.runtime','node_modules'].includes(entry.name))continue;
    assert.ok(!entry.isSymbolicLink());const path=join(entry.parentPath??entry.path,entry.name);
    if(entry.isDirectory())pending.push(path);else {assert.ok(entry.isFile());names.push(portable(path));}
  }
  return names;
}
export function validateAdmissionReceipts(reports,ctx,candidateRaw) {
  validateM4(reports,ctx);const {candidate,installation,matrix}=reports;
  assert.equal(installation.status,'PASS_MAC_DIRECTORY_INSTALLATION');assert.equal(installation.sourceCommit,ctx.sourceCommit);assert.equal(installation.platformKey,ctx.platformKey);
  assert.equal(installation.sourceAppUnchanged,true);assert.deepEqual(installation.cleanupErrors,[]);assert.equal(installation.dmgCleanup.confirmed,true);
  assert.deepEqual(installation.checks.map(row=>row.name).sort(),['dmg_directory_install_and_cold_start','zip_directory_install_and_cold_start']);assert.ok(installation.checks.every(row=>row.passed));
  assert.equal(installation.candidateSha256,candidate.engineReceiptSha256?candidateBeforeEnginesSha256(candidateRaw):hashBytes(candidateRaw));
  for(const [kind,phase]of [['dmg','product'],['zip','shared']]) {
    const copy=installation.installed[kind];assert.equal(copy.executable,matrix[phase]);assert.equal(copy.readonly.noWriteBits,true);
    assert.equal(copy.inventorySha256,installation.sourceInventorySha256);
    for(const name of ['executableSha256','appAsarSha256','runtimeManifestSha256','coreSha256','hostSha256','packagedSqliteSha256'])assert.equal(copy[name],candidate[name]);
    const absolute=resolve(root,copy.executable);assert.ok(inside(join(root,'apps/desktop/release/xray-installation'),absolute));
  }
  return {executable:matrix.product,sourceCommit:ctx.sourceCommit,platformKey:ctx.platformKey,inventorySha256:installation.sourceInventorySha256};
}
async function reports(ctx) {
  const result={};for(const [name,path]of Object.entries(M4_FILES))result[name]=await json(join(paths(ctx).m4,path));return result;
}
export async function recordEnvironment(ctx) {
  const {evidence,originalMac,m4}=paths(ctx);await mkdir(evidence,{recursive:true});assert.equal(await realpath(evidence),evidence);
  assert.deepEqual(await readdir(evidence),[],'New Mac D environment requires a fresh evidence directory');
  const originalPath=join(originalMac,'environment.json'),original=await json(originalPath);sameIdentity(original,ctx);assert.equal(original.status,'PASS_NATIVE_IDENTITY');
  const values=await reports(ctx),candidateRaw=await readFile(join(m4,'candidate.json'));validateAdmissionReceipts(values,ctx,candidateRaw);
  assert.equal((await git(root,['rev-parse','HEAD'])).trim(),ctx.sourceCommit);
  const names=[...new Set([...Object.keys(original.sourceSha256),...DEPENDENCIES,...await ownFiles()])].sort(),sourceSha256={},gitSourceObjects={};
  for(const name of names) {
    ordinaryGitEntry('100644',name);const path=join(root,name);await ordinary(path);sourceSha256[name]=await hashFile(path);
    if(original.sourceSha256[name])assert.equal(sourceSha256[name],original.sourceSha256[name],'Original Mac frozen source changed');
    const object=(await git(root,['rev-parse',ctx.sourceCommit+':'+name])).trim();
    assert.equal((await git(root,['hash-object','--no-filters',path])).trim(),object,'Mac D verifier is not the exact committed B source: '+name);gitSourceObjects[name]=object;
  }
  await copyFile(originalPath,join(evidence,'original-mac-environment.json'),constants.COPYFILE_EXCL);
  const originalEnvironmentSha256=await hashFile(originalPath);assert.equal(await hashFile(join(evidence,'original-mac-environment.json')),originalEnvironmentSha256);
  const m4ReceiptSha256={};for(const [name,path]of Object.entries(M4_FILES)) {
    const source=join(m4,path);m4ReceiptSha256[name]=await hashFile(source);await copyFile(source,join(evidence,'m4-'+name+'.json'),constants.COPYFILE_EXCL);
    assert.equal(await hashFile(join(evidence,'m4-'+name+'.json')),m4ReceiptSha256[name]);
  }
  const environment={schemaVersion:1,kind:'M6_MAC_DISABLED_ENVIRONMENT',status:'PASS_NATIVE_IDENTITY',...ctx,sourceSha256,gitSourceObjects,m4ReceiptSha256,
    originalEnvironmentSha256,sourceScope:'Original Mac environment retained verbatim; new verifier/dependency files independently bound to current B Git objects',compatibilityResult:'NOT_EXECUTED'};
  await writeJson(join(evidence,'environment.json'),environment,{exclusive:true});return environment;
}
export async function frozenEnvironment(ctx) {
  const {evidence,originalMac,m4}=paths(ctx),environment=await json(join(evidence,'environment.json'));sameIdentity(environment,ctx);assert.equal(environment.kind,'M6_MAC_DISABLED_ENVIRONMENT');
  assert.equal(await hashFile(join(originalMac,'environment.json')),environment.originalEnvironmentSha256);assert.equal(await hashFile(join(evidence,'original-mac-environment.json')),environment.originalEnvironmentSha256);
  for(const [name,hash]of Object.entries(environment.sourceSha256))assert.equal(await hashFile(join(root,name)),hash,'Mac D verifier source changed');
  assert.equal((await git(root,['rev-parse','HEAD'])).trim(),ctx.sourceCommit);
  for(const [name,path]of Object.entries(M4_FILES)) {
    assert.equal(await hashFile(join(m4,path)),environment.m4ReceiptSha256[name]);assert.equal(await hashFile(join(evidence,'m4-'+name+'.json')),environment.m4ReceiptSha256[name]);
  }
  const values=await reports(ctx),selection=validateAdmissionReceipts(values,ctx,await readFile(join(m4,'candidate.json')));return {environment,values,selection};
}
export async function inspectAdmittedB(ctx,stage,label) {
  const {environment,values,selection}=await frozenEnvironment(ctx),destination=join(paths(ctx).evidence,label+'-installed-b.json');
  await command(process.env.PRODUCT_PYTHON??'python3',['-B',join(here,'installed-inventory.py'),'--output',destination],{timeout:180000});
  const installed=await json(destination);sameIdentity(installed,ctx);assert.equal(installed.copies.dmg.inventorySha256,selection.inventorySha256);
  assert.equal(installed.copies.dmg.executable,resolve(root,selection.executable));
  const observed=await inspectCurrentMac(installed.copies.dmg.executable,stage);assert.equal(observed.evidence.manifestSourceCommit,ctx.sourceCommit);
  for(const name of ['executableSha256','appAsarSha256','runtimeManifestSha256','coreSha256','hostSha256','packagedSqliteSha256'])assert.equal(observed.evidence[name],values.candidate[name]);
  return {environment,selection,installed,observed,binding:{executable:selection.executable,package:observed.evidence,installed,
    candidateSha256:environment.m4ReceiptSha256.candidate,m4GateSha256:environment.m4ReceiptSha256.gate,environmentSha256:await hashFile(join(paths(ctx).evidence,'environment.json'))}};
}
