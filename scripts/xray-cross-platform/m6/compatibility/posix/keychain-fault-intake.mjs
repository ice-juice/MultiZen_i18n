/** GET-only GitHub K2a intake. Authentication never leaves this process or api.github.com. */
import assert from 'node:assert/strict';
import {join,dirname,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PROOF_FILES,privateBytes,proofGraph,validateProofGraph} from './keychain-fault-admission.mjs';
import {decodeK2aArchive,validateMetadataPlists} from './keychain-fault-archive.mjs';
import {deadlineBudget,ownedDirectory,writeOwnedFile} from './keychain-fault-io.mjs';
import {FIXTURE_SOURCE_FILES} from './keychain-fixture-hooks.mjs';
import {validateK2aPair,sameContext,validateFaultContext} from './keychain-fault-contract.mjs';
import {recoveryLayout,validateRecoveryBinding} from './keychain-fixture-ci.mjs';
import {nativeContext,bindSources,bounded,digest} from './mac-keychain-compile.mjs';
const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../../..');
export const REPOSITORY='ice-juice/MultiZen_i18n',WORKFLOW='.github/workflows/xray-product.yml';
export const RELEASE_WORKFLOW = '.github/workflows/release.yml';
export const artifactName=(target,attempt)=>'xray-m6-keychain-k2a-'+target+'-'+attempt;
export function validateRun(run,sourceCommit,runId){
  assert.equal(String(run.id),runId);assert.equal(run.repository?.full_name,REPOSITORY);assert.equal(run.head_repository?.id,run.repository.id);
  assert.equal(run.head_sha,sourceCommit);assert.ok(['push','workflow_dispatch'].includes(run.event));
  if (run.path === RELEASE_WORKFLOW) {
    // Both normal proofs are independently verified before the four child
    // workflows start. The producer remains alive for the actual upgrade test.
    assert.equal(run.head_repository.full_name, REPOSITORY);
    assert.ok(Number.isSafeInteger(run.repository.id) && run.repository.id > 0);
    assert.match(run.head_branch, /^v\d+\.\d+\.\d+$/);
    assert.ok(['in_progress','completed','queued'].includes(run.status));
    if (run.referenced_workflows?.length) {
      assert.ok(run.referenced_workflows.some(row => row.path.split('@')[0] === REPOSITORY + '/' + WORKFLOW && row.sha === sourceCommit),
        'NORMAL_PRODUCER_WORKFLOW_CHANGED');
    }
  } else {
    assert.equal(run.path,WORKFLOW);assert.equal(run.status,'completed');
  }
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
export async function exportK2a(context,io={read:privateBytes,mkdir:ownedDirectory,writeFile:(path,bytes)=>writeOwnedFile(path,bytes),freeze:bindSources}){
  validateFaultContext(context);const layout=recoveryLayout(context),environment=JSON.parse(await io.read(join(layout.outputDir,'environment.json')));
  sameContext(environment,context);assert.equal(dirname(environment.runDirectory),layout.runParent);const raw={};
  for(const name of PROOF_FILES)raw[name]=await io.read(join(['fixture.json','environment.json','recovery.json'].includes(name)?layout.outputDir:environment.runDirectory,name));
  const graph=validateProofGraph(proofGraph(raw),context.sourceCommit,context.platformKey);validateRecoveryBinding(context,environment,graph.config);
  assert.deepEqual(await io.freeze(Object.keys(graph.config.sourceSha256),context),graph.config.sourceSha256);
  validateMetadataPlists(raw);
  const proof={schemaVersion:1,kind:'M6_NORMAL_K2A_ORIGINALS',status:'PASS_EXPORTED_NORMAL_K2A',repository:REPOSITORY,...context,
    originals:Object.fromEntries(PROOF_FILES.map(name=>[name,digest(raw[name])]))};
  raw['proof.json']=Buffer.from(JSON.stringify(proof,null,2)+'\n');validateExport(raw,context);
  const output=join(layout.outputDir,'k2a-proof');await io.mkdir(output,{mode:0o700});
  for(const [name,bytes]of Object.entries(raw))await io.writeFile(join(output,name),bytes,{flag:'wx',mode:0o600});return proof;
}
async function responseBytes(response,max){
  assert.ok(response.body);const rows=[];let size=0;for await(const row of response.body){size+=row.length;assert.ok(size<=max,'GITHUB_RESPONSE_LIMIT');rows.push(row);}return Buffer.concat(rows);
}
async function readWithRetry(fetcher,url,options,timeout){
  for(let retry=0; ; retry++){
    try {
      const response=await fetcher(url,{...options,signal:AbortSignal.timeout(timeout)});
      if (retry===3 || ![500,502,503,504].includes(response.status)) return response;
      await response.body?.cancel();
    } catch(error) {
      if(retry===3 || !(error.name==='TimeoutError' || error instanceof TypeError)) throw error;
    }
    await new Promise(resolve=>setTimeout(resolve,1000*2**retry));
  }
}
export function githubTransport(token,fetcher=fetch){
  assert.equal(typeof token,'string');assert.ok(token.length>0&&!/[\r\n]/.test(token));
  const api=async path=>{assert.ok(/^\/repos\/ice-juice\/MultiZen_i18n\/actions\//.test(path));
    const response=await readWithRetry(fetcher,'https://api.github.com'+path,{method:'GET',redirect:'error',
      headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'X-GitHub-Api-Version':'2022-11-28'}},30000);
    assert.equal(response.status,200,'GITHUB_GET_FAILED');return JSON.parse(await responseBytes(response,4*1024*1024));};
  const archive=async (id,maxBytes=24*1024*1024)=>{
    assert.ok(Number.isSafeInteger(maxBytes)&&maxBytes>0&&maxBytes<=96*1024*1024,'GITHUB_ARCHIVE_BOUND');
    assert.ok(Number.isSafeInteger(id)&&id>0);const response=await readWithRetry(fetcher,'https://api.github.com/repos/'+REPOSITORY+'/actions/artifacts/'+id+'/zip',
      {method:'GET',redirect:'manual',headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+token}},30000);
    assert.equal(response.status,302,'GITHUB_ARCHIVE_REDIRECT_REQUIRED');const location=new URL(response.headers.get('location'));
    assert.equal(location.protocol,'https:');assert.equal(location.username,'');assert.equal(location.password,'');
    assert.ok(location.hostname.endsWith('.blob.core.windows.net')||location.hostname.endsWith('.actions.githubusercontent.com'),'GITHUB_ARCHIVE_HOST_REFUSED');
    const download=await readWithRetry(fetcher,location.href,{method:'GET',redirect:'error',headers:{Accept:'application/zip'}},60000);
    assert.equal(download.status,200,'GITHUB_ARCHIVE_GET_FAILED');return responseBytes(download,maxBytes);
  };return {api,archive};
}
export async function intakeK2a(context,runId,io){
  validateFaultContext(context);assert.match(runId,/^[1-9][0-9]*$/);
  const run=await io.api('/repos/'+REPOSITORY+'/actions/runs/'+runId),latest=validateRun(run,context.sourceCommit,runId);
  const attempt=io.frozenAttempt || latest;
  if (io.frozenAttempt) {
    assert.match(attempt,/^[1-9][0-9]*$/);
    assert.equal(run.path, RELEASE_WORKFLOW, 'K2A_PREREQUISITE_MUST_BE_COMPLETED_PRIOR_RUN');
    if (runId === context.runId) {
      assert.equal(latest,context.runAttempt);
      assert.ok(Number(attempt)<=Number(latest));
    } else assert.equal(attempt,latest,'FROZEN_PRODUCER_ATTEMPT_CHANGED');
  } else {
    assert.notEqual(runId,context.runId);
    assert.equal(run.path,WORKFLOW);
  }
  const exact=await io.api('/repos/'+REPOSITORY+'/actions/runs/'+runId+'/attempts/'+attempt);assert.equal(validateRun(exact,context.sourceCommit,runId),attempt);
  assert.equal(exact.path,run.path);
  assert.equal(exact.head_branch,run.head_branch);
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
  assert.equal(validateRun(await io.api('/repos/'+REPOSITORY+'/actions/runs/'+runId),context.sourceCommit,runId),latest);
  const manifest={schemaVersion:1,kind:'M6_TWO_ARCHITECTURE_K2A_ORIGINALS',status:'PASS_AUTHENTICATED_K2A_INTAKE',repository:REPOSITORY,
    sourceCommit:context.sourceCommit,prerequisiteRunId:runId,prerequisiteRunAttempt:attempt,artifacts,apiRun:exact,apiArtifacts:rows,runApiSha256:digest(JSON.stringify(exact)),
    targets:Object.fromEntries(Object.entries(originals).map(([target,raw])=>[target,Object.fromEntries(PROOF_FILES.map(name=>[name,digest(raw[name])]))]))};
  if(io.frozenAttempt){
    manifest.inventories=Object.fromEntries(Object.entries(pair.targets).map(([target,proof])=>
      [target,proof.config.bundles.map(row=>[row.role,row.inventorySha256])]));
  }
  await io.persist(manifest,originals,archives);return manifest;
}
export async function main(argv){
  const context={...nativeContext(),arch:process.arch},budget=deadlineBudget(argv[0]==='export'?110000:280000);
  const command=(executable,args,options={})=>budget.run(()=>bounded(executable,args,{...options,timeout:budget.remaining(options.timeout??30000),signal:budget.signal}));
  const freeze=(names,ctx)=>bindSources(names,ctx,{execute:command});
  if(argv.length===1&&argv[0]==='export')return budget.run(()=>exportK2a(context,{freeze,read:(...args)=>budget.run(()=>privateBytes(...args)),
    mkdir:path=>budget.run(()=>ownedDirectory(path)),writeFile:(path,bytes)=>writeOwnedFile(path,bytes,{checkpoint:budget.remaining})}));
  assert.deepEqual(argv,['intake']);const runId=process.env.M6_KEYCHAIN_PREREQUISITE_RUN_ID;assert.match(runId??'',/^[1-9][0-9]*$/);
  const transport=githubTransport(process.env.GH_TOKEN??process.env.GITHUB_TOKEN);
  const save=(path,bytes)=>writeOwnedFile(path,bytes,{checkpoint:budget.remaining});
  const io={api:path=>budget.run(()=>transport.api(path)),archive:id=>budget.run(()=>transport.archive(id)),freeze,
    frozenAttempt:process.env.FROZEN_ATTEMPT,
    unpack:(_id,_attempt,_target,bytes)=>budget.run(()=>decodeK2aArchive(bytes,{checkpoint:budget.remaining})),
    persist:async(manifest,originals,archives)=>{budget.remaining();const output=join(here,'.runtime/keychain-fault-admission',context.sourceCommit);
      await ownedDirectory(dirname(output),{recursive:true});await ownedDirectory(output);
      for(const [target,raw]of Object.entries(originals)){budget.remaining();await ownedDirectory(join(output,target));for(const name of PROOF_FILES)await save(join(output,target,name),raw[name]);}
      for(const target of ['darwin-x64','darwin-arm64'])await save(join(output,target+'.zip'),archives[target]);
      await save(join(output,'admission.json'),JSON.stringify(manifest,null,2)+'\n');}};
  return budget.run(()=>intakeK2a(context,runId,io));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))try{const result=await main(process.argv.slice(2));console.log(JSON.stringify({status:result.status}));}
catch{console.error(JSON.stringify({status:'FAIL_K2A_INTAKE',credentialsOrRawResponseReported:false}));process.exitCode=1;}
