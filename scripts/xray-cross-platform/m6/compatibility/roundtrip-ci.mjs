/** Same Windows product job only: real installed B -> genuine rebuilt A -> A/B/A. */
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,readFile,copyFile,readdir,lstat} from 'node:fs/promises';
import {join,resolve,relative,sep,extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {projectRoot,hashFile,inside,waitProductCoresStopped} from '../../m4/product/support.mjs';
import {BASELINE_REMOTE,compatibilityRoot,bindInput,readBoundInput} from './inputs.mjs';
import {hostedContext,noLinks,writeJson,writeLog,MAX_JSON_BYTES,MAX_LOG_BYTES} from './baseline-support.mjs';
import {main as baselineMain,preparationGate,verificationSources,evidenceRoot as baselineRoot,collectEvidence as collectBaseline,uploadRoot as baselineUpload} from './baseline-ci.mjs';
import {validateM4Admission,validateRoundTripReport,requireRunIdentity,credentialFreeChildEnvironment} from './roundtrip-contract.mjs';

const execute=promisify(execFile);
export const roundtripRoot=join(compatibilityRoot,'evidence/windows-roundtrip');
const uploadRoot=join(compatibilityRoot,'.runtime/roundtrip-upload'),m4Root=join(projectRoot,'scripts/xray-cross-platform/evidence/m4/product-ci/win32-x64');
const m4Names={environment:'environment.json',gate:'gate.json',candidate:'candidate.json',installation:'windows-installation/evidence.json',
  matrix:'matrix-executables.json',product:'product/product.json',shared:'shared/shared.json'};
const relativePath=path=>relative(projectRoot,path).split(sep).join('/');
const json=async path=>{await noLinks(path);assert.ok((await lstat(path)).size<=MAX_JSON_BYTES,'Evidence JSON too large');return JSON.parse(await readFile(path,'utf8'));};

async function context() {
  const value=await hostedContext();
  assert.equal(process.env.GITHUB_JOB,'product','M6 must continue in the actual M4 product job');
  assert.equal(process.env.PRODUCT_PLATFORM,'win32-x64');assert.equal(process.env.PRODUCT_MACHINE,'AMD64');
  return value;
}
async function sources() {
  const value=await verificationSources();
  for(const name of ['.github/workflows/xray-product.yml','scripts/xray-cross-platform/m4/run-product-ci.py',
    'scripts/xray-cross-platform/m4/installation/windows/run-windows.py','apps/desktop/tests/fixtures/networkServers.ts',
    'apps/desktop/tests/fixtures/network-test-key.pem','apps/desktop/tests/fixtures/network-test-cert.pem','apps/desktop/tests/fixtures/network-geo-cert.pem'])
    value[name]=await hashFile(await noLinks(join(projectRoot,name)));
  return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)));
}
async function frozenContext(ctx) {
  const frozen=await json(join(roundtripRoot,'environment.json'));requireRunIdentity(frozen,ctx,'M6 environment');
  assert.equal(frozen.job,'product');assert.deepEqual(await sources(),frozen.sourceSha256,'M6 verification source changed');
  assert.equal(await hashFile(join(m4Root,'environment.json')),frozen.m4EnvironmentSha256,'M4 environment was replaced');
  const head=(await execute('git',['rev-parse','HEAD'],{cwd:projectRoot,windowsHide:true,env:credentialFreeChildEnvironment(process.env)})).stdout.trim();assert.equal(head,ctx.sourceCommit);
  return frozen;
}
async function receipts(ctx) {
  const value={context:ctx};
  for(const [key,name]of Object.entries(m4Names))value[key]=await json(join(m4Root,name));
  value.candidateRaw=await readFile(join(m4Root,m4Names.candidate));
  const selected=validateM4Admission(value);
  for(const [name,expected]of Object.entries(value.environment.sourceSha256)) {
    const path=resolve(projectRoot,name);assert.ok(inside(projectRoot,path));
    assert.equal(await hashFile(await noLinks(path)),expected,'Frozen M4 source changed: '+name);
  }
  const installer=resolve(projectRoot,value.installation.producer.installer);assert.ok(inside(projectRoot,installer));await noLinks(installer);
  assert.equal(await hashFile(installer),selected.installerSha256,'The same-job NSIS artifact changed');
  return {value,selected};
}
async function command(name,args,timeout,executable=process.execPath) {
  const path=join(roundtripRoot,'commands.json');let rows=[];
  try{rows=await json(path);}catch(error){if(error.code!=='ENOENT')throw error;}
  const row={name,status:'RUNNING',startedAt:new Date().toISOString()};rows.push(row);await writeJson(path,rows);
  console.log('M6 '+name);
  try {
    const env=credentialFreeChildEnvironment({...process.env,PYTHONDONTWRITEBYTECODE:'1'});
    assert.ok(!Object.keys(env).some(key=>/^(?:GH_TOKEN|GITHUB_TOKEN|XRAY_ENGINE_GITHUB_TOKEN|ACTIONS_RUNTIME_TOKEN|ACTIONS_ID_TOKEN_REQUEST_TOKEN|NODE_AUTH_TOKEN|NPM_TOKEN)$/i.test(key)));
    row.childCredentialEnvironmentAbsent=true;
    const result=await execute(executable,args,{cwd:projectRoot,env,windowsHide:true,timeout,maxBuffer:4*1024*1024});
    row.status='PASS';row.log=await writeLog(join(roundtripRoot,name+'.log'),result.stdout,result.stderr);return result;
  }catch(error){row.status='FAIL';row.exitCode=error.code??null;row.signal=error.signal??null;
    row.log=await writeLog(join(roundtripRoot,name+'.log'),error.stdout??'',error.stderr??error.message);throw error;}
  finally{row.finishedAt=new Date().toISOString();await writeJson(path,rows);}
}
async function inventory(role,phase,input) {
  const output=join(roundtripRoot,role+'-'+phase+'-inventory.json');
  await command(role+'-'+phase+'-inventory',[join(compatibilityRoot,'inspect-package-tree.py'),'--input',relativePath(input),'--output',relativePath(output)],180000,'python');
  return json(output);
}
async function admission(ctx) {
  await frozenContext(ctx);const report=await json(join(roundtripRoot,'admission.json'));
  requireRunIdentity(report,ctx,'M6 admission');assert.equal(report.status,'PASS_SAME_JOB_INSTALLED_B_ADMISSION');
  const {selected}=await receipts(ctx);assert.deepEqual(selected,report.selectedB);
  for(const [key,name]of Object.entries(m4Names))assert.equal(await hashFile(join(m4Root,name)),report.m4ReceiptSha256[key],'An admitted M4 receipt changed');
  return report;
}

