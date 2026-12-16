/** Fixed K3 prerequisite selection and authenticated Actions metadata contracts. Pure validation. */
import assert from 'node:assert/strict';
import {CASES,validateFaultContext} from './keychain-fault-contract.mjs';
import {REPOSITORY,WORKFLOW} from './keychain-fault-intake.mjs';
export const BUSINESS_CASES=Object.freeze(Object.keys(CASES));
export const BUSINESS_TARGETS=Object.freeze(['darwin-x64','darwin-arm64']);
export const FAULT_WORKFLOW='.github/workflows/xray-keychain-fault.yml';
export const FROZEN_WORKFLOW='.github/workflows/release-fault.yml';
export const FAULT_STEPS=Object.freeze(['Execute the selected fixed fault with fresh owned resources',
  'Independently confirm or recover only the selected fault lease','Independently reduce the original selected fault evidence',
  'Require selected fault injection and independent restoration']);
export const BUSINESS_LIMITS=Object.freeze({json:2*1024*1024,api:4*1024*1024,k2aZip:24*1024*1024,faultZip:96*1024*1024,faultExpanded:88*1024*1024,totalDownload:512*1024*1024});
export function businessSelection(context,k2aRunId,faultRunIds,shared=false,baseline='',producerAttempt=context.runAttempt){
  validateFaultContext(context);
  assert.match(k2aRunId??'',/^[1-9][0-9]*$/);
  if (shared) {
    assert.equal(k2aRunId, context.runId, 'FROZEN_PRODUCER_RUN_CHANGED');
    assert.match(producerAttempt,/^[1-9][0-9]*$/);
    assert.ok(Number(producerAttempt) <= Number(context.runAttempt));
  }
  if (baseline) {
    assert.equal(shared,true);
    assert.match(baseline,/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/);
    assert.equal(faultRunIds??'','');
    return {k2aRunId,producerAttempt,baseline,faults:{}};
  }
  assert.match(faultRunIds??'',/^[1-9][0-9]*(,[1-9][0-9]*){3}$/);
  const ids=faultRunIds.split(',');
  assert.equal(new Set([k2aRunId,...ids,context.runId]).size,shared ? 5 : 6,'K3_DISTINCT_PRIOR_RUNS_REQUIRED');
  return {k2aRunId,faults:Object.fromEntries(BUSINESS_CASES.map((caseId,index)=>[caseId,ids[index]])),
    ...(shared ? {producerAttempt} : {})};
}
export const businessArtifactName=(target,caseId,attempt)=>'xray-m6-keychain-fault-'+target+'-'+caseId+'-'+attempt;
export function validateFaultRun(run,context,selection,caseId){
  assert.ok(BUSINESS_CASES.includes(caseId));assert.equal(String(run.id),selection.faults[caseId]);assert.equal(run.repository?.full_name,REPOSITORY);
  assert.ok(Number.isSafeInteger(run.repository.id)&&run.repository.id>0,'K3_REPOSITORY_ID_REQUIRED');
  assert.equal(run.repository?.id,run.head_repository?.id);assert.equal(run.head_sha,context.sourceCommit);assert.equal(run.status,'completed');assert.equal(run.conclusion,'success','K3_ORIGINAL_FAULT_RUN_NOT_SUCCESS');
  assert.ok(Number.isSafeInteger(run.run_attempt)&&run.run_attempt>0);
  if(selection.producerAttempt){
    assert.equal(run.path,FROZEN_WORKFLOW);assert.equal(run.event,'workflow_dispatch');
    assert.equal(run.display_title,`release-${context.runId}-${selection.producerAttempt}-${caseId}`);
    assert.match(run.head_branch,/^v\d+\.\d+\.\d+$/);
  }
  else if(run.path===FAULT_WORKFLOW){assert.equal(run.event,'push');assert.equal(run.head_branch,'ci/xray-keychain-fault/'+selection.k2aRunId+'/'+caseId);}
  else{assert.equal(run.path,WORKFLOW);assert.equal(run.event,'workflow_dispatch');}
  return String(run.run_attempt);
}
export function validateFaultJobs(jobs,context,run,caseId){
  assert.ok(BUSINESS_CASES.includes(caseId));assert.ok(Array.isArray(jobs)&&jobs.length<=100);
  const output={};for(const target of BUSINESS_TARGETS){
    const expected=(run.path===FAULT_WORKFLOW?'KEYCHAIN FAULT / ':'')+'PRODUCT '+target,rows=jobs.filter(job=>job.name===expected);
    assert.equal(rows.length,1,'K3_EXACT_FAULT_JOB_REQUIRED:'+target);const job=rows[0];assert.equal(String(job.run_id),String(run.id));assert.equal(job.run_attempt,run.run_attempt);
    assert.ok(Number.isSafeInteger(job.id)&&job.id>0);
    assert.equal(job.head_sha,context.sourceCommit);assert.equal(job.status,'completed');assert.equal(job.conclusion,'success','K3_FAULT_JOB_NOT_SUCCESS');
    const steps={};for(const name of FAULT_STEPS){const selected=job.steps.filter(step=>step.name===name);assert.equal(selected.length,1,'K3_EXACT_FAULT_STEP_REQUIRED');
      assert.equal(selected[0].status,'completed');assert.equal(selected[0].conclusion,'success','K3_ORIGINAL_FAULT_STEP_NOT_SUCCESS:'+name);steps[name]=selected[0].number;
      assert.ok(Number.isSafeInteger(steps[name])&&steps[name]>0);}
    const ordered=Object.values(steps);assert.ok(ordered.every((number,index)=>index===0||number>ordered[index-1]),'K3_FAULT_STEP_ORDER_CHANGED');
    output[target]={jobId:job.id,name:job.name,steps};
  }return output;
}
export function selectFaultArtifacts(rows,context,run,caseId){
  assert.ok(Array.isArray(rows)&&rows.length<=500);return Object.fromEntries(BUSINESS_TARGETS.map(target=>{
    const matches=rows.filter(row=>row.name===businessArtifactName(target,caseId,run.run_attempt));assert.equal(matches.length,1,'K3_EXACT_FAULT_ARTIFACT_REQUIRED');const artifact=matches[0];
    assert.ok(Number.isSafeInteger(artifact.id)&&artifact.id>0);assert.equal(artifact.expired,false);assert.ok(Number.isSafeInteger(artifact.size_in_bytes)&&artifact.size_in_bytes>0&&artifact.size_in_bytes<=BUSINESS_LIMITS.faultZip);
    assert.equal(String(artifact.workflow_run?.id),String(run.id));assert.equal(artifact.workflow_run?.head_sha,context.sourceCommit);assert.match(artifact.digest,/^sha256:[a-f0-9]{64}$/);return [target,artifact];}));
}
export function noBusinessToken(env=process.env){for(const name of ['GH_TOKEN','GITHUB_TOKEN','XRAY_ENGINE_GITHUB_TOKEN'])assert.ok(!env[name],'K3_EXECUTION_CREDENTIAL_PRESENT');}
