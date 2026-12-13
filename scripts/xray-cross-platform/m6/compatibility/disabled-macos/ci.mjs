/** Same native Mac product job only; preparation and crypto/runtime acceptance remain separate gates. */
import assert from 'node:assert/strict';
import {constants} from 'node:fs';
import {mkdir,readFile,readdir,copyFile,realpath} from 'node:fs/promises';
import {join,resolve,dirname,extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {sameIdentity} from '../posix/mac-baseline-ci.mjs';
import {fixtureChildEnvironment} from '../posix/keychain-fixture-hooks.mjs';
import {waitProductCoresStopped} from '../../../m4/product/support.mjs';
import {CIPHERTEXT_HELPER_SHA256} from '../disabled/runtime-contract.mjs';
import {recordEnvironment,frozenEnvironment,inspectAdmittedB,M4_FILES} from './admission.mjs';
import {assertPrimaryUnchanged,assertMacDerivedSource,restoreMacSourceManifest,POLICY_PATH} from './source-variant.mjs';
import {inspectCurrentMac,validateMacPreparation} from './package-contract.mjs';
import {validateMacRuntimeReport} from './runtime-contract.mjs';
import {root,here,paths,nativeContext,json,writeJson,hashFile,ordinary,command,writeLog,childEnvironment,MAX_JSON,MAX_LOG,MAX_TOTAL} from './mac-support.mjs';

export const TESTS=['source-variant.test.mjs','package-contract.test.mjs','runtime-contract.test.mjs','admission.test.mjs','ci.test.mjs','../disabled/ciphertext-source.test.mjs'];
export const PREPARATION_STEPS=['yarn-version','locked-dependencies','private-electron-download','unchanged-unified-package-entry','packaged-electron-sqlite-abi'];
async function runCommand(ctx,name,executable,args,timeout,env) {
  const {evidence}=paths(ctx),path=join(evidence,'commands.json');let rows=[];try{rows=await json(path);}catch(error){if(error.code!=='ENOENT')throw error;}
  const row={name,status:'RUNNING',credentialEnvironmentAbsent:true,startedAt:new Date().toISOString()};rows.push(row);await writeJson(path,rows);
  try{const result=await command(executable,args,{timeout,...(env?{env}:{})});row.log=await writeLog(join(evidence,name+'.log'),result);row.status='PASS';return result;}
  catch(error){row.status='FAIL';row.code=error.code??null;row.log=await writeLog(join(evidence,name+'.log'),{stdout:error.stdout??'',stderr:error.stderr??error.message});throw error;}
  finally{row.finishedAt=new Date().toISOString();await writeJson(path,rows);}
}
export function requireMacRuntimePass(value,ctx) {
  sameIdentity(value,ctx);assert.equal(value.kind,'M6_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP');
  assert.equal(value.result,'PASS_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP','Preparation or partial/unknown crypto execution cannot replace a Mac B/D/B PASS');
  return validateMacRuntimeReport(value);
}
export async function gate(ctx) {
  const {evidence}=paths(ctx),report={schemaVersion:1,kind:'M6_SAME_JOB_MAC_DISABLED_POLICY_ROUNDTRIP_GATE',status:'FAIL',...ctx,checks:[],compatibilityResult:'NOT_EXECUTED',
    developerIdTrusted:false,notarizationTested:false,installerSemverUpgradeTested:false};
  const check=async(name,work)=>{try{await work();report.checks.push({name,passed:true});}catch(error){report.checks.push({name,passed:false,error:String(error.message).slice(0,1800)});}};
  const inspection=join(here,'.runtime/gate',ctx.platformKey);await mkdir(inspection,{recursive:true});let frozen,prepared,b,d,runtime;
  await check('same original Mac freeze and independently committed new verifier sources',async()=>{
    frozen=await frozenEnvironment(ctx);report.sourceSha256=frozen.environment.sourceSha256;report.gitSourceObjects=frozen.environment.gitSourceObjects;
    report.environmentSha256=await hashFile(join(evidence,'environment.json'));report.originalEnvironmentSha256=frozen.environment.originalEnvironmentSha256;
  });
  await check('only native policy D difference and untouched original B source',async()=>{
    prepared=await json(join(evidence,'preparation.json'));sameIdentity(prepared,ctx);assert.equal(prepared.kind,'M6_DECLARED_MAC_DISABLED_PACKAGE_PREPARATION');
    assert.equal(prepared.status,'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION');
    report.preparation=validateMacPreparation({source:prepared.source,basePackage:prepared.baseBinding.package,disabledPackage:prepared.package,...prepared.validation});
    report.disabledCommit=prepared.disabledCommit;assert.equal(prepared.source.disabledCommit,prepared.disabledCommit);
    const original=join(evidence,'original-b.json');assert.equal(await hashFile(original),prepared.originalBeforeSha256);const originalManifest=await json(original);await assertPrimaryUnchanged(root,originalManifest);
    // Rebuild D's exact table from retained B and the single declared policy
    // edit, including the changed Git blob ID, byte count and content digest.
    const source=restoreMacSourceManifest(prepared.source,originalManifest,await readFile(join(root,POLICY_PATH)));
    await assertMacDerivedSource(prepared.source.staging.checkout,source);assert.equal(await hashFile(prepared.source.staging.marker),prepared.source.staging.markerSha256);
    assert.equal(dirname(prepared.source.staging.directory),ctx.temp);assert.equal(dirname(prepared.source.staging.checkout),prepared.source.staging.directory);
    assert.equal(await hashFile(join(evidence,'source-diff.patch')),prepared.source.diffSha256);report.preparationSha256=await hashFile(join(evidence,'preparation.json'));
  });
  await check('same real M4 installed B and complete signed native D inventories',async()=>{
    b=await inspectAdmittedB(ctx,inspection,'gate');assert.deepEqual(b.binding,prepared.baseBinding);
    d=await inspectCurrentMac(prepared.app,inspection);assert.deepEqual(d.evidence,prepared.package);assert.deepEqual(d.signature,prepared.signature);
    assert.equal(await hashFile(join(evidence,'disabled-package-inventory.json')),prepared.inventoryFileSha256);assert.deepEqual(d.files,await json(join(evidence,'disabled-package-inventory.json')));
    report.packageInventories={B:b.observed.evidence.bundleInventorySha256,D:d.evidence.bundleInventorySha256};
  });
  await check('three launches same account real crypto and nine successes three precise policy refusals',async()=>{
    runtime=await json(join(evidence,'runtime.json'));report.acceptance=requireMacRuntimePass(runtime,ctx);
    assert.equal(runtime.preparationSha256,report.preparationSha256);assert.equal(runtime.disabledCommit,prepared.disabledCommit);
    assert.deepEqual(runtime.inputs.B.binding,prepared.baseBinding);assert.deepEqual(runtime.inputs.D.package,prepared.package);
    assert.deepEqual(runtime.packageInventories.after,report.packageInventories);
    for(const stage of runtime.stages) {
      assert.equal(stage.account.uid,ctx.uid);assert.equal(stage.account.euid,ctx.euid);assert.equal(stage.account.homeSha256,ctx.homeSha256);
      assert.deepEqual(stage.package,stage.packageRole==='D'?d.evidence:b.observed.evidence);
      assert.deepEqual(stage.ciphertext,await json(join(evidence,stage.name+'-ciphertext.json')));
    }
    assert.deepEqual(runtime.sourceSha256,report.sourceSha256);assert.equal(await hashFile(join(here,'../posix/ciphertext-snapshot.py')),CIPHERTEXT_HELPER_SHA256);
    report.runtimeSha256=await hashFile(join(evidence,'runtime.json'));
  });
  await check('independent saved peer identity and loopback port are reclaimed',async()=>{
    report.fixtureReclamation=await waitProductCoresStopped(b.observed.runtime.assets,runtime.stages.at(-1).independentAfter.roles);
    assert.equal(report.fixtureReclamation.confirmed,true);assert.equal(report.fixtureReclamation.roles[0].portBindable,true);
  });
  await check('bounded preparation and runtime commands preserve their exact logs',async()=>{
    const rows=await json(join(evidence,'commands.json'));assert.deepEqual(rows.map(row=>row.name),['pure-tests','prepare-mac-disabled','run-mac-disabled']);
    assert.deepEqual(prepared.steps.map(row=>row.name),PREPARATION_STEPS);
    for(const row of [...rows,...prepared.steps]){assert.equal(row.status,'PASS');assert.equal(row.credentialEnvironmentAbsent,true);assert.equal(await hashFile(join(evidence,row.log.file)),row.log.sha256);}
  });
  if(report.checks.every(row=>row.passed))report.status='PASS_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP';
  report.compatibilityResult=report.status==='PASS_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP'?report.status:runtime?'FAIL':'NOT_EXECUTED';
  report.finishedAt=new Date().toISOString();await writeJson(join(evidence,'gate.json'),report);
  assert.equal(report.status,'PASS_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP','Mac D outer gate failed');return report;
}
export function validateCollectionIdentity(environment,original,ctx,originalHash) {
  sameIdentity(environment,ctx);sameIdentity(original,ctx);assert.equal(environment.kind,'M6_MAC_DISABLED_ENVIRONMENT');
  assert.equal(environment.status,'PASS_NATIVE_IDENTITY');assert.equal(original.status,'PASS_NATIVE_IDENTITY');assert.equal(environment.originalEnvironmentSha256,originalHash);
  assert.ok(Object.keys(environment.sourceSha256??{}).length&&Object.keys(environment.gitSourceObjects??{}).length);
  for(const [name,hash]of Object.entries(original.sourceSha256))assert.equal(environment.sourceSha256[name],hash,'Original freeze was overwritten');
  for(const name of Object.keys(environment.sourceSha256))assert.match(environment.gitSourceObjects[name]??'',/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/,'Every collected source needs its exact B Git object');
}
export async function collect(ctx) {
  const {evidence,upload,originalMac}=paths(ctx);await mkdir(upload,{recursive:true});assert.equal(await realpath(upload),upload);assert.deepEqual(await readdir(upload),[]);
  const environment=await json(join(evidence,'environment.json')),original=await json(join(evidence,'original-mac-environment.json'));
  const originalHash=await hashFile(join(evidence,'original-mac-environment.json'));assert.equal(await hashFile(join(originalMac,'environment.json')),originalHash);
  validateCollectionIdentity(environment,original,ctx,originalHash);
  const allowed=new Set(['environment.json','original-mac-environment.json','commands.json','original-b.json','preparation.json','runtime.json','gate.json','source-diff.patch','disabled-package-inventory.json',
    ...Object.keys(M4_FILES).map(name=>'m4-'+name+'.json'),...['prepare-before','prepare-after','runtime-before','runtime-after','gate'].map(name=>name+'-installed-b.json'),
    ...['B-create','D-disabled','B-restored'].map(name=>name+'-ciphertext.json'),...['pure-tests','prepare-mac-disabled','run-mac-disabled',...PREPARATION_STEPS].map(name=>name+'.log')]);
  const files=[];let total=0;
  for(const name of (await readdir(evidence)).sort()) {
    assert.ok(allowed.has(name),'Unexpected Mac D evidence');const path=join(evidence,name),stat=await ordinary(path),extension=extname(name);
    assert.ok(stat.size<=(extension==='.json'?MAX_JSON:extension==='.patch'?16384:MAX_LOG+8192));if(extension==='.json')JSON.parse(await readFile(path,'utf8'));
    total+=stat.size;assert.ok(total<=MAX_TOTAL);const sha256=await hashFile(path);await copyFile(path,join(upload,name),constants.COPYFILE_EXCL);
    assert.equal(await hashFile(join(upload,name)),sha256);assert.equal(await hashFile(path),sha256);files.push({file:name,bytes:stat.size,sha256});
  }
  await writeJson(join(upload,'artifact-index.json'),{schemaVersion:1,kind:'M6_MAC_DISABLED_EVIDENCE',status:'BOUNDED_REPORTS_ONLY',...ctx,
    environmentSha256:await hashFile(join(evidence,'environment.json')),originalEnvironmentSha256:originalHash,files,totalBytes:total,packagesUploaded:false,userDataUploaded:false});
}
export async function main(mode) {
  const ctx=await nativeContext();if(mode==='record')return recordEnvironment(ctx);if(mode==='gate')return gate(ctx);if(mode==='collect')return collect(ctx);
  await frozenEnvironment(ctx);
  if(mode==='test')return runCommand(ctx,'pure-tests',process.execPath,['--test',...TESTS.map(name=>join(here,name))],180000);
  if(mode==='prepare')return runCommand(ctx,'prepare-mac-disabled',process.execPath,[join(here,'prepare-macos.mjs')],35*60*1000);
  if(mode==='run')return runCommand(ctx,'run-mac-disabled',process.execPath,[join(here,'run-macos.mjs')],15*60*1000,
    await fixtureChildEnvironment(ctx,childEnvironment(process.env)));
  throw new Error('Expected record, test, prepare, run, gate or collect');
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try{await main(process.argv[2]);}catch(error){console.error(JSON.stringify({status:'FAIL',message:String(error.message).slice(0,2000)}));process.exitCode=1;}
}