async function admit(ctx) {
  await frozenContext(ctx);const {selected}=await receipts(ctx),m4ReceiptSha256={};
  for(const [key,name]of Object.entries(m4Names)) {
    const source=join(m4Root,name);m4ReceiptSha256[key]=await hashFile(source);await copyFile(source,join(roundtripRoot,'m4-'+key+'.json'));
  }
  const input=join(roundtripRoot,'candidate-input.json');
  await bindInput({role:'candidate',executable:join(projectRoot,selected.executable),receiptPath:join(m4Root,'candidate.json'),output:input});
  const full=await inventory('candidate','before',input);assert.equal(full.inventorySha256,selected.installedInventorySha256);
  await writeJson(join(roundtripRoot,'admission.json'),{schemaVersion:1,status:'PASS_SAME_JOB_INSTALLED_B_ADMISSION',platformKey:'win32-x64',
    sourceCommit:ctx.sourceCommit,runId:ctx.runId,runAttempt:ctx.runAttempt,selectedB:selected,m4ReceiptSha256,candidateInputSha256:await hashFile(input)});
}
async function prepare(ctx) {
  await admission(ctx);
  await command('genuine-baseline-build',[join(compatibilityRoot,'prepare-windows-baseline.mjs'),'--source-checkout',projectRoot,'--source-ref',BASELINE_REMOTE,
    '--output',join(baselineRoot,'baseline-build.json')],30*60*1000);
  await preparationGate(ctx);
  const baselineInput=join(baselineRoot,'baseline-input.json');await inventory('baseline','before',baselineInput);
  await writeJson(join(roundtripRoot,'preparation.json'),{schemaVersion:1,status:'PASS_SAME_JOB_GENUINE_A_PREPARATION',platformKey:'win32-x64',
    sourceCommit:ctx.sourceCommit,baselineSourceCommit:BASELINE_REMOTE,runId:ctx.runId,runAttempt:ctx.runAttempt,
    baselineGateSha256:await hashFile(join(baselineRoot,'gate.json')),baselineBuildSha256:await hashFile(join(baselineRoot,'baseline-build.json')),
    baselineInputSha256:await hashFile(baselineInput)});
}
async function prepared(ctx) {
  await admission(ctx);const value=await json(join(roundtripRoot,'preparation.json'));requireRunIdentity(value,ctx,'A preparation context');
  assert.equal(value.status,'PASS_SAME_JOB_GENUINE_A_PREPARATION');assert.equal(value.baselineSourceCommit,BASELINE_REMOTE);
  for(const [key,name]of [['baselineGateSha256','gate.json'],['baselineBuildSha256','baseline-build.json'],['baselineInputSha256','baseline-input.json']])
    assert.equal(await hashFile(join(baselineRoot,name)),value[key]);
  const gate=await json(join(baselineRoot,'gate.json'));requireRunIdentity(gate,ctx,'A preparation gate');
  assert.equal(gate.status,'PASS_BASELINE_SOURCE_PACKAGE_PREPARATION');assert.equal(gate.baselineSourceCommit,BASELINE_REMOTE);return value;
}
async function run(ctx) {
  await prepared(ctx);
  await command('application-roundtrip',[join(compatibilityRoot,'run-windows-roundtrip.mjs'),'--baseline',join(baselineRoot,'baseline-input.json'),
    '--candidate',join(roundtripRoot,'candidate-input.json'),'--output',join(roundtripRoot,'roundtrip.json')],15*60*1000);
}
async function gate(ctx) {
  const report={schemaVersion:1,kind:'M6_SAME_JOB_APPLICATION_ROUNDTRIP_GATE',status:'FAIL',platformKey:'win32-x64',sourceCommit:ctx.sourceCommit,
    baselineSourceCommit:BASELINE_REMOTE,runId:ctx.runId,runAttempt:ctx.runAttempt,job:'product',checks:[],installerSemverUpgradeTested:false};
  const check=async(name,work)=>{try{await work();report.checks.push({name,passed:true});}catch(error){report.checks.push({name,passed:false,error:String(error.message).slice(0,1500)});}};
  let frozen,admitted,preparation,baseline,candidate,candidateProduct,execution;
  await check('same frozen verification source and Windows product job',async()=>{frozen=await frozenContext(ctx);report.sourceSha256=frozen.sourceSha256;
    report.environmentSha256=await hashFile(join(roundtripRoot,'environment.json'));});
  await check('same admitted M4 gate and actual NSIS matrix B',async()=>{admitted=await admission(ctx);report.m4ReceiptSha256=admitted.m4ReceiptSha256;report.installedB=admitted.selectedB;});
  await check('same-job genuine A source preparation',async()=>{preparation=await prepared(ctx);report.preparation=preparation;});
  await check('bound complete inputs and independently unchanged package directories',async()=>{
    const stage=join(compatibilityRoot,'.runtime/roundtrip-gate-inspection');await mkdir(stage,{recursive:true});
    baseline=(await readBoundInput(join(baselineRoot,'baseline-input.json'),stage)).input;
    const boundB=await readBoundInput(join(roundtripRoot,'candidate-input.json'),stage);candidate=boundB.input;candidateProduct=boundB.product;
    assert.equal(await hashFile(join(roundtripRoot,'candidate-input.json')),admitted.candidateInputSha256);
    report.baselineInputSha256=preparation.baselineInputSha256;report.candidateInputSha256=admitted.candidateInputSha256;
    const finalA=await inventory('baseline','after',join(baselineRoot,'baseline-input.json'));
    const finalB=await inventory('candidate','after',join(roundtripRoot,'candidate-input.json'));
    const beforeA=await json(join(roundtripRoot,'baseline-before-inventory.json')),beforeB=await json(join(roundtripRoot,'candidate-before-inventory.json'));
    assert.deepEqual(finalA,beforeA);assert.deepEqual(finalB,beforeB);assert.equal(finalB.inventorySha256,admitted.selectedB.installedInventorySha256);
    report.packageInventories={baseline:finalA,candidate:finalB};
  });
  await check('A B A public state, twelve real route requests and independent cleanup',async()=>{
    execution=await json(join(roundtripRoot,'roundtrip.json'));
    report.acceptance=validateRoundTripReport(execution,{baseline,candidate,baselineInventory:await json(join(roundtripRoot,'baseline-before-inventory.json')),
      candidateInventory:await json(join(roundtripRoot,'candidate-before-inventory.json')),finalBaselineInventory:report.packageInventories.baseline,
      finalCandidateInventory:report.packageInventories.candidate});
    for(const stage of execution.stages) {
      assert.equal(stage.isolation.applicationExecutable,relativePath(stage.packageRole==='baseline'?baseline.executable:candidate.executable));
      assert.equal(stage.independentAfter.roles[0].executable,relativePath(candidateProduct.assets.corePath));
    }
    assert.equal(execution.stages[1].isolation.applicationExecutable,admitted.selectedB.executable);
    for(const [key,name]of Object.entries({runner:'scripts/xray-cross-platform/m6/compatibility/run-windows-roundtrip.mjs',
      inputs:'scripts/xray-cross-platform/m6/compatibility/inputs.mjs',support:'scripts/xray-cross-platform/m4/product/support.mjs',peers:'apps/desktop/scripts/fixtures/xray-app-peers.mjs'}))
      assert.equal(execution.sourceSha256[key],frozen.sourceSha256[name]);
    report.fixtureReclamation=await waitProductCoresStopped(candidateProduct.assets,execution.stages.at(-1).independentAfter.roles);
    assert.equal(report.fixtureReclamation.confirmed,true,'Independent peer cleanup was not confirmed by the external observer');
    report.executionId=execution.runId;report.roundtripSha256=await hashFile(join(roundtripRoot,'roundtrip.json'));
  });
  await check('bounded orchestration commands completed without credential inheritance',async()=>{
    const rows=await json(join(roundtripRoot,'commands.json'));
    const names=['candidate-before-inventory','roundtrip-pure-tests','genuine-baseline-build','baseline-before-inventory','application-roundtrip','baseline-after-inventory','candidate-after-inventory'];
    assert.deepEqual(rows.map(row=>row.name),names);assert.ok(rows.every(row=>row.status==='PASS'&&row.childCredentialEnvironmentAbsent===true));
    for(const row of rows)assert.equal(await hashFile(join(roundtripRoot,row.log.file)),row.log.sha256);
  });
  if(report.checks.every(row=>row.passed))report.status='PASS_APPLICATION_PACKAGE_ROUNDTRIP';
  report.compatibilityResult=report.status==='PASS_APPLICATION_PACKAGE_ROUNDTRIP'?'PASS_APPLICATION_PACKAGE_ROUNDTRIP':execution?'FAIL':'NOT_EXECUTED';
  report.finishedAt=new Date().toISOString();await writeJson(join(roundtripRoot,'gate.json'),report);
  assert.equal(report.status,'PASS_APPLICATION_PACKAGE_ROUNDTRIP','M6 same-job compatibility gate failed; see gate.json');
}

