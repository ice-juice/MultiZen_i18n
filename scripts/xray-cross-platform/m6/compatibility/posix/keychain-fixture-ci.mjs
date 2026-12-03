/** Admission + source binding for a new native scenario, never a release entry. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, readdir, realpath, lstat } from 'node:fs/promises';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bounded, bindSources, compileHelper, digest, nativeContext, safeEnvironment } from './mac-keychain-compile.mjs';
import { sameIdentity, validatePreparedBuild } from './mac-baseline-ci.mjs';
import { inspectMacPackage, inventory, inventoryHash, hashFile } from './mac-package.mjs';
import { bInputs } from './prepare-macos-baseline.mjs';
import { frozenEnvironment } from '../disabled-macos/admission.mjs';
import { inspectCurrentMac, validateMacPreparation } from '../disabled-macos/package-contract.mjs';
import { stable } from './keychain-fixture-contract.mjs';
import { FIXTURE_SOURCE_FILES } from './keychain-fixture-hooks.mjs';
const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../../..');
const json=async path=>JSON.parse(await readFile(path,'utf8'));
const portable=path=>relative(root,path).split('\\').join('/');
const atomicJson=async(path,value)=>writeFile(path,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
export const SOURCES=FIXTURE_SOURCE_FILES;
async function admission(context,run) {
  const prep=join(here,'evidence/ci',context.platformKey),aenv=await json(join(prep,'environment.json')),gate=await json(join(prep,'gate.json'));
  sameIdentity(aenv,context);sameIdentity(gate,context);assert.equal(gate.status,'PASS_GENUINE_MAC_BASELINE_PREPARATION');
  const build=await json(join(prep,'baseline-build.json'));validatePreparedBuild(build,context);assert.equal(await hashFile(join(prep,'baseline-build.json')),gate.baselineBuildSha256);
  const candidatePath=join(root,'scripts/xray-cross-platform/evidence/m4/product-ci',context.platformKey,'candidate.json'),candidate=await json(candidatePath);
  assert.equal(candidate.sourceCommit,context.sourceCommit);assert.equal(candidate.platformKey,context.platformKey);assert.equal(await hashFile(candidatePath),build.candidateB.receiptSha256);assert.deepEqual(await bInputs(candidate),build.candidateB.files);
  const aDesktop=join(build.staging.value.sourceDirectory,'apps/desktop');assert.deepEqual(await json(build.staging.marker),build.staging.value);
  const a=await inspectMacPackage(build.app,aDesktop,process.arch);assert.deepEqual(a.evidence,build.package);
  const {environment,selection}=await frozenEnvironment(context),installedB=await inspectCurrentMac(resolve(root,selection.executable),run);
  assert.equal(installedB.evidence.bundleInventorySha256,selection.inventorySha256);
  for(const file of installedB.files)if(file.type!=='symlink')assert.equal((await lstat(join(installedB.bundle,file.path))).mode&0o222,0,'INSTALLED_B_NOT_READ_ONLY');
  const dp=join(here,'../disabled-macos/evidence',context.platformKey,'preparation.json'),dprep=await json(dp);sameIdentity(dprep,context);
  assert.equal(dprep.status,'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION');validateMacPreparation({source:dprep.source,basePackage:dprep.baseBinding.package,disabledPackage:dprep.package,...dprep.validation});
  assert.deepEqual(installedB.evidence,dprep.baseBinding.package,'ORIGINAL_INSTALLED_B_CHANGED');
  const d=await inspectCurrentMac(dprep.app,run);assert.deepEqual(d.evidence,dprep.package);
  // The roundtrip uses the source B while the D chain uses its identical installed copy.
  const sourceB=await inspectCurrentMac(resolve(root,candidate.executable),run);assert.equal(sourceB.evidence.appAsarSha256,installedB.evidence.appAsarSha256);
  assert.equal(sourceB.evidence.executableSha256,installedB.evidence.executableSha256);
  assert.match(sourceB.evidence.bundleInventorySha256,/^[a-f0-9]{64}$/);assert.equal(sourceB.evidence.bundleInventorySha256,installedB.evidence.bundleInventorySha256);
  const bundles=[{role:'A',bundle:build.app,executable:a.executable},{role:'B',bundle:sourceB.bundle,executable:sourceB.executable,aliasBundle:installedB.bundle},
    {role:'D',bundle:dprep.app,executable:d.executable}];
  for(const row of bundles){assert.equal(await realpath(row.bundle),row.bundle);row.inventorySha256=inventoryHash(await inventory(row.bundle,process.arch));}
  return {bundles,priorSources:{...aenv.sourceSha256,...environment.sourceSha256},receiptSha256:{a:await hashFile(join(prep,'baseline-build.json')),aGate:await hashFile(join(prep,'gate.json')),b:await hashFile(candidatePath),d:await hashFile(dp)}};
}
export async function main(mode) {
  assert.ok(['gate','business'].includes(mode));const context={...nativeContext(),arch:process.arch};
  const outputDir=join(here,'evidence/keychain-fixture',context.platformKey);await mkdir(outputDir,{recursive:true});assert.deepEqual(await readdir(outputDir),[],'FRESH_FIXTURE_EVIDENCE_REQUIRED');
  const output=join(outputDir,'fixture.json'),run=join(here,'.runtime/keychain-fixture',randomUUID());await mkdir(dirname(run),{recursive:true});await mkdir(run,{mode:0o700});
  const early={schemaVersion:1,kind:'M6_MAC_PREPROVISIONED_KEYCHAIN_FIXTURE',...context,status:'ADMITTING',nativeFixtureExecuted:false};
  await atomicJson(output,early);
  try {
    const compile=await json(join(here,'evidence/keychain-compile',context.platformKey,'compile.json'));sameIdentity(compile,context);
    assert.equal(compile.status,'PASS_NATIVE_KEYCHAIN_COMPILE_INSPECT_ONLY');
    for(const [name,hash]of Object.entries(compile.sourceSha256))assert.equal(await hashFile(join(root,name)),hash,'EARLY_COMPILE_SOURCE_CHANGED');
    const prepared=await admission(context,run),names=[...Object.keys(prepared.priorSources),...SOURCES.map(x=>portable(join(here,x)))];
    const sourceSha256=await bindSources(names,context);for(const [name,hash]of Object.entries(prepared.priorSources))assert.equal(sourceSha256[name],hash);
    const helper=await compileHelper(run),python=process.env.PRODUCT_PYTHON??'python3',pythonPathResult=await bounded(python,['-c','import sys; print(sys.executable)']);
    assert.equal(pythonPathResult.code,0);const pythonExecutable=await realpath(pythonPathResult.stdout.trim());
    const body={schemaVersion:1,runDirectory:run,projectRoot:root,keychainPath:join(run,'private.keychain-db'),label:'m6-keychain-'+randomUUID(),
      uid:process.getuid(),nodeExecutable:await realpath(process.execPath),pythonExecutable,context,sourceSha256,bundles:prepared.bundles,receiptSha256:prepared.receiptSha256,
      helperSha256:helper.binarySha256,output,roundtripOutput:join(here,'evidence/keychain-roundtrip',context.platformKey,'roundtrip.json'),
      disabledOutput:join(here,'../disabled-macos/evidence',context.platformKey,'runtime.json')};
    const config={...body,configSha256ForHooks:digest(stable(body))},configPath=join(run,'config.json');await atomicJson(configPath,config);
    const plist=await bounded(pythonExecutable,['-B','-c','import json,plistlib,os,sys; p=sys.argv[1]; v=json.load(open(p,encoding="utf-8")); f=os.open(sys.argv[2],os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600); s=os.fdopen(f,"wb"); plistlib.dump(v,s); s.flush(); os.fsync(s.fileno()); s.close()',configPath,join(run,'config.plist')]);assert.equal(plist.code,0);
    await atomicJson(join(outputDir,'environment.json'),{schemaVersion:1,kind:'M6_MAC_KEYCHAIN_FIXTURE_ENVIRONMENT',status:'PASS_NATIVE_IDENTITY',...context,sourceSha256,
      receiptSha256:prepared.receiptSha256,helper,configSha256:config.configSha256ForHooks,runDirectory:run,nativeFixtureExecuted:false});
    // Output is deliberately bounded and contains no password, Keychain, userData or raw PTY stream.
    const execution=await bounded(pythonExecutable,['-B',join(here,'mac-keychain-lease.py'),'execute',configPath,mode],{timeout:55*60*1000,max:65536,env:safeEnvironment()});
    for(const row of prepared.bundles)assert.equal(inventoryHash(await inventory(row.bundle,process.arch)),row.inventorySha256,'PACKAGE_CHANGED_DURING_FIXTURE');
    assert.equal(execution.code,0,'NATIVE_FIXTURE_FAILED');
    const report=await json(output);assert.ok(report.status.startsWith('PASS_PREPROVISIONED_NATIVE_KEYCHAIN_'));console.log(JSON.stringify({status:report.status,...context}));
  }catch(error){const report=await json(output);report.status='FAIL';report.entryError=String(error.message).slice(0,1000);await writeFile(output,JSON.stringify(report,null,2)+'\n');throw error;}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))try{await main(process.argv[2]);}catch(error){console.error(JSON.stringify({status:'FAIL',error:String(error.message).slice(0,1000)}));process.exitCode=1;}
