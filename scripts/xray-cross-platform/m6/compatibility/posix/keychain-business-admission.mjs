/** K3 admission and closure. GET-only intake; subsequent commands only verify retained metadata and source bytes. */
import assert from 'node:assert/strict';
import {join,dirname,resolve,relative,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {BUSINESS_CASES,BUSINESS_TARGETS,BUSINESS_LIMITS,businessSelection,validateFaultRun,validateFaultJobs,selectFaultArtifacts,noBusinessToken} from './keychain-business-prerequisites.mjs';
import {decodeBusinessFaultArtifact} from './keychain-business-artifact.mjs';
import {REPOSITORY,intakeK2a,githubTransport} from './keychain-fault-intake.mjs';
import {decodeK2aArchive,validateMetadataPlists} from './keychain-fault-archive.mjs';
import {PROOF_FILES,privateBytes,proofGraph} from './keychain-fault-admission.mjs';
import {validateFaultContext,sameContext,UUID} from './keychain-fault-contract.mjs';
import {FIXTURE_SOURCE_FILES} from './keychain-fixture-hooks.mjs';
import {readProofBundle,inputHashes,validateBusinessEvidence} from './keychain-business-gate.mjs';
import {deadlineBudget,ownedDirectory,writeOwnedFile} from './keychain-fault-io.mjs';
import {nativeContext,bindSources,bounded,digest} from './mac-keychain-compile.mjs';
const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../../..');
export const ADMISSION_STATUS='PASS_AUTHENTICATED_K3_PREREQUISITES';
export const CLOSURE_STATUS='PASS_K3_PREREQUISITE_AND_BUSINESS_CLOSURE';
const jsonBytes=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
const fixedNames=()=>FIXTURE_SOURCE_FILES.map(name=>relative(root,join(here,name)).split('\\').join('/'));
export const businessAdmissionDirectory=context=>join(here,'evidence/keychain-business-admission',context.platformKey);
const fixtureDirectory=context=>join(here,'evidence/keychain-fixture',context.platformKey);
export const businessArchiveName=(target,caseId)=>'archives/'+(caseId??'K2a')+'-'+target+'.zip';
const contextFor=(context,target,run)=>({sourceCommit:context.sourceCommit,platformKey:target,arch:target.slice(7),runId:String(run.id),runAttempt:String(run.run_attempt)});
function selectionFromEnvironment(context,env){
  const baseline = env.RELEASE_SUITE === 'standard' ? env.VERIFIED_BASELINE : '';
  if (env.RELEASE_SUITE === 'standard') assert.ok(baseline, 'VERIFIED_BASELINE_REQUIRED');
  return businessSelection(context,env.M6_KEYCHAIN_PREREQUISITE_RUN_ID,env.M6_KEYCHAIN_FAULT_RUN_IDS,
    env.M6_SINGLE_BUILD==='true',baseline,env.M6_NORMAL_ATTEMPT);
}
function validateSelection(context,selection){
  const ids=selection.baseline ? '' : BUSINESS_CASES.map(id=>selection.faults[id]).join(',');
  assert.deepEqual(selection,businessSelection(context,selection.k2aRunId,ids,Boolean(selection.producerAttempt),
    selection.baseline,selection.producerAttempt));
}
async function list(api,path,field,max){
  const rows=[];for(let page=1;page<=Math.ceil(max/100);page++){
    const response=await api(path+'?per_page=100&page='+page);assert.ok(Number.isSafeInteger(response.total_count)&&response.total_count>=0&&response.total_count<=max);
    assert.ok(Array.isArray(response[field])&&response[field].length<=100);rows.push(...response[field]);assert.ok(rows.length<=response.total_count);
    if(rows.length===response.total_count)return rows;
  }throw Error('K3_API_PAGINATION_INCOMPLETE');
}
/** Dependency-injected transport enables complete offline replay without accepting saved PASS flags. */
export async function collectBusinessPrerequisites(context,selection,io){
  validateFaultContext(context);validateSelection(context,selection);const checkpoint=io.checkpoint??(()=>{}),ledger={},archives={},faults={};let downloaded=0;
  const api=async path=>{checkpoint();let value=await io.api(path);assert.ok(jsonBytes(value).length<=BUSINESS_LIMITS.api);
    if (selection.producerAttempt && value.id === Number(context.runId) && value.path === '.github/workflows/release.yml') {
      // The live parent continues uploading unrelated artifacts. Only its
      // immutable provenance and running state participate in this ledger.
      value=Object.fromEntries(['id','head_sha','head_branch','run_attempt','event','path','repository','head_repository','status','referenced_workflows'].filter(key=>Object.hasOwn(value,key))
        .map(key=>[key,value[key]]));
    }
    if(Object.hasOwn(ledger,path))assert.deepEqual(value,ledger[path],'K3_API_STATE_CHANGED_DURING_INTAKE');else ledger[path]=structuredClone(value);
    assert.ok(jsonBytes(ledger).length<=BUSINESS_LIMITS.api);return value;};
  const archive=async(id,max)=>{checkpoint();const bytes=await io.archive(id,max);assert.ok(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=max);
    downloaded+=bytes.length;assert.ok(downloaded<=BUSINESS_LIMITS.totalDownload,'K3_TOTAL_ARCHIVE_LIMIT');return bytes;};
  const k2a=await intakeK2a(context,selection.k2aRunId,{api,frozenAttempt:selection.producerAttempt,archive:id=>archive(id,BUSINESS_LIMITS.k2aZip),
    unpack:(_run,_attempt,_target,bytes)=>decodeK2aArchive(bytes,{checkpoint}),freeze:io.freeze,
    persist:async(_manifest,_originals,values)=>{for(const target of BUSINESS_TARGETS)archives[businessArchiveName(target)]=values[target];}});
  const sources=await io.freeze(fixedNames(),context);
  for(const caseId of Object.keys(selection.faults)){
    const runPath='/repos/'+REPOSITORY+'/actions/runs/'+selection.faults[caseId],run=await api(runPath),attempt=validateFaultRun(run,context,selection,caseId);
    if (selection.producerAttempt) assert.equal(run.head_branch,k2a.apiRun.head_branch,'FROZEN_FAULT_TAG_CHANGED');
    const exact=await api(runPath+'/attempts/'+attempt);assert.equal(validateFaultRun(exact,context,selection,caseId),attempt);
    const jobs=validateFaultJobs(await list(api,runPath+'/attempts/'+attempt+'/jobs','jobs',100),context,exact,caseId);
    const selected=selectFaultArtifacts(await list(api,runPath+'/artifacts','artifacts',500),context,exact,caseId),artifacts={};
    for(const target of BUSINESS_TARGETS){
      const artifact=selected[target],bytes=await archive(artifact.id,BUSINESS_LIMITS.faultZip);assert.equal(digest(bytes),artifact.digest.slice(7),'K3_FAULT_ARCHIVE_DIGEST_CHANGED');
      const summary=await decodeBusinessFaultArtifact(bytes,{context:contextFor(context,target,exact),caseId,k2aRunId:selection.k2aRunId,checkpoint,
        frozen: Boolean(selection.producerAttempt)});
      assert.equal(summary.k2aRunAttempt,k2a.prerequisiteRunAttempt,'K3_FAULT_USED_DIFFERENT_K2A_ATTEMPT');assert.deepEqual(summary.k2aArtifacts,k2a.artifacts,'K3_FAULT_USED_DIFFERENT_K2A_ORIGINALS');
      for(const name of fixedNames())assert.equal(summary.sourceSha256[name],sources[name],'K3_FAULT_SOURCE_CHANGED:'+name);
      // Any additional source asserted by fault evidence must also match this checkout.
      assert.deepEqual(await io.freeze(Object.keys(summary.sourceSha256),context),summary.sourceSha256,'K3_FAULT_SOURCE_CLOSURE_CHANGED');
      archives[businessArchiveName(target,caseId)]=bytes;artifacts[target]={id:artifact.id,name:artifact.name,sha256:digest(bytes),summary};
    }
    assert.equal(validateFaultRun(await api(runPath),context,selection,caseId),attempt);faults[caseId]={runId:String(run.id),runAttempt:attempt,jobs,artifacts};
  }
  // Recheck every selected run after the final download, not merely after its own pair.
  for(const path of Object.keys(ledger).filter(path=>/\/runs\/[1-9][0-9]*$/.test(path)))await api(path);
  assert.deepEqual(await io.freeze(fixedNames(),context),sources,'K3_SOURCE_CHANGED_DURING_INTAKE');
  const admission={schemaVersion:1,kind:'M6_MAC_BUSINESS_PREREQUISITE_ADMISSION',status:ADMISSION_STATUS,repository:REPOSITORY,...context,
    selection,sourceSha256:sources,k2a,faults,archives:Object.fromEntries(Object.entries(archives).map(([name,bytes])=>[name,digest(bytes)])),apiLedger:ledger,
    businessAcceptanceGranted:false,publicationAuthorized:false};
  assert.ok(jsonBytes(admission).length<=BUSINESS_LIMITS.api,'K3_ADMISSION_LEDGER_LIMIT');return {admission,archives};
}
export async function intakeBusinessPrerequisites(context,selection,io){
  const result=await collectBusinessPrerequisites(context,selection,io),directory=businessAdmissionDirectory(context);
  await io.mkdir(directory,{recursive:true});await io.mkdir(join(directory,'archives'));
  for(const [name,bytes]of Object.entries(result.archives))await io.write(join(directory,name),bytes);
  // The admission is the final durable marker. A partial intake cannot authorize fixture creation.
  await io.write(join(directory,'admission.json'),jsonBytes(result.admission));return result.admission;
}
export async function verifyBusinessAdmission(context,{read=privateBytes,freeze=bindSources,env=process.env,selection,checkpoint=()=>{},directory=businessAdmissionDirectory(context)}={}){
  noBusinessToken(env);validateFaultContext(context);const expected=selection??selectionFromEnvironment(context,env);validateSelection(context,expected);
  const bytes=await read(join(directory,'admission.json'),BUSINESS_LIMITS.api),saved=JSON.parse(bytes);
  sameContext(saved,context);assert.deepEqual(saved.selection,expected,'K3_PREREQUISITE_SELECTION_CHANGED');
  const cases=Object.keys(expected.faults);
  const paths=BUSINESS_TARGETS.flatMap(target=>[businessArchiveName(target),...cases.map(id=>businessArchiveName(target,id))]);
  assert.deepEqual(Object.keys(saved.archives).sort(),paths.sort(),'K3_EXACT_ARCHIVES_REQUIRED');
  const byId=new Map();for(const target of BUSINESS_TARGETS){byId.set(saved.k2a.artifacts[target].id,businessArchiveName(target));
    for(const id of cases)byId.set(saved.faults[id].artifacts[target].id,businessArchiveName(target,id));}
  assert.equal(byId.size,paths.length,'K3_DISTINCT_ARTIFACT_IDS_REQUIRED');
  const verified=await collectBusinessPrerequisites(context,expected,{checkpoint,freeze,
    api:async path=>{assert.ok(Object.hasOwn(saved.apiLedger,path),'K3_MISSING_API_ORIGINAL');return structuredClone(saved.apiLedger[path]);},
    archive:async(id,max)=>{assert.ok(byId.has(id));const name=byId.get(id),raw=await read(join(directory,name),max);assert.equal(digest(raw),saved.archives[name],'K3_RETAINED_ARCHIVE_CHANGED');return raw;}});
  assert.deepEqual(saved,verified.admission,'K3_ADMISSION_RECOMPUTATION_CHANGED');return {admission:saved,admissionSha256:digest(bytes),directory};
}
export function admissionBinding(verified){return {schemaVersion:1,kind:'M6_K3_PREREQUISITE_BINDING',admissionSha256:verified.admissionSha256,
  selection:verified.admission.selection,sourceCommit:verified.admission.sourceCommit,runId:verified.admission.runId,runAttempt:verified.admission.runAttempt,platformKey:verified.admission.platformKey};}
function validateBusinessIdentity(raw,context,businessRaw){
  assert.deepEqual(Object.keys(raw).sort(),[...PROOF_FILES].sort());validateMetadataPlists(raw);const graph=proofGraph(raw);
  sameContext(graph.config.context,context);assert.equal(graph.config.fault,undefined);assert.equal(graph.fixture.mode,'business');
  for(const [name,field]of Object.entries({'config.json':'configFile','environment.json':'environmentReport','fixture.json':'fixtureReport','recovery.json':'recoveryReport',
    'sealed-ready.json':'sealedReadyReport','sealed.json':'sealedPolicyReport','original.json':'originalConfigurationReport'}))assert.deepEqual(JSON.parse(raw[name]),businessRaw[field],'K3_CURRENT_IDENTITY_ORIGINAL_MISMATCH:'+name);
  assert.deepEqual(graph.fixture.guardianEvidence,graph.guardian);assert.equal(graph.guardian.status,'PASS_INDEPENDENT_RESTORE_OBSERVATION');
  for(const cleanup of [graph.cleanup,graph.guardian.cleanup,graph.recovery.cleanup]){
    for(const key of ['restoreVerified','privateKeychainDeletionVerified','allOwnedActorsStopped'])assert.equal(cleanup[key],true);
    assert.ok(!cleanup.error);assert.deepEqual(cleanup.restoredConfiguration,graph.original);
  }
  return graph;
}
async function computeClosure(context,options,{retained}){
  const read=options.read??privateBytes,freeze=options.freeze??bindSources,admitted=await verifyBusinessAdmission(context,options),directory=admitted.directory;
  const proofDirectory=options.businessDirectory??join(fixtureDirectory(context),'business-proof'),proofBytes=await read(join(proofDirectory,'proof.json'),BUSINESS_LIMITS.json),proof=JSON.parse(proofBytes);
  const raw=await (options.readProof??readProofBundle)(proofDirectory,proof);sameContext(raw.configFile.context,context);
  if (admitted.admission.selection.producerAttempt) {
    assert.deepEqual(raw.configFile.bundles.map(row=>[row.role,row.inventorySha256]),
      admitted.admission.k2a.inventories[context.platformKey],'QUALIFIED_PACKAGE_INVENTORY_CHANGED');
  }
  assert.deepEqual(raw.configFile.businessPrerequisites,admissionBinding(admitted),'K3_CONFIG_ADMISSION_BINDING_CHANGED');
  const sourceNames=new Set([...fixedNames(),...Object.keys(raw.configFile.sourceSha256),...Object.keys(raw.business.roundtrip.rawReport.sourceSha256),...Object.keys(raw.business.disabled.rawReport.sourceSha256)]);
  const sources=await freeze([...sourceNames],context),computed=validateBusinessEvidence(proof,raw,inputHashes(proof),sources);
  assert.ok(proof.gateReport);assert.equal(proof.gateReport.path,'raw/business-gate.json');
  const gateBytes=await read(join(proofDirectory,proof.gateReport.path),BUSINESS_LIMITS.json);assert.equal(digest(gateBytes),proof.gateReport.sha256);
  assert.deepEqual(JSON.parse(gateBytes),computed,'K3_BUSINESS_GATE_RECOMPUTATION_CHANGED');
  const run=raw.configFile.runDirectory;assert.match(basename(run),UUID);
  const portable=value=>value.replaceAll('\\','/');
  assert.equal(portable(dirname(run)),portable(raw.configFile.projectRoot)+'/scripts/xray-cross-platform/m6/compatibility/posix/.runtime/keychain-fixture');
  if(!retained)assert.equal(dirname(run),join(here,'.runtime/keychain-fixture'));
  const identity={};for(const name of PROOF_FILES){const source=retained?join(directory,'identity',name):join(['fixture.json','environment.json','recovery.json'].includes(name)?fixtureDirectory(context):run,name);
    identity[name]=await read(source,BUSINESS_LIMITS.json);}
  validateBusinessIdentity(identity,context,raw);
  // Enforce byte equality as well as semantic equality against the retained business proof.
  for(const [name,field]of Object.entries({'config.json':'configFile','environment.json':'environmentReport','fixture.json':'fixtureReport','recovery.json':'recoveryReport',
    'sealed-ready.json':'sealedReadyReport','sealed.json':'sealedPolicyReport','original.json':'originalConfigurationReport'}))assert.equal(digest(identity[name]),proof[field].sha256);
  const closure={schemaVersion:1,kind:'M6_MAC_BUSINESS_PREREQUISITE_CLOSURE',status:CLOSURE_STATUS,...context,admissionSha256:admitted.admissionSha256,
    businessProofSha256:digest(proofBytes),businessGateSha256:digest(gateBytes),configSha256:raw.configFile.configSha256ForHooks,configFileSha256:digest(identity['config.json']),sourceSha256:sources,
    identityOriginals:Object.fromEntries(PROOF_FILES.map(name=>[name,digest(identity[name])])),publicationAuthorized:false};
  return {closure,identity,directory};
}
export async function createBusinessClosure(context,options={}){
  const result=await computeClosure(context,options,{retained:false}),mkdir=options.mkdir??ownedDirectory,
    write=options.write??((path,bytes)=>writeOwnedFile(path,bytes,{checkpoint:options.checkpoint}));
  options.checkpoint?.();
  await mkdir(join(result.directory,'identity'));for(const [name,bytes]of Object.entries(result.identity))await write(join(result.directory,'identity',name),bytes);
  await write(join(result.directory,'closure.json'),jsonBytes(result.closure));return result.closure;
}
export async function verifyBusinessClosure(context,options={}){
  const result=await computeClosure(context,options,{retained:true}),bytes=await (options.read??privateBytes)(join(result.directory,'closure.json'),BUSINESS_LIMITS.json);
  assert.deepEqual(JSON.parse(bytes),result.closure,'K3_CLOSURE_RECOMPUTATION_CHANGED');return {closure:result.closure,closureSha256:digest(bytes),directory:result.directory};
}
export async function recomputeBusinessClosure(context,options={}){return (await computeClosure(context,options,{retained:true})).closure;}
export async function main(argv){
  assert.equal(argv.length,1);const [mode]=argv;assert.ok(['intake','verify','closure','verify-closure'].includes(mode));
  if(mode!=='intake')noBusinessToken();const context={...nativeContext(),arch:process.arch},budget=deadlineBudget(mode==='intake'?600000:300000);
  const execute=(program,args,options={})=>budget.run(()=>bounded(program,args,{...options,timeout:budget.remaining(options.timeout??30000),signal:budget.signal}));
  const options={freeze:(names,ctx)=>bindSources(names,ctx,{execute}),checkpoint:()=>budget.remaining()};
  const result=await budget.run(async()=>{
    if(mode==='intake')return intakeBusinessPrerequisites(context,selectionFromEnvironment(context,process.env),{...githubTransport(process.env.GH_TOKEN),...options,
      mkdir:ownedDirectory,write:(path,bytes)=>writeOwnedFile(path,bytes,{checkpoint:options.checkpoint})});
    if(mode==='closure')return createBusinessClosure(context,options);
    if(mode==='verify-closure')return (await verifyBusinessClosure(context,options)).closure;
    return (await verifyBusinessAdmission(context,options)).admission;
  });console.log(JSON.stringify(mode==='intake'||mode==='verify'?{status:result.status,...context,selection:result.selection,artifactCount:Object.keys(result.archives).length,publicationAuthorized:false}:result));return result;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))try{await main(process.argv.slice(2));}
catch(error){console.error(JSON.stringify({status:'FAIL_K3_PREREQUISITE_OR_CLOSURE',error:String(error.message).slice(0,240),publicationAuthorized:false}));process.exitCode=1;}