const allowed=new Set(['environment.json','admission.json','candidate-input.json','preparation.json','roundtrip.json','gate.json','commands.json',
  ...Object.keys(m4Names).map(key=>'m4-'+key+'.json'),...['baseline','candidate'].flatMap(role=>['before','after'].map(phase=>role+'-'+phase+'-inventory.json')),
  ...['candidate-before-inventory','roundtrip-pure-tests','genuine-baseline-build','baseline-before-inventory','application-roundtrip','baseline-after-inventory','candidate-after-inventory'].map(name=>name+'.log')]);
async function collect(ctx) {
  await mkdir(uploadRoot,{recursive:true});await noLinks(uploadRoot);assert.deepEqual(await readdir(uploadRoot),[]);
  const records=[];let total=0;
  for(const name of (await readdir(roundtripRoot)).sort()) {
    assert.ok(allowed.has(name),'Unexpected roundtrip evidence');const path=await noLinks(join(roundtripRoot,name)),stat=await lstat(path);
    assert.ok(stat.isFile()&&stat.nlink===1&&stat.size<=(extname(name)==='.json'?MAX_JSON_BYTES:MAX_LOG_BYTES));
    if(extname(name)==='.json')JSON.parse(await readFile(path,'utf8'));
    total+=stat.size;assert.ok(total<=16*1024*1024);
    records.push({file:name,bytes:stat.size,sha256:await hashFile(path)});
  }
  for(const row of records)await copyFile(join(roundtripRoot,row.file),join(uploadRoot,row.file));
  await collectBaseline();await mkdir(join(uploadRoot,'baseline'));
  for(const name of await readdir(baselineUpload)) {
    const path=join(baselineUpload,name),stat=await lstat(path);assert.ok(stat.isFile());
    total+=stat.size;assert.ok(total<=32*1024*1024);await copyFile(path,join(uploadRoot,'baseline',name));
    records.push({file:'baseline/'+name,bytes:stat.size,sha256:await hashFile(path)});
  }
  await writeJson(join(uploadRoot,'evidence-index.json'),{schemaVersion:1,kind:'M6_SAME_JOB_ROUNDTRIP_EVIDENCE',platformKey:'win32-x64',sourceCommit:ctx.sourceCommit,
    baselineSourceCommit:BASELINE_REMOTE,runId:ctx.runId,runAttempt:ctx.runAttempt,files:records,totalBytes:total,packagesUploaded:false,userDataUploaded:false});
}
export async function main(action) {
  const ctx=await context();await mkdir(roundtripRoot,{recursive:true});await noLinks(roundtripRoot);
  if(action==='record') {
    assert.deepEqual(await readdir(roundtripRoot),[]);await baselineMain('record');
    await writeJson(join(roundtripRoot,'environment.json'),{schemaVersion:1,status:'PASS_NATIVE_IDENTITY',platformKey:'win32-x64',job:'product',
      sourceCommit:ctx.sourceCommit,runId:ctx.runId,runAttempt:ctx.runAttempt,context:ctx,sourceSha256:await sources(),
      m4EnvironmentSha256:await hashFile(join(m4Root,'environment.json')),baselineSourceCommit:BASELINE_REMOTE});
  }else if(action==='admit')await admit(ctx);
  else if(action==='test'){await admission(ctx);await baselineMain('test');await command('roundtrip-pure-tests',[ '--test',join(compatibilityRoot,'roundtrip-ci.test.mjs')],120000);}
  else if(action==='fetch'){await admission(ctx);await baselineMain('fetch');}
  else if(action==='prepare')await prepare(ctx);
  else if(action==='run')await run(ctx);
  else if(action==='gate')await gate(ctx);
  else if(action==='collect')await collect(ctx);
  else throw new Error('Expected record, admit, test, fetch, prepare, run, gate or collect');
  console.log('M6 same-job step complete: '+action);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await main(process.argv[2]);
