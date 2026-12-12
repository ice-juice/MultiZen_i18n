/** Same-job B/D/B orchestration; the outer gate never accepts preparation-only PASS. */
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {constants} from 'node:fs';
import {readFile,mkdir,lstat,readdir,copyFile} from 'node:fs/promises';
import {join,resolve,dirname,extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {hostedContext,noLinks,writeJson,writeLog,MAX_JSON_BYTES,MAX_LOG_BYTES} from '../baseline-support.mjs';
import {compatibilityRoot,readBoundInput,inspectWindowsPackage} from '../inputs.mjs';
import {requireRunIdentity} from '../roundtrip-contract.mjs';
import {verificationSources} from '../baseline-ci.mjs';
import {hashFile,projectRoot,waitProductCoresStopped} from '../../../m4/product/support.mjs';
import {cleanEnvironment,assertPrimaryUnchanged,assertDerivedSource,digest} from './source-variant.mjs';
import {readSourceEvidence,sourceEvidenceLimit} from './source-evidence.mjs';
import {validatePreparation} from './contract.mjs';
import {validateRuntimeReport,CIPHERTEXT_HELPER_SHA256} from './runtime-contract.mjs';
import {portable} from './windows-processes.mjs';

const execute=promisify(execFile),base=dirname(fileURLToPath(import.meta.url));
export const evidenceRoot=join(base,'evidence/windows'),uploadRoot=join(compatibilityRoot,'.runtime/disabled-upload');
const candidate=join(compatibilityRoot,'evidence/windows-roundtrip/candidate-input.json'),preparation=join(evidenceRoot,'preparation.json'),runtime=join(evidenceRoot,'runtime.json');
const json=async path=>{await noLinks(path);assert.ok((await lstat(path)).size<=MAX_JSON_BYTES);return JSON.parse(await readFile(path,'utf8'));};
async function context() {
  const ctx=await hostedContext();assert.equal(process.env.GITHUB_JOB,'product');assert.equal(process.env.PRODUCT_PLATFORM,'win32-x64');assert.equal(process.env.PRODUCT_MACHINE,'AMD64');return ctx;
}
async function frozen(ctx) {
  const path=join(compatibilityRoot,'evidence/windows-roundtrip/environment.json'),value=await json(path);requireRunIdentity(value,ctx,'Frozen M6 source');assert.equal(value.job,'product');
  const sources=await verificationSources();for(const [name,hash]of Object.entries(sources))assert.equal(value.sourceSha256[name],hash,'D source differs from pre-install M6 freeze: '+name);
  for(const [name,hash]of Object.entries(value.sourceSha256))assert.equal(await hashFile(await noLinks(join(projectRoot,name))),hash);
  return {environmentSha256:await hashFile(path),sourceSha256:value.sourceSha256};
}
async function command(name,script,args,timeout,executable=process.execPath) {
  const path=join(evidenceRoot,'commands.json');let rows=[];try{rows=await json(path);}catch(error){if(error.code!=='ENOENT')throw error;}
  const row={name,status:'RUNNING',childCredentialEnvironmentAbsent:true,startedAt:new Date().toISOString()};rows.push(row);await writeJson(path,rows);
  try {const result=await execute(executable,[script,...args],{cwd:projectRoot,env:{...cleanEnvironment(),PYTHONDONTWRITEBYTECODE:'1'},windowsHide:true,timeout,maxBuffer:4*1024*1024});
    row.log=await writeLog(join(evidenceRoot,name+'.log'),result.stdout,result.stderr);row.status='PASS';return result;}
  catch(error){row.status='FAIL';row.exitCode=error.code??null;row.log=await writeLog(join(evidenceRoot,name+'.log'),error.stdout??'',error.stderr??error.message);throw error;}
  finally{row.finishedAt=new Date().toISOString();await writeJson(path,rows);}
}
export async function gate(ctx) {
  const report={schemaVersion:1,kind:'M6_SAME_JOB_DISABLED_POLICY_ROUNDTRIP_GATE',status:'FAIL',platformKey:'win32-x64',sourceCommit:ctx.sourceCommit,
    runId:ctx.runId,runAttempt:ctx.runAttempt,job:'product',compatibilityResult:'NOT_EXECUTED',checks:[],installerSemverUpgradeTested:false};
  const check=async(name,work)=>{try{await work();report.checks.push({name,passed:true});}catch(error){report.checks.push({name,passed:false,error:String(error.message).slice(0,1500)});}};
  let prepared,run,b,d;const inspection=join(compatibilityRoot,'.runtime/disabled-gate');await mkdir(inspection,{recursive:true});
  await check('same frozen Windows product source and CI identity',async()=>Object.assign(report,await frozen(ctx)));
  await check('declared one-policy D and unchanged original B source',async()=>{
    prepared=await readSourceEvidence(preparation);requireRunIdentity(prepared,ctx,'D preparation');assert.equal(prepared.status,'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION');
    report.preparation=validatePreparation({source:prepared.source,basePackage:prepared.baseBinding.package,disabledPackage:prepared.package,...prepared.validation});
    report.disabledCommit=prepared.disabledCommit;assert.equal(prepared.disabledCommit,prepared.source.disabledCommit);
    const source=join(evidenceRoot,'original-b.json');assert.equal(await hashFile(source),prepared.originalBeforeSha256);
    await assertPrimaryUnchanged(projectRoot,await readSourceEvidence(source));await assertDerivedSource(prepared.source.staging.checkout,prepared.source);
    assert.equal(await hashFile(await noLinks(prepared.source.staging.marker)),prepared.source.staging.markerSha256);
    report.preparationSha256=await hashFile(preparation);
  });
  await check('exact complete B D packages and current directory inventories',async()=>{
    b=await readBoundInput(candidate,inspection);assert.equal(b.inputSha256,prepared.baseBinding.inputSha256);assert.deepEqual(b.input.package,prepared.baseBinding.package);
    d=await inspectWindowsPackage(prepared.executable,inspection);assert.deepEqual(d.evidence,prepared.package);
    const bPath=join(evidenceRoot,'gate-b-inventory.json'),dPath=join(evidenceRoot,'gate-d-inventory.json');
    await command('gate-b-inventory',join(compatibilityRoot,'inspect-package-tree.py'),['--input',portable(candidate),'--output',portable(bPath)],180000,'python');
    await command('gate-d-inventory',join(base,'inspect-disabled-package.py'),['--preparation',portable(preparation),'--output',portable(dPath)],180000,'python');
    run=await json(runtime);assert.deepEqual({B:await json(bPath),D:await json(dPath)},run.packageInventories.after);
    assert.equal(run.packageInventories.before.B.inventorySha256,prepared.baseBefore.inventorySha256);report.packageInventories=run.packageInventories.after;
  });
  await check('three real launches nine successes three explicit policy refusals and preserved data',async()=>{
    run??=await json(runtime);requireRunIdentity(run,ctx,'B D B runtime');assert.equal(run.preparationSha256,report.preparationSha256);
    assert.equal(run.result,'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP');assert.equal(run.disabledCommit,prepared.disabledCommit);
    assert.deepEqual(run.inputs.B,b.input);assert.deepEqual(run.inputs.D.package,d.evidence);
    assert.equal(run.inputs.D.preparationSha256,report.preparationSha256);report.acceptance=validateRuntimeReport(run);
    for(const stage of run.stages) {
      assert.deepEqual(stage.package,stage.packageRole==='D'?d.evidence:b.input.package);
      assert.equal(stage.isolation.applicationExecutable,portable(stage.packageRole==='D'?d.executable:b.input.executable));
      assert.deepEqual(stage.ciphertext,await json(join(evidenceRoot,stage.name+'-ciphertext.json')));
    }
    for(const [name,hash]of Object.entries(run.sourceSha256))assert.equal(report.sourceSha256[name],hash,'Runtime source was not frozen');
    assert.equal(await hashFile(join(compatibilityRoot,'posix/ciphertext-snapshot.py')),CIPHERTEXT_HELPER_SHA256);
    report.runtimeSha256=await hashFile(runtime);report.executionId=run.executionId;
  });
  await check('independent peer identity is stopped after the complete cycle',async()=>{
    report.fixtureReclamation=await waitProductCoresStopped(b.product.assets,run.stages.at(-1).independentAfter.roles);assert.equal(report.fixtureReclamation.confirmed,true);
  });
  await check('bounded commands and preparation steps completed without credential inheritance',async()=>{
    const rows=await json(join(evidenceRoot,'commands.json'));
    assert.deepEqual(rows.map(row=>row.name),['pure-tests','prepare-disabled','run-disabled-roundtrip','gate-b-inventory','gate-d-inventory']);
    assert.ok(rows.every(row=>row.status==='PASS'&&row.childCredentialEnvironmentAbsent===true));
    assert.deepEqual(prepared.steps.map(row=>row.name),['b-before-inventory','yarn-version','locked-dependencies','private-electron-download','unchanged-unified-package-entry','b-after-inventory']);
    for(const row of [...rows,...prepared.steps]){assert.equal(row.status,'PASS');assert.equal(await hashFile(join(evidenceRoot,row.log.file)),row.log.sha256);}
    assert.equal(await hashFile(join(evidenceRoot,'source-diff.patch')),prepared.source.diffSha256);
  });
  if(report.checks.every(row=>row.passed))report.status='PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP';
  report.compatibilityResult=report.status==='PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP'?report.status:run?'FAIL':'NOT_EXECUTED';
  report.finishedAt=new Date().toISOString();await writeJson(join(evidenceRoot,'gate.json'),report);
  assert.equal(report.status,'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP','D gate failed; preparation PASS cannot substitute for runtime');return report;
}
export async function copyFrozenEnvironment({context:ctx,source,destination,expectedSha256}) {
  await noLinks(source);const stat=await lstat(source);assert.ok(stat.isFile()&&stat.nlink===1&&stat.size<=MAX_JSON_BYTES);
  const raw=await readFile(source),value=JSON.parse(raw.toString('utf8')),sha256=digest(raw);
  requireRunIdentity(value,ctx,'Collected original Windows M6 environment');assert.equal(value.status,'PASS_NATIVE_IDENTITY');assert.equal(value.job,'product');
  for(const key of ['sourceCommit','runId','runAttempt'])assert.equal(value.context?.[key],ctx[key],'Frozen environment context differs: '+key);
  assert.ok(value.sourceSha256&&Object.keys(value.sourceSha256).length>0,'Frozen source hashes are missing');
  for(const hash of Object.values(value.sourceSha256))assert.match(hash,/^[a-f0-9]{64}$/);
  if(expectedSha256!==undefined)assert.equal(sha256,expectedSha256,'Frozen environment differs from gate hash');
  assert.notEqual(resolve(source),resolve(destination));await noLinks(dirname(destination));
  await copyFile(source,destination,constants.COPYFILE_EXCL);
  assert.equal(await hashFile(destination),sha256,'Copied frozen environment bytes changed');assert.equal(await hashFile(source),sha256,'Original frozen environment changed during collection');
  return {file:'environment.json',bytes:raw.length,sha256};
}
export async function collect(ctx) {
  await mkdir(uploadRoot,{recursive:true});await noLinks(uploadRoot);assert.deepEqual(await readdir(uploadRoot),[]);
  let expectedSha256;try{expectedSha256=(await json(join(evidenceRoot,'gate.json'))).environmentSha256;}catch(error){if(error.code!=='ENOENT')throw error;}
  const environment=await copyFrozenEnvironment({context:ctx,source:join(compatibilityRoot,'evidence/windows-roundtrip/environment.json'),
    destination:join(uploadRoot,'environment.json'),expectedSha256});
  const allowed=new Set(['commands.json','preparation.json','original-b.json','source-diff.patch','runtime.json','gate.json',
    ...['b-before','b-after','runtime-b-before','runtime-b-after','runtime-d-before','runtime-d-after','gate-b','gate-d'].map(name=>name+'-inventory.json'),
    ...['B-create','D-disabled','B-restored'].map(name=>name+'-ciphertext.json'),
    ...['pure-tests','prepare-disabled','run-disabled-roundtrip','gate-b-inventory','gate-d-inventory','b-before-inventory','b-after-inventory','yarn-version',
      'locked-dependencies','private-electron-download','unchanged-unified-package-entry'].map(name=>name+'.log')]);
  const files=[environment];let bytes=environment.bytes;
  for(const name of (await readdir(evidenceRoot)).sort()) {
    assert.ok(allowed.has(name),'Unexpected disabled evidence file');const path=await noLinks(join(evidenceRoot,name)),stat=await lstat(path);
    assert.ok(stat.isFile()&&stat.nlink===1&&stat.size<=(extname(name)==='.json'?sourceEvidenceLimit(name):extname(name)==='.patch'?16384:MAX_LOG_BYTES),`Bounded disabled evidence required: ${name} bytes=${stat.size}`);
    if(extname(name)==='.json')JSON.parse(await readFile(path,'utf8'));bytes+=stat.size;assert.ok(bytes<=16*1024*1024);
    const sha256=await hashFile(path);await copyFile(path,join(uploadRoot,name));assert.equal(await hashFile(join(uploadRoot,name)),sha256);files.push({file:name,bytes:stat.size,sha256});
  }
  await writeJson(join(uploadRoot,'artifact-index.json'),{schemaVersion:1,kind:'M6_DISABLED_POLICY_EVIDENCE',platformKey:'win32-x64',
    sourceCommit:ctx.sourceCommit,runId:ctx.runId,runAttempt:ctx.runAttempt,environmentSha256:environment.sha256,files,totalBytes:bytes,status:'BOUNDED_REPORTS_ONLY'});
}
export async function main(mode) {
  const ctx=await context();await mkdir(evidenceRoot,{recursive:true});await noLinks(evidenceRoot);
  if(mode==='gate')return gate(ctx);if(mode==='collect')return collect(ctx);await frozen(ctx);
  if(mode==='test')return command('pure-tests','--test',[join(base,'source-variant.test.mjs'),join(base,'source-evidence.test.mjs'),join(base,'runtime-contract.test.mjs'),join(base,'ciphertext-source.test.mjs'),join(base,'ci.test.mjs')],180000);
  if(mode==='prepare')return command('prepare-disabled',join(base,'prepare-windows.mjs'),['--output',preparation],35*60*1000);
  if(mode==='run')return command('run-disabled-roundtrip',join(base,'run-windows.mjs'),['--preparation',preparation,'--candidate',candidate,'--output',runtime],15*60*1000);
  throw new Error('Expected test, prepare, run, gate or collect');
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try{await main(process.argv[2]);}catch(error){console.error(JSON.stringify({status:'FAIL',message:String(error.message).slice(0,2000)}));process.exitCode=1;}
}
