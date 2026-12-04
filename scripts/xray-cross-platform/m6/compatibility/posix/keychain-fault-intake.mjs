/** GET-only GitHub K2a intake. Authentication never leaves this process or api.github.com. */
import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile,realpath} from 'node:fs/promises';
import {join,dirname,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PROOF_FILES,privateBytes,proofGraph,validateProofGraph} from './keychain-fault-admission.mjs';
import {FIXTURE_SOURCE_FILES} from './keychain-fixture-hooks.mjs';
import {validateK2aPair,sameContext,validateFaultContext} from './keychain-fault-contract.mjs';
import {recoveryLayout,validateRecoveryBinding} from './keychain-fixture-ci.mjs';
import {nativeContext,bindSources,bounded,safeEnvironment,digest} from './mac-keychain-compile.mjs';
const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../../..');
export const REPOSITORY='ice-juice/MultiZen_i18n',WORKFLOW='.github/workflows/xray-product.yml';
export const artifactName=(target,attempt)=>'xray-m6-keychain-k2a-'+target+'-'+attempt;
export function validateRun(run,sourceCommit,runId){
  assert.equal(String(run.id),runId);assert.equal(run.repository?.full_name,REPOSITORY);assert.equal(run.head_repository?.id,run.repository.id);
  assert.equal(run.head_sha,sourceCommit);assert.equal(run.path,WORKFLOW);assert.ok(['push','workflow_dispatch'].includes(run.event));assert.equal(run.status,'completed');
  assert.ok(Number.isSafeInteger(run.run_attempt)&&run.run_attempt>0);return String(run.run_attempt);
}
export function selectArtifacts(rows,runId,attempt,sourceCommit){
  const selected={};
  for(const target of ['darwin-x64','darwin-arm64']){
    const matches=rows.filter(row=>row.name===artifactName(target,attempt));assert.equal(matches.length,1,'K2A_ARTIFACT_MISSING_OR_AMBIGUOUS');const row=matches[0];
    assert.ok(Number.isSafeInteger(row.id)&&row.id>0);assert.equal(row.expired,false);assert.ok(row.size_in_bytes>0&&row.size_in_bytes<=24*1024*1024);
    assert.equal(String(row.workflow_run?.id),runId);assert.equal(row.workflow_run?.head_sha,sourceCommit);assert.match(row.digest,/^sha256:[a-f0-9]{64}$/);
    selected[target]=row;
  }return selected;
}
export function validateExport(raw,context){
  const proof=JSON.parse(raw['proof.json']);assert.equal(proof.schemaVersion,1);assert.equal(proof.kind,'M6_NORMAL_K2A_ORIGINALS');
  assert.equal(proof.status,'PASS_EXPORTED_NORMAL_K2A');sameContext(proof,context);assert.equal(proof.repository,REPOSITORY);
  assert.deepEqual(Object.keys(proof.originals).sort(),[...PROOF_FILES].sort());
  for(const name of PROOF_FILES)assert.equal(digest(raw[name]),proof.originals[name],'K2A_EXPORTED_ORIGINAL_CHANGED');
  const graph=validateProofGraph(proofGraph(raw),context.sourceCommit,context.platformKey);sameContext(graph.fixture,context);
  assert.equal(graph.recovery.environmentSha256,digest(raw['environment.json']));return graph;
}
export async function exportK2a(context,io={read:privateBytes,mkdir,writeFile,freeze:bindSources,execute:bounded}){
  validateFaultContext(context);const layout=recoveryLayout(context),environment=JSON.parse(await io.read(join(layout.outputDir,'environment.json')));
  sameContext(environment,context);assert.equal(dirname(environment.runDirectory),layout.runParent);const raw={};
  for(const name of PROOF_FILES)raw[name]=await io.read(join(['fixture.json','environment.json','recovery.json'].includes(name)?layout.outputDir:environment.runDirectory,name));
  const graph=validateProofGraph(proofGraph(raw),context.sourceCommit,context.platformKey);validateRecoveryBinding(context,environment,graph.config);
  assert.deepEqual(await io.freeze(Object.keys(graph.config.sourceSha256),context),graph.config.sourceSha256);
  const checked=await io.execute(graph.config.pythonExecutable,['-B',join(here,'keychain-fault-archive.py'),'normal',context.platformKey],{timeout:20000,max:65536,env:safeEnvironment()});
  assert.equal(checked.code,0,'NORMAL_K2A_PLIST_OR_MARKER_CHANGED');assert.deepEqual(JSON.parse(checked.stdout),Object.fromEntries(PROOF_FILES.map(name=>[name,digest(raw[name])])));
  const proof={schemaVersion:1,kind:'M6_NORMAL_K2A_ORIGINALS',status:'PASS_EXPORTED_NORMAL_K2A',repository:REPOSITORY,...context,
    originals:Object.fromEntries(PROOF_FILES.map(name=>[name,digest(raw[name])]))};
  raw['proof.json']=Buffer.from(JSON.stringify(proof,null,2)+'\n');validateExport(raw,context);
  const output=join(layout.outputDir,'k2a-proof');await io.mkdir(output,{mode:0o700});
  for(const [name,bytes]of Object.entries(raw))await io.writeFile(join(output,name),bytes,{flag:'wx',mode:0o600});return proof;
}
async function responseBytes(response,max){
  assert.ok(response.body);const rows=[];let size=0;for await(const row of response.body){size+=row.length;assert.ok(size<=max,'GITHUB_RESPONSE_LIMIT');rows.push(row);}return Buffer.concat(rows);
}
export function githubTransport(token,fetcher=fetch){
  assert.equal(typeof token,'string');assert.ok(token.length>0&&!/[\r\n]/.test(token));
  const api=async path=>{assert.ok(/^\/repos\/ice-juice\/MultiZen_i18n\/actions\//.test(path));
    const response=await fetcher('https://api.github.com'+path,{method:'GET',redirect:'error',signal:AbortSignal.timeout(30000),
      headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'X-GitHub-Api-Version':'2022-11-28'}});
    assert.equal(response.status,200,'GITHUB_GET_FAILED');return JSON.parse(await responseBytes(response,4*1024*1024));};
  const archive=async id=>{
    assert.ok(Number.isSafeInteger(id)&&id>0);const response=await fetcher('https://api.github.com/repos/'+REPOSITORY+'/actions/artifacts/'+id+'/zip',
      {method:'GET',redirect:'manual',signal:AbortSignal.timeout(30000),headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+token}});
    assert.equal(response.status,302,'GITHUB_ARCHIVE_REDIRECT_REQUIRED');const location=new URL(response.headers.get('location'));
    assert.equal(location.protocol,'https:');assert.equal(location.username,'');assert.equal(location.password,'');
    assert.ok(location.hostname.endsWith('.blob.core.windows.net')||location.hostname.endsWith('.actions.githubusercontent.com'),'GITHUB_ARCHIVE_HOST_REFUSED');
    const download=await fetcher(location.href,{method:'GET',redirect:'error',signal:AbortSignal.timeout(60000),headers:{Accept:'application/zip'}});
    assert.equal(download.status,200,'GITHUB_ARCHIVE_GET_FAILED');return responseBytes(download,24*1024*1024);
  };return {api,archive};
}
export async function intakeK2a(context,runId,io){
  validateFaultContext(context);assert.match(runId,/^[1-9][0-9]*$/);assert.notEqual(runId,context.runId,'K2A_PREREQUISITE_MUST_BE_COMPLETED_PRIOR_RUN');
  const run=await io.api('/repos/'+REPOSITORY+'/actions/runs/'+runId),attempt=validateRun(run,context.sourceCommit,runId);
  const exact=await io.api('/repos/'+REPOSITORY+'/actions/runs/'+runId+'/attempts/'+attempt);assert.equal(validateRun(exact,context.sourceCommit,runId),attempt);
  const rows=[];for(let page=1;page<=5;page++){const result=await io.api('/repos/'+REPOSITORY+'/actions/runs/'+runId+'/artifacts?per_page=100&page='+page);
    assert.ok(Array.isArray(result.artifacts)&&result.total_count<=500);rows.push(...result.artifacts);if(rows.length>=result.total_count)break;assert.ok(page<5);}
  const selected=selectArtifacts(rows,runId,attempt,context.sourceCommit),pair={schemaVersion:1,kind:'M6_TWO_ARCHITECTURE_K2A_ADMISSION',sourceCommit:context.sourceCommit,targets:{}},originals={},artifacts={},archives={};
  for(const [target,artifact]of Object.entries(selected)){
    const bytes=await io.archive(artifact.id);assert.equal(digest(bytes),artifact.digest.slice(7),'GITHUB_ARTIFACT_DIGEST_CHANGED');
    const raw=await io.unpack(runId,attempt,target,bytes),expected={sourceCommit:context.sourceCommit,platformKey:target,arch:target.slice(7),runId,runAttempt:attempt};
    pair.targets[target]=validateExport(raw,expected);originals[target]=raw;
    archives[target]=bytes;
    artifacts[target]={id:artifact.id,name:artifact.name,sha256:digest(bytes),proofSha256:digest(raw['proof.json'])};
  }
  const names=FIXTURE_SOURCE_FILES.map(name=>relative(root,join(here,name)).split('\\').join('/'));validateK2aPair(pair,context.sourceCommit,names);
  const current=await io.freeze(names,context);for(const name of names)assert.equal(current[name],pair.targets['darwin-x64'].fixture.sourceSha256[name],'K2A_CONTRACT_SOURCE_CHANGED');
  // Rerunning the prerequisite while downloading must not silently select another attempt.
  assert.equal(validateRun(await io.api('/repos/'+REPOSITORY+'/actions/runs/'+runId),context.sourceCommit,runId),attempt);
  const manifest={schemaVersion:1,kind:'M6_TWO_ARCHITECTURE_K2A_ORIGINALS',status:'PASS_AUTHENTICATED_K2A_INTAKE',repository:REPOSITORY,
    sourceCommit:context.sourceCommit,prerequisiteRunId:runId,prerequisiteRunAttempt:attempt,artifacts,apiRun:exact,apiArtifacts:rows,runApiSha256:digest(JSON.stringify(exact)),
    targets:Object.fromEntries(Object.entries(originals).map(([target,raw])=>[target,Object.fromEntries(PROOF_FILES.map(name=>[name,digest(raw[name])]))]))};
  await io.persist(manifest,originals,archives);return manifest;
}
export async function main(argv){
  const context={...nativeContext(),arch:process.arch};
  if(argv.length===1&&argv[0]==='export')return exportK2a(context);
  assert.deepEqual(argv,['intake']);const runId=process.env.M6_KEYCHAIN_PREREQUISITE_RUN_ID;assert.match(runId??'',/^[1-9][0-9]*$/);
  const transport=githubTransport(process.env.GH_TOKEN??process.env.GITHUB_TOKEN);
  const io={...transport,freeze:bindSources,
    unpack:async(id,attempt,target,bytes)=>{const parent=join(here,'.runtime/keychain-fault-download',id,attempt);await mkdir(parent,{recursive:true,mode:0o700});
      assert.equal(await realpath(parent),parent);await writeFile(join(parent,target+'.zip'),bytes,{flag:'wx',mode:0o600});
      const result=await bounded(process.env.PRODUCT_PYTHON??'python3',['-B',join(here,'keychain-fault-archive.py'),id,attempt,target],{env:safeEnvironment(),timeout:30000,max:4096});
      assert.equal(result.code,0,'K2A_ARCHIVE_REJECTED');const raw={};for(const name of [...PROOF_FILES,'proof.json'])raw[name]=await privateBytes(join(parent,target,name));return raw;},
    persist:async(manifest,originals,archives)=>{const output=join(here,'.runtime/keychain-fault-admission',context.sourceCommit);await mkdir(dirname(output),{recursive:true,mode:0o700});await mkdir(output,{mode:0o700});
      assert.equal(await realpath(output),output);for(const [target,raw]of Object.entries(originals)){await mkdir(join(output,target),{mode:0o700});for(const name of PROOF_FILES)await writeFile(join(output,target,name),raw[name],{flag:'wx',mode:0o600});}
      for(const target of ['darwin-x64','darwin-arm64'])await writeFile(join(output,target+'.zip'),archives[target],{flag:'wx',mode:0o600});
      await writeFile(join(output,'admission.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o600});}};
  return intakeK2a(context,runId,io);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))try{const result=await main(process.argv.slice(2));console.log(JSON.stringify({status:result.status}));}
catch{console.error(JSON.stringify({status:'FAIL_K2A_INTAKE',credentialsOrRawResponseReported:false}));process.exitCode=1;}
