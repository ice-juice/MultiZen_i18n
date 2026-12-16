/** Fixed K2b entry. Native execution requires authenticated two-target and this-job K2a originals. */
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {digest,nativeContext} from './mac-keychain-compile.mjs';
import {privateBytes} from './keychain-fault-admission.mjs';
import {stable} from './keychain-fixture-contract.mjs';
import {BUDGETS,FAULT_SCENARIO,caseSpec,faultLayout,validateFaultConfig,classifyFaultResult,sameContext} from './keychain-fault-contract.mjs';
import {controlCheckpoint} from './keychain-fault-controller.mjs';
import {collectFault} from './keychain-fault-collect.mjs';
import {deadlineBudget} from './keychain-fault-io.mjs';
const here=dirname(fileURLToPath(import.meta.url));
export function freshFaultConfig(admission,context,caseId,{executionId=randomUUID(),nonce=randomBytes(32).toString('hex')}={}){
  const spec=caseSpec(caseId),paths=faultLayout(here,context,caseId,executionId);
  sameContext(admission.current.fixture,context);assert.equal(admission.current.fixture.status,'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_GATE');
  assert.ok(admission.pair.targets['darwin-x64']&&admission.pair.targets['darwin-arm64']);
  assert.equal(admission.current.config.fault,undefined,'FRESH_CASE_REQUIRES_NORMAL_K2A');
  const {configSha256ForHooks:unused,...normal}=admission.current.config;
  const body={...structuredClone(normal),context,runDirectory:paths.run,keychainPath:join(paths.run,'private.keychain-db'),
    output:join(paths.outputDir,'fixture.json'),label:'m6-keychain-'+executionId,
    fault:{schemaVersion:1,scenario:FAULT_SCENARIO,caseId,executionId,nonce,checkpoint:spec.checkpoint,victims:[...spec.victims],
      expectedOutcome:'RESTORATION_VERIFIED',checkpointTimeoutMs:BUDGETS.checkpointMs,admissionSha256:admission.manifestSha256,
      nodeSha256:admission.nodeSha256,currentJobK2aVerified:true,twoArchitectureK2aVerified:true,businessAllowed:false}};
  const config={...body,configSha256ForHooks:digest(stable(body))};validateFaultConfig(config,here);return config;
}
export function parseFaultArguments(argv){
  assert.equal(argv.length,3,'FAULT_FIXED_ARGUMENTS_REQUIRED');assert.ok(['run','recover','collect'].includes(argv[0]));
  assert.equal(argv[1],'--case');caseSpec(argv[2]);return {mode:argv[0],caseId:argv[2]};
}
/** Production and simulated adapters share the same protocol and independent reduction step. */
export async function runFaultFramework(context,caseId,io){
  caseSpec(caseId);const caseDeadline=io.now()+BUDGETS.caseMs;
  // This must derive claims from raw originals and fresh package/source inspections.
  // An adapter that merely accepts the booleans in a supplied config is invalid.
  const admission=await io.admit(context);const config=freshFaultConfig(admission,context,caseId),{paths}=validateFaultConfig(config,here);
  const report={schemaVersion:1,kind:'M6_MAC_KEYCHAIN_FAULT_CASE',scenario:FAULT_SCENARIO,caseId,context,
    executionId:config.fault.executionId,expectedOutcome:'RESTORATION_VERIFIED',status:'NOT_EXECUTED',checkpointConfirmed:false,faultObserved:false,
    originalFixtureModified:false,restoreVerified:false,businessAcceptanceGranted:false,publicationAuthorized:false,
    writeIntentApiWindowsCovered:false,unregisteredActorSeen:false};
  let prepared=false,launched=false;
  try{
    await io.prepareFresh(config,admission);prepared=true;
    await io.verifySources(config);await io.verifyPackages(config,admission);await io.launchOwner(config);launched=true;
    Object.assign(report,await controlCheckpoint(config,here,io.controller(config,admission),caseDeadline));
  }catch(error){report.error=String(error.message).slice(0,200);report.status=report.faultObserved?'FAIL_RECOVERY_UNKNOWN':'FAIL_INJECTION_NOT_CONFIRMED';}
  finally{
    if(launched){
      try{
        // Never recover concurrently with either owner or guardian. One case deadline.
        await io.waitStopped(config,Math.min(BUDGETS.guardianMs,caseDeadline-io.now()),{checkpointConfirmed:report.checkpointConfirmed||report.faultObserved});
        const before=await io.readPrivate(config.output),original=JSON.parse(before);report.originalFixtureStatus=original.status;
        await io.writeExclusive(join(paths.run,'fixture-before-recovery.json'),before);report.originalFixtureSha256=digest(before);
        report.recovery=await io.recover(config,Math.min(BUDGETS.recoveryMs,caseDeadline-io.now()));
        report.originalFixtureModified=!Buffer.from(before).equals(await io.readPrivate(config.output));
        await io.verifySources(config);report.sourcesUnchanged=true;await io.verifyPackages(config,admission);report.packagesUnchanged=true;
        // This lease captured its own original after the normal probe was closed.
        const baseline=JSON.parse(await io.readPrivate(join(paths.run,'original.json')));
        report.originalConfigurationMatched=io.originalMatches(baseline,report.recovery.cleanup?.restoredConfiguration);
        report.guardianLossBeforeNextSideEffect=original.error==='GUARDIAN_LOST_BEFORE_SIDE_EFFECT'&&original.nativeGate?.probes?.length===0;
        Object.assign(report,classifyFaultResult(report));
      }catch(error){report.recoveryError=String(error.message).slice(0,200);report.status='FAIL_RECOVERY_UNKNOWN';}
      if(report.status==='FAIL_RECOVERY_UNKNOWN')await io.haltAccount(config);
    }
    if(prepared){
      try{const collection=await collectFault(config,here,io);Object.assign(report,collection);
        const independent=await io.reduce(config,report);report.status=independent.status;report.restoreVerified=independent.restoreVerified;report.independentReduction=independent;
      }catch(error){report.reductionError=String(error.message).slice(0,200);report.restoreVerified=false;
        report.status=report.faultObserved?'FAIL_RECOVERY_UNKNOWN':'FAIL_INJECTION_NOT_CONFIRMED';await io.haltAccount(config);}
      await io.writeExclusive(join(paths.outputDir,'case-report.json'),JSON.stringify(report,null,2)+'\n');}
  }
  return report;
}
/** A later collection owns a new wrapper; the run's FAIL/UNKNOWN report stays immutable. */
export async function collectFaultOriginals(context,config,io){
  const caseId=config.fault.caseId,report={schemaVersion:1,kind:'M6_MAC_KEYCHAIN_FAULT_CASE',context,caseId,
    executionId:config.fault.executionId,expectedOutcome:'RESTORATION_VERIFIED',...await collectFault(config,here,io)};
  const output=join(dirname(config.output),'collection.json');
  try{const result=await io.reduce(config,report);await io.writeCollection(output,JSON.stringify({...report,status:result.status,independentReduction:result},null,2)+'\n');return result;}
  catch(error){await io.writeCollection(output,JSON.stringify({...report,status:'FAIL_RECOVERY_UNKNOWN',restoreVerified:false,
    businessAcceptanceGranted:false,publicationAuthorized:false,error:String(error.message).slice(0,160)},null,2)+'\n');throw error;}
}
export async function main(argv){
  const {mode,caseId}=parseFaultArguments(argv),context={...nativeContext(),arch:process.arch};
  const budgetMs=mode==='recover'?BUDGETS.recoveryMs:mode==='collect'?160000:BUDGETS.caseMs,budget=deadlineBudget(budgetMs),remaining=()=>budget.remaining();
  if(mode==='collect'){const {collectMetadata}=await import('./keychain-fault-collection.mjs');return budget.run(()=>collectMetadata(context,caseId,{budget}));}
  const {nativeAdapter,loadActiveFault}=await import('./keychain-fault-native.mjs');const io=nativeAdapter(context,{existingCase:mode!=='run',budgetMs,budget});
  if(mode==='run')return budget.run(()=>runFaultFramework(context,caseId,io));
  const config=await loadActiveFault(context,caseId);await io.admit(context);await io.verifySources(config);
  if(mode==='recover'){
    if(await io.recoveryExists(config))return io.acceptRecordedRecovery(config);
    await io.waitStopped(config,Math.min(BUDGETS.guardianMs,remaining()));await io.preserveBeforeRecovery(config);
    const result=await io.recover(config,Math.min(BUDGETS.recoveryMs,remaining()));await io.verifySources(config);await io.verifyPackages(config);return result;
  }
  throw Error('FAULT_MODE_REFUSED');
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))try{const result=await main(process.argv.slice(2));
  console.log(JSON.stringify({status:result.status,businessAcceptanceGranted:false,publicationAuthorized:false}));assert.ok(['PASS_RECOVERY_VERIFIED','PASS_INDEPENDENT_KEYCHAIN_RECOVERY'].includes(result.status));}
catch(error){console.error(JSON.stringify({status:'FAIL_FAULT_ENTRY',error:String(error.message).slice(0,160),businessAcceptanceGranted:false,publicationAuthorized:false}));process.exitCode=1;}
