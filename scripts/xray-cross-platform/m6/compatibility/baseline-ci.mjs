/** Independent hosted CI entry; fetches objects and prepares bounded evidence only. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,readFile,readdir,lstat,copyFile} from 'node:fs/promises';
import {join,resolve,extname,relative,sep,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {BASELINE_REMOTE,compatibilityRoot,readBoundInput} from './inputs.mjs';
import {hostedContext,noLinks,writeJson,writeLog,MAX_JSON_BYTES,MAX_LOG_BYTES,MAX_EVIDENCE_BYTES,fixedHostedPathModel,verifyStaging,assertPathBudget,WINDOWS_PATH_BUDGET} from './baseline-support.mjs';
import {hashFile,projectRoot,inside} from '../../m4/product/support.mjs';

const execute=promisify(execFile);
export const evidenceRoot=join(compatibilityRoot,'evidence/windows-baseline');
export const uploadRoot=join(compatibilityRoot,'.runtime/ci-upload');
const expectedOrigin='https://github.com/ice-juice/MultiZen_i18n';
const digest=value=>createHash('sha256').update(value).digest('hex');
const pureTestFiles=['inputs.test.mjs','prepare-windows-baseline.test.mjs','baseline-ci.test.mjs'];

export async function verificationSources() {
  const names=new Set(['.github/workflows/xray-compatibility.yml','package.json','yarn.lock','.yarnrc.yml','apps/desktop/package.json',
    'scripts/xray-cross-platform/m4/product/support.mjs','scripts/xray-cross-platform/m4/installation/windows/updater-config.mjs','apps/desktop/scripts/fixtures/xray-app-peers.mjs']);
  // Verifier imports are included recursively; installed modules are pinned by the lockfile.
  const pending=[compatibilityRoot,join(projectRoot,'apps/desktop/src')];
  while(pending.length) {
    const directory=pending.pop();
    for(const entry of await readdir(directory,{withFileTypes:true})) {
      if(['.runtime','evidence','node_modules'].includes(entry.name))continue;
      const path=join(directory,entry.name);assert.ok(!entry.isSymbolicLink(),'Verification source link rejected');
      if(entry.isDirectory())pending.push(path);
      else if(entry.isFile())names.add(relative(projectRoot,path).split(sep).join('/'));
    }
  }
  const result={};for(const name of [...names].sort())result[name]=await hashFile(await noLinks(join(projectRoot,name)));
  return result;
}

async function readEvidence(name) {
  const path=await noLinks(join(evidenceRoot,name));assert.ok((await lstat(path)).size<=MAX_JSON_BYTES);
  return JSON.parse(await readFile(path,'utf8'));
}

export function validateSourceIdentities(context,environment,build) {
  for(const key of ['sourceCommit','runId','runAttempt'])assert.equal(environment[key],context[key],'Verification identity differs: '+key);
  assert.equal(environment.platformKey,'win32-x64');assert.equal(environment.status,'PASS_NATIVE_IDENTITY');
  assert.equal(build.sourceCommit,BASELINE_REMOTE,'The genuine A source must retain the pinned old commit');
  assert.notEqual(environment.sourceCommit,BASELINE_REMOTE,'Old A source cannot stand in for the current verification code');
  for(const key of ['sourceCommit','runId','runAttempt'])assert.equal(build.context[key],context[key],'Build execution context differs: '+key);
}

export const PREPARATION_CHECKS=['same frozen verification source and CI identity','exact baseline object fetched without ref changes',
  'pure input and CI boundary tests passed','genuine baseline source and private path budget unchanged',
  'complete baseline input and package binding','bounded successful baseline command logs'];

export async function preparationGate(context) {
  const report={schemaVersion:1,kind:'M6_BASELINE_SOURCE_PACKAGE_PREPARATION_GATE',status:'FAIL',platformKey:'win32-x64',
    sourceCommit:context.sourceCommit,baselineSourceCommit:BASELINE_REMOTE,runId:context.runId,runAttempt:context.runAttempt,
    compatibilityResult:'NOT_EXECUTED',candidateB:null,checks:[]};
  let frozen,build;
  const check=async(name,callback)=>{try{await callback();report.checks.push({name,passed:true});}
    catch(error){report.checks.push({name,passed:false,error:String(error.message).slice(0,1500)});}};
  await check(PREPARATION_CHECKS[0],async()=>{
    frozen=await readEvidence('environment.json');assert.equal(frozen.status,'PASS_NATIVE_IDENTITY');
    assert.equal(frozen.platformKey,'win32-x64');
    for(const key of ['sourceCommit','runId','runAttempt'])assert.equal(frozen[key],context[key]);
    assert.equal((await execute('git',['rev-parse','HEAD'],{cwd:projectRoot,windowsHide:true})).stdout.trim(),context.sourceCommit);
    assert.deepEqual(await verificationSources(),frozen.sourceSha256,'Verification sources changed after dependency installation');
    report.sourceSha256=frozen.sourceSha256;report.environmentSha256=await hashFile(join(evidenceRoot,'environment.json'));
  });
  await check(PREPARATION_CHECKS[1],async()=>{
    const fetched=await readEvidence('baseline-fetch.json');assert.equal(fetched.status,'PASS_EXACT_BASELINE_OBJECT_PRESENT');
    assert.equal(fetched.sourceCommit,BASELINE_REMOTE);assert.equal(fetched.refsUnchanged,true);assert.deepEqual(fetched.after,fetched.before);
    for(const key of ['sourceCommit','runId','runAttempt'])assert.equal(fetched.context[key],context[key]);
  });
  await check(PREPARATION_CHECKS[2],async()=>{
    const tests=await readEvidence('pure-tests.json');assert.equal(tests.status,'PASS_PURE_CHECKS');assert.equal(tests.productExecuted,false);
    assert.deepEqual(tests.tests,pureTestFiles);assert.equal(tests.log.sha256,await hashFile(join(evidenceRoot,'pure-tests.log')));
  });
  await check(PREPARATION_CHECKS[3],async()=>{
    build=await readEvidence('baseline-build.json');validateSourceIdentities(context,frozen,build);
    assert.equal(build.status,'PASS_BASELINE_SOURCE_PACKAGE');assert.equal(build.sourceCodeUnchanged,true);
    assert.equal(build.compatibilityResult,'NOT_EXECUTED');
    assert.equal(dirname(build.staging.directory),context.temp,'Baseline staging must be a new child of this hosted RUNNER_TEMP');
    await verifyStaging(build.staging);
    const owner=JSON.parse(await readFile(build.staging.marker,'utf8'));
    assert.equal(owner.kind,'M6_BASELINE_PRIVATE_STAGING');assert.equal(owner.sourceCommit,BASELINE_REMOTE);
    assert.equal(owner.runId,context.runId);assert.equal(owner.runAttempt,context.runAttempt);assert.equal(owner.checkout,build.staging.checkout);
    assert.equal(await hashFile(join(build.staging.directory,'baseline-source.zip')),build.sourceArchiveSha256);
    assertPathBudget(build.pathBudgetBeforeNative);assertPathBudget(build.pathBudgetBeforeStage);
    assert.deepEqual(build.pathBudgetBeforeStage.payloadPolicy,build.pathBudgetBeforeNative.payloadPolicy,'Baseline payload selection rules changed');
    assert.equal(build.pathBudgetBeforeStage.payloadPolicy?.kind,'PINNED_BASELINE_PAYLOAD_FILTERS');
    for(const [name,expected]of Object.entries(build.pathBudgetBeforeStage.payloadPolicy.sources)) {
      const path=resolve(build.staging.checkout,name);assert.ok(inside(build.staging.checkout,path));
      assert.equal(await hashFile(await noLinks(path)),expected,'Baseline payload filter source changed: '+name);
    }
    for(const value of [build.sourcePathBudget,build.applicationPathBudget])assert.ok(value.maximum>0&&value.maximum<=WINDOWS_PATH_BUDGET);
    assert.ok(build.sourceFiles.length>0&&build.sourceFiles.length===build.sourcePathBudget.files);
    for(const item of build.sourceFiles) {
      const path=resolve(build.staging.checkout,item.path);assert.ok(inside(build.staging.checkout,path));
      assert.equal(await hashFile(await noLinks(path)),item.sha256,'Exported baseline source changed: '+item.path);
    }
    assert.deepEqual(build.toolchain,{node:'22.23.5',yarn:'4.5.0',electron:'33.4.11',nodeSqlite:'11.10.0',packaging:'original genuine-baseline scripts, --dir and publish never'});
  });
  await check(PREPARATION_CHECKS[4],async()=>{
    const stage=join(compatibilityRoot,'.runtime/gate-inspection');await mkdir(stage,{recursive:true});
    const {input,inputSha256}=await readBoundInput(join(evidenceRoot,'baseline-input.json'),stage);
    assert.equal(input.role,'baseline');assert.equal(input.provenance.sourceCommit,BASELINE_REMOTE);
    assert.equal(input.provenance.receiptPath,join(evidenceRoot,'baseline-build.json'));
    assert.deepEqual(input.package,build.package);assert.equal(input.executable,build.executable);
    assert.ok(inside(build.staging.checkout,input.executable));
    report.baselineInputSha256=inputSha256;report.baselineBuildSha256=await hashFile(join(evidenceRoot,'baseline-build.json'));
    report.baselinePackage=input.package;
  });
  await check(PREPARATION_CHECKS[5],async()=>{
    assert.deepEqual(build.steps.map(step=>step.name),['archive-source','yarn-version','locked-dependencies','private-electron-download','private-node-sqlite',
      'original-baseline-xray-preparation','original-baseline-application-build','original-baseline-private-package-stage']);
    for(const step of build.steps) {
      assert.equal(step.status,'PASS');assert.equal(step.log.file,step.name+'.log');
      if(step.name==='original-baseline-private-package-stage')assert.equal(step.nodeFsWorkerPoolSize,1,'Legacy duplicate resource copies must use the isolated serial filesystem pool');
      const path=await noLinks(join(evidenceRoot,step.log.file)),stat=await lstat(path);
      assert.ok(stat.size<=MAX_LOG_BYTES);assert.equal(stat.size,step.log.bytes);assert.equal(await hashFile(path),step.log.sha256);
    }
  });
  if(report.checks.every(value=>value.passed))report.status='PASS_BASELINE_SOURCE_PACKAGE_PREPARATION';
  report.finishedAt=new Date().toISOString();await writeJson(join(evidenceRoot,'gate.json'),report);
  assert.equal(report.status,'PASS_BASELINE_SOURCE_PACKAGE_PREPARATION','Baseline preparation gate failed; see gate.json');return report;
}

export function fetchEnvironment(environment) {
  assert.ok(environment.GH_TOKEN,'Read-only CI token is required for the exact-object fetch');
  const env={...environment};
  for(const key of Object.keys(env))if(/^GIT_(?:TRACE|CONFIG)|^GIT_CURL_VERBOSE$/.test(key)||['GH_TOKEN','GITHUB_TOKEN'].includes(key))delete env[key];
  return {...env,GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_COUNT:'2',
    GIT_CONFIG_KEY_0:'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0:'AUTHORIZATION: basic '+Buffer.from('x-access-token:'+environment.GH_TOKEN).toString('base64'),
    GIT_CONFIG_KEY_1:'credential.helper',GIT_CONFIG_VALUE_1:''};
}

export async function fetchBaseline(context,environment=process.env,exec=execute,output=join(evidenceRoot,'baseline-fetch.json')) {
  const report={schemaVersion:1,kind:'M6_EXACT_BASELINE_OBJECT_FETCH',status:'RUNNING',sourceCommit:BASELINE_REMOTE,context};
  const git=async(args,env=process.env)=>(await exec('git',args,{cwd:projectRoot,env,windowsHide:true,timeout:180000,maxBuffer:1024*1024})).stdout.trim();
  const refs=async()=>({head:await git(['rev-parse','HEAD']),refsSha256:digest(await git(['for-each-ref','--format=%(refname) %(objectname)']))});
  try {
    assert.equal(await git(['rev-parse','--show-object-format']),'sha256','CI checkout must use the remote SHA256 object format');
    const origin=await git(['remote','get-url','origin']);assert.equal(origin.replace(/\.git$/,''),expectedOrigin,'Unexpected baseline remote');
    report.origin=origin;report.before=await refs();
    await git(['fetch','--no-tags','--no-prune','--no-write-fetch-head','--no-recurse-submodules','--no-auto-maintenance','--refmap=','origin',BASELINE_REMOTE],fetchEnvironment(environment));
    report.after=await refs();assert.deepEqual(report.after,report.before,'Fetching the exact baseline changed HEAD or a ref');
    assert.equal(await git(['rev-parse','--verify',BASELINE_REMOTE+'^{commit}']),BASELINE_REMOTE);
    report.tree=await git(['rev-parse',BASELINE_REMOTE+'^{tree}']);
    report.refsUnchanged=true;report.status='PASS_EXACT_BASELINE_OBJECT_PRESENT';
  }catch(error){report.status='FAIL';report.error=String(error.message).slice(0,1500);throw error;}
  finally {report.finishedAt=new Date().toISOString();await writeJson(output,report);}
  return report;
}

async function runPureTests() {
  const files=pureTestFiles;
  const report={schemaVersion:1,kind:'M6_PURE_CHECKS',status:'RUNNING',tests:files,productExecuted:false};
  try {
    const result=await execute(process.execPath,['--test',...files.map(file=>join(compatibilityRoot,file))],
      {cwd:projectRoot,timeout:120000,maxBuffer:4*1024*1024,windowsHide:true});
    report.log=await writeLog(join(evidenceRoot,'pure-tests.log'),result.stdout,result.stderr);report.status='PASS_PURE_CHECKS';
  }catch(error){report.status='FAIL';report.log=await writeLog(join(evidenceRoot,'pure-tests.log'),error.stdout??'',error.stderr??error.message);throw error;}
  finally{await writeJson(join(evidenceRoot,'pure-tests.json'),report);}
}

const permittedEvidence=new Set(['environment.json','gate.json','baseline-fetch.json','pure-tests.json','pure-tests.log','baseline-build.json','baseline-input.json',
  ...['archive-source','yarn-version','locked-dependencies','private-electron-download','private-node-sqlite',
    'original-baseline-xray-preparation','original-baseline-application-build','original-baseline-private-package-stage'].map(name=>name+'.log')]);

export async function collectEvidence(source=evidenceRoot,destination=uploadRoot) {
  await noLinks(source);await mkdir(destination,{recursive:true});await noLinks(destination);
  assert.deepEqual(await readdir(destination),[],'Evidence upload directory must be fresh');
  const items=[];let total=0;
  for(const name of (await readdir(source)).sort()) {
    assert.ok(permittedEvidence.has(name),'Unexpected evidence file: '+name);
    const path=join(source,name),stat=await lstat(path);await noLinks(path);
    assert.ok(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1,'Evidence must be an ordinary private file');
    assert.ok(stat.size<=(extname(name)==='.json'?MAX_JSON_BYTES:MAX_LOG_BYTES),'Evidence file exceeds its bound');
    total+=stat.size;assert.ok(total<=MAX_EVIDENCE_BYTES&&items.length<24,'Evidence aggregate exceeds its bound');
    if(extname(name)==='.json')JSON.parse(await readFile(path,'utf8'));
    items.push({file:name,bytes:stat.size,sha256:await hashFile(path)});
  }
  assert.ok(items.length,'No evidence was produced');
  const report={schemaVersion:1,kind:'M6_BASELINE_PREPARATION_EVIDENCE_ONLY',files:items,totalBytes:total,
    compatibilityResult:'NOT_EXECUTED',packagesUploaded:false,
    nextGate:'A/B/A must execute in the same job as the exact current Windows B package; this workflow does not run compatibility'};
  for(const item of items)await copyFile(join(source,item.file),join(destination,item.file));
  await writeJson(join(destination,'evidence-index.json'),report);return report;
}

export async function main(command) {
  const context=await hostedContext();
  await mkdir(evidenceRoot,{recursive:true});await noLinks(evidenceRoot);
  if(command==='record') {
    assert.deepEqual(await readdir(evidenceRoot),[],'Baseline evidence directory must be fresh');
    const head=(await execute('git',['rev-parse','HEAD'],{cwd:projectRoot,windowsHide:true})).stdout.trim();assert.equal(head,context.sourceCommit);
    assert.equal(JSON.parse(await readFile(join(projectRoot,'package.json'),'utf8')).packageManager,'yarn@4.5.0');
    await writeJson(join(evidenceRoot,'environment.json'),{schemaVersion:1,kind:'M6_HOSTED_BASELINE_CONTEXT',status:'PASS_NATIVE_IDENTITY',
      platformKey:'win32-x64',sourceCommit:head,runId:context.runId,runAttempt:context.runAttempt,
      sourceSha256:await verificationSources(),context,pathModel:fixedHostedPathModel(),compatibilityResult:'NOT_EXECUTED'});
  }else if(command==='fetch')await fetchBaseline(context);
  else if(command==='test')await runPureTests();
  else if(command==='gate')await preparationGate(context);
  else if(command==='collect')await collectEvidence();
  else throw new Error('Expected record, fetch, test, gate or collect');
  console.log('M6 baseline preparation step complete: '+command+'; compatibility NOT_EXECUTED');
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await main(process.argv[2]);
