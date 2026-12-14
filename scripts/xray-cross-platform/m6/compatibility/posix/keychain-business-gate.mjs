/** Validate retained sealed metadata after independent recovery.
 * Only bounded evidence copies and read-only Git source checks; no Keychain,
 * helper, application or live actor observations run here.
 */
import assert from 'node:assert/strict';
import {readFile,lstat,realpath,mkdir,writeFile} from 'node:fs/promises';
import {join,resolve,dirname,basename,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {SCENARIO,stable,sha256,validateFinal,validateAudit,sealedPolicy} from './keychain-fixture-contract.mjs';
import {validateFixtureBinding} from './keychain-fixture-hooks.mjs';
import {assertFourStages} from './roundtrip-contract.mjs';
import {ROUNDTRIP,BASELINE} from './contract.mjs';
import {validateMacRuntimeReport} from '../disabled-macos/runtime-contract.mjs';
import {bindSources} from './mac-keychain-compile.mjs';

const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../../..');
export const BUSINESS_SCENARIO=SCENARIO;
export const BUSINESS_GATE_STATUS='PASS_PREPROVISIONED_MAC_BUSINESS_CLOSURE';
export const BUSINESS_STAGES=Object.freeze({roundtrip:ROUNDTRIP.map(x=>x.name),disabled:['B-create','D-disabled','B-restored']});
export const ADMISSION_NAMES=['a','aGate','b','d'];
export const PREPARE_COMMANDS=['yarn-version','locked-dependencies','private-electron-download','unchanged-unified-package-entry','packaged-electron-sqlite-abi'];
export const COMMAND_NAMES=['pure-tests','prepare-mac-disabled','run-mac-disabled'];
export const ROOT_REFS=['environmentReport','fixtureReport','recoveryReport','configFile','sealedReadyReport','sealedPolicyReport','sealedAuditReport','finalAuditReport','identityReport','originalConfigurationReport'];
export const auditNames=stages=>['before-business',...stages.flatMap(name=>['before:'+name,'after:'+name]),'after-business'];
const keys=(value,wanted,label)=>assert.deepEqual(Object.keys(value).sort(),[...wanted].sort(),label);
const identity=(value,expected)=>{for(const key of ['sourceCommit','platformKey','runId','runAttempt'])assert.equal(value[key],expected[key],'BUSINESS_CONTEXT_CHANGED:'+key);};
const hex=value=>assert.match(value,/^[a-f0-9]{64}$/);
export function inputHashes(value,depth=0) {
  if(Array.isArray(value))return value.map(x=>inputHashes(x,depth+1));
  if(value&&typeof value==='object') {
    if(Object.hasOwn(value,'path')&&Object.hasOwn(value,'sha256'))return value.sha256;
    return Object.fromEntries(Object.entries(value).filter(([key])=>depth!==0||key!=='gateReport').map(([key,entry])=>[key,inputHashes(entry,depth+1)]));
  }
  return value;
}
export function validateProofShape(proof) {
  keys(proof,['schemaVersion','kind','scenario',...ROOT_REFS,'admissionReports','auditReports','business',...(proof.gateReport?['gateReport']:[])],'EXACT_BUSINESS_PROOF_FIELDS');
  assert.equal(proof.schemaVersion,1);assert.equal(proof.kind,'M6_MAC_PREPROVISIONED_KEYCHAIN_PROOF');assert.equal(proof.scenario,SCENARIO);
  keys(proof.admissionReports,ADMISSION_NAMES);keys(proof.auditReports,['roundtrip','disabled']);keys(proof.business,['roundtrip','disabled']);
  for(const name of ['roundtrip','disabled']) {
    keys(proof.business[name],['rawReport','environmentReport','ciphertextReports',...(name==='disabled'?['gateReport','commandLedger','commandLogs']:[])]);
    keys(proof.business[name].ciphertextReports,BUSINESS_STAGES[name]);
    assert.equal(proof.auditReports[name].length,auditNames(BUSINESS_STAGES[name]).length);
  }
}
export function validateBusinessEvidence(proof,raw,hashes,sourceSha256) {
  validateProofShape(proof);
  const config=raw.configFile,environment=raw.environmentReport,fixture=raw.fixtureReport,recovery=raw.recoveryReport,
    ready=raw.sealedReadyReport,sealed=raw.sealedPolicyReport,original=raw.originalConfigurationReport,ids=raw.identityReport,context=config.context;
  assert.ok(['darwin-x64','darwin-arm64'].includes(context.platformKey));hex(context.sourceCommit);
  for(const name of ['runId','runAttempt'])assert.match(context[name],/^[1-9][0-9]*$/);
  validateFixtureBinding(context,config,environment,ready,raw.sealedPolicyBytes);
  for(const value of [fixture,recovery])identity(value,context);
  assert.equal(fixture.status,'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_BUSINESS','ORIGINAL_BUSINESS_FIXTURE_NOT_PASS');assert.equal(fixture.mode,'business');
  assert.equal(fixture.nativeFixtureExecuted,true);validateFinal(fixture);
  assert.deepEqual(fixture.identities,ids);assert.deepEqual(fixture.originalKeychainConfiguration,original);
  assert.deepEqual(fixture.sealedAudit,raw.sealedAuditReport,'ORIGINAL_SEALED_AUDIT_CHANGED');
  for(const audit of [raw.sealedAuditReport,raw.finalAuditReport]) {
    validateAudit(audit,ids,original,config.keychainPath,config.label);assert.deepEqual(sealedPolicy(audit),sealed,'FINAL_SEALED_POLICY_CHANGED');
  }
  assert.deepEqual(sealedPolicy(fixture.sealedAudit),sealed);assert.equal(fixture.sealedAudit.keychain.path,config.keychainPath);
  assert.equal(fixture.sealedAudit.label,config.label);
  assert.equal(recovery.kind,'M6_MAC_KEYCHAIN_INDEPENDENT_RECOVERY');assert.equal(recovery.status,'PASS_INDEPENDENT_KEYCHAIN_RECOVERY','INDEPENDENT_RECOVERY_REQUIRED');
  assert.equal(recovery.fixtureStatusModified,false);assert.equal(recovery.recoveryInvoked,true);assert.equal(recovery.command.exitCode,0);
  for(const name of ['originalConfigurationVerified','privateKeychainAbsenceVerified','ownedActorsStoppedVerified','guardianStoppedVerified'])assert.equal(recovery[name],true);
  for(const name of ['restoreVerified','privateKeychainDeletionVerified','allOwnedActorsStopped'])assert.equal(recovery.cleanup[name],true);
  assert.ok(!recovery.cleanup.error);assert.deepEqual(recovery.cleanup.restoredConfiguration,original);
  assert.equal(recovery.environmentSha256,hashes.environmentReport);assert.equal(recovery.configSha256,config.configSha256ForHooks);
  assert.equal(recovery.helperSha256,config.helperSha256);assert.equal(recovery.runDirectory,config.runDirectory);
  for(const [field,actor] of [['ownerObservation',ready.owner],['guardianObservation',ready.guardian],['guardianFinalObservation',ready.guardian]]) {
    const seen=recovery[field];assert.equal(seen.pid,actor.pid);assert.ok(seen.status==='absent'||seen.status==='running'&&seen.start!==actor.start,'RECOVERY_ACTOR_STILL_RUNNING');
  }
  assert.ok(Array.isArray(recovery.actorObservations));
  for(const actor of recovery.actorObservations)assert.ok(actor.observation.status==='absent'||actor.observation.status==='running'&&actor.observation.start!==actor.start,'RECOVERY_OWNED_ACTOR_STILL_RUNNING');
  keys(config.receiptSha256,ADMISSION_NAMES);
  for(const name of ADMISSION_NAMES)assert.equal(config.receiptSha256[name],hashes.admissionReports[name],'ADMITTED_RAW_RECEIPT_CHANGED:'+name);
  const admission=raw.admissionReports,a=admission.a,b=admission.b,d=admission.d;
  identity(admission.aGate,context);assert.equal(admission.aGate.status,'PASS_GENUINE_MAC_BASELINE_PREPARATION');assert.equal(admission.aGate.baselineBuildSha256,hashes.admissionReports.a);
  assert.equal(a.status,'PASS_GENUINE_MAC_BASELINE_PACKAGE');assert.equal(a.baselineSourceCommit,BASELINE);
  assert.equal(a.candidateB.receiptSha256,hashes.admissionReports.b);assert.equal(b.sourceCommit,context.sourceCommit);assert.equal(b.platformKey,context.platformKey);
  identity(d,context);assert.equal(d.status,'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION');
  assert.equal(d.source.status,'PASS_DECLARED_MAC_DISABLED_SOURCE');
  assert.equal(d.source.baseCommit,context.sourceCommit);assert.equal(d.source.soleParent,context.sourceCommit);assert.equal(d.source.disabledCommit,d.disabledCommit);
  assert.notEqual(d.disabledCommit,context.sourceCommit);hex(d.disabledCommit);
  assert.deepEqual(d.source.policy.disabledPlatforms,[context.platformKey]);assert.equal(d.source.policy.path,'apps/desktop/src/main/xray/XrayReleasePolicy.ts');
  assert.notEqual(d.source.policy.beforeSha256,d.source.policy.afterSha256);
  keys(Object.fromEntries(config.bundles.map(x=>[x.role,x])),['A','B','D']);assert.equal(config.bundles.length,3);
  for(const row of config.bundles) {
    const pkg=row.role==='A'?a.package:row.role==='B'?d.baseBinding.package:d.package;
    assert.equal(row.inventorySha256,pkg.bundleInventorySha256,'ADMITTED_BUNDLE_INVENTORY_CHANGED');
    assert.equal(ids.find(x=>x.role===row.role).bundle,row.bundle,'ADMITTED_SIGNED_IDENTITY_CHANGED');
  }
  const mappings=[config.sourceSha256,fixture.sourceSha256,recovery.sourceSha256];
  const usedAudits=new Set();
  for(const name of ['roundtrip','disabled']) {
    const business=raw.business[name],report=business.rawReport,env=business.environmentReport;
    identity(report,context);identity(env,context);assert.equal(env.status,'PASS_NATIVE_IDENTITY');mappings.push(report.sourceSha256,env.sourceSha256);
    assert.deepEqual(report.sourceSha256,env.sourceSha256,'BUSINESS_ENVIRONMENT_SOURCE_CHANGED');
    const entry=fixture.business.find(x=>x.name===name);assert.equal(entry.reportSha256,hashes.business[name].rawReport,'BUSINESS_RAW_BYTES_CHANGED');
    const hook=report.keychainFixture;assert.ok(hook,'BUSINESS_FIXTURE_HOOKS_REQUIRED');assert.equal(hook.scenario,SCENARIO);
    assert.equal(hook.configSha256,config.configSha256ForHooks);assert.equal(hook.preprovisionedBeforeBusiness,true);assert.equal(hook.sealedPolicyUnchanged,true);
    for(const field of ['applicationFirstSystemItemCreateCovered','existingLoginItemUpgradeCovered','developerIdNoPromptCovered'])assert.equal(hook[field],false);
    assert.deepEqual(hook.sourceSha256,config.sourceSha256);assert.deepEqual(hook.expectedStages,BUSINESS_STAGES[name]);
    const expected=auditNames(BUSINESS_STAGES[name]);assert.deepEqual(hook.stageAudits.map(x=>x.name),expected,'EXACT_ORDERED_STAGE_AUDITS_REQUIRED');
    for(const [index,row] of hook.stageAudits.entries()) {
      assert.equal(row.status,'PASS_READ_ONLY_SEALED_AUDIT');assert.equal(row.configSha256,config.configSha256ForHooks);assert.equal(row.sealedSha256,ready.sealedSha256);
      assert.equal(row.auditReport.sha256,hashes.auditReports[name][index]);
      assert.ok(!usedAudits.has(row.auditReport.path),'DUPLICATE_STAGE_AUDIT');usedAudits.add(row.auditReport.path);
      assert.equal(dirname(row.auditReport.path),config.runDirectory);assert.match(basename(row.auditReport.path),/^audit-hook-[1-9][0-9]*-[1-9][0-9]*\.json$/);
      const audit=raw.auditReports[name][index];validateAudit(audit,ids,original,config.keychainPath,config.label);
      assert.deepEqual(sealedPolicy(audit),sealed,'ORIGINAL_SEALED_POLICY_CHANGED');
    }
    for(const stage of report.stages) {
      assert.equal(stage.account.uid,config.uid);assert.equal(stage.account.euid,config.uid);
      assert.deepEqual(stage.ciphertext,business.ciphertextReports[stage.name],'ORIGINAL_CIPHERTEXT_REPORT_CHANGED');
    }
    if(name==='roundtrip') {
      assert.equal(report.result,'PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP');assert.equal(report.dataReusedWithoutReset,true);assert.equal(report.databaseEditedByHarness,false);
      assert.equal(report.dataResetBetweenStages,false);assert.deepEqual(report.cleanupErrors,[]);assertFourStages(report.stages);
      assert.equal(report.environmentSha256,hashes.business.roundtrip.environmentReport);assert.equal(env.candidateReceiptSha256,hashes.admissionReports.b);
      assert.equal(env.baselineBuildSha256,hashes.admissionReports.a);assert.equal(env.macPreparationGateSha256,hashes.admissionReports.aGate);
      assert.deepEqual(report.inputs.baseline.package,a.package);assert.equal(report.inputs.baseline.sourceCommit,BASELINE);
      assert.equal(report.inputs.candidate.sourceCommit,context.sourceCommit);
      for(const [field,value]of Object.entries(b))if(/Sha256$/.test(field)&&['executableSha256','appAsarSha256','runtimeManifestSha256','coreSha256','hostSha256','packagedSqliteSha256'].includes(field))
        assert.equal(report.inputs.candidate.package[field],value);
    } else {
      assert.equal(report.result,'PASS_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP');validateMacRuntimeReport(report);
      assert.equal(report.preparationSha256,hashes.admissionReports.d);assert.equal(report.disabledCommit,d.disabledCommit);
      assert.deepEqual(report.inputs.B.binding,d.baseBinding);assert.deepEqual(report.inputs.D.package,d.package);
      const gate=business.gateReport;identity(gate,context);mappings.push(gate.sourceSha256);
      assert.equal(gate.kind,'M6_SAME_JOB_MAC_DISABLED_POLICY_ROUNDTRIP_GATE');assert.equal(gate.status,'PASS_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP');
      assert.equal(gate.runtimeSha256,hashes.business.disabled.rawReport);assert.equal(gate.environmentSha256,hashes.business.disabled.environmentReport);
      assert.equal(gate.preparationSha256,hashes.admissionReports.d);assert.equal(gate.disabledCommit,d.disabledCommit);
      assert.ok(gate.checks.length&&gate.checks.every(x=>x.passed===true));assert.equal(gate.fixtureReclamation.confirmed,true);
      assert.deepEqual(business.commandLedger.map(x=>x.name),COMMAND_NAMES);assert.deepEqual(d.steps.map(x=>x.name),PREPARE_COMMANDS);
      keys(business.commandLogs,[...COMMAND_NAMES,...PREPARE_COMMANDS]);
      for(const command of [...business.commandLedger,...d.steps]) {
        assert.equal(command.status,'PASS');assert.equal(command.credentialEnvironmentAbsent,true);
        assert.equal(command.log.sha256,hashes.business.disabled.commandLogs[command.name]);
        assert.equal(command.log.file,command.name+'.log');
      }
    }
  }
  for(const key of ['uid','euid','homeSha256','applicationName','appId'])
    assert.equal(raw.business.roundtrip.rawReport.stages[1].account[key],raw.business.disabled.rawReport.stages[0].account[key],'BUSINESS_ACCOUNT_CHANGED:'+key);
  assert.ok(Object.keys(sourceSha256).length);
  for(const mapping of mappings) {assert.ok(mapping&&Object.keys(mapping).length);for(const [name,hash]of Object.entries(mapping)){hex(hash);assert.equal(sourceSha256[name],hash,'BUSINESS_SOURCE_CHANGED:'+name);}}
  return {schemaVersion:1,kind:'M6_MAC_PREPROVISIONED_BUSINESS_GATE',status:BUSINESS_GATE_STATUS,scenario:SCENARIO,...context,
    configSha256:config.configSha256ForHooks,configFileSha256:hashes.configFile,sealedSha256:ready.sealedSha256,
    sourceSha256,inputSha256:inputHashes(proof),stageCounts:{roundtrip:4,disabled:3},auditCounts:{roundtrip:10,disabled:8},
    applicationFirstSystemItemCreateCovered:false,existingLoginItemUpgradeCovered:false,developerIdNoPromptCovered:false,
    installerSemverValidationComplete:false,minimumOsValidationComplete:false,publicationAuthorized:false,recoveryVerified:true,
    scope:'Only this preprovisioned private native Keychain scenario; original login-Keychain results retain their original meaning'};
}
async function rawBytes(path,limit=2*1024*1024) {
  const info=await lstat(path);assert.ok(info.isFile()&&!info.isSymbolicLink()&&info.nlink===1&&info.size>0&&info.size<=limit,'BOUNDED_REGULAR_RAW_FILE_REQUIRED');
  assert.equal(await realpath(path),path);const raw=await readFile(path);assert.ok(raw.length<=limit);return raw;
}
export async function readProofBundle(directory,proof) {
  validateProofShape(proof);directory=await realpath(directory);
  const read=async(value,key)=>{
    if(Array.isArray(value))return Promise.all(value.map(x=>read(x,key)));
    if(value&&typeof value==='object') {
      if('path'in value&&'sha256'in value) {keys(value,['path','sha256']);hex(value.sha256);
        assert.ok(typeof value.path==='string'&&!/[\\:\0]/.test(value.path)&&value.path.split('/').every(x=>x&&x!=='.'&&x!=='..'));
        const path=join(directory,value.path);assert.ok(path.startsWith(directory+sep));const bytes=await rawBytes(path);assert.equal(sha256(bytes),value.sha256,'RETAINED_RAW_BYTES_CHANGED');
        return key==='commandLogs'?bytes:JSON.parse(bytes);}
      return Object.fromEntries(await Promise.all(Object.entries(value).filter(([name])=>name!=='gateReport'||key==='disabled').map(async([name,x])=>[name,await read(x,key==='commandLogs'||name==='commandLogs'?'commandLogs':name)])));
    }return value;
  };
  const raw=await read(proof,'proof');raw.sealedPolicyBytes=await rawBytes(join(directory,proof.sealedPolicyReport.path));return raw;
}
export async function retainBusinessCiphertext(name,reportPath,keep) {
  assert.ok(Object.hasOwn(BUSINESS_STAGES,name),'EXACT_BUSINESS_NAME_REQUIRED');
  const refs={};
  for(const stage of BUSINESS_STAGES[name])refs[stage]=await keep(join(dirname(reportPath),stage+'-ciphertext.json'),name+'/'+stage+'-ciphertext.json');
  return refs;
}
export async function createBusinessGate(context) {
  const output=join(here,'evidence/keychain-fixture',context.platformKey),envPath=join(output,'environment.json'),environment=JSON.parse(await rawBytes(envPath));
  identity(environment,context);const run=environment.runDirectory;
  assert.equal(dirname(run),join(here,'.runtime/keychain-fixture'));assert.match(basename(run),/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  const config=JSON.parse(await rawBytes(join(run,'config.json')));
  assert.equal(config.projectRoot,root);assert.equal(config.runDirectory,run);identity(config.context,context);
  assert.equal(config.roundtripOutput,join(here,'evidence/keychain-roundtrip',context.platformKey,'roundtrip.json'));
  assert.equal(config.disabledOutput,join(here,'../disabled-macos/evidence',context.platformKey,'runtime.json'));
  const directory=join(output,'business-proof');await mkdir(directory,{recursive:false});
  let total=0;const keep=async(path,name,binary=false)=>{const raw=await rawBytes(path);total+=raw.length;assert.ok(total<=64*1024*1024);
    if(!binary)JSON.parse(raw);const destination=join(directory,'raw',name);await mkdir(dirname(destination),{recursive:true});
    await writeFile(destination,raw,{flag:'wx',mode:0o600});return {path:'raw/'+name,sha256:sha256(raw)};};
  const proof={schemaVersion:1,kind:'M6_MAC_PREPROVISIONED_KEYCHAIN_PROOF',scenario:SCENARIO,admissionReports:{},auditReports:{},business:{}};
  for(const [field,path]of Object.entries({environmentReport:envPath,fixtureReport:join(output,'fixture.json'),recoveryReport:join(output,'recovery.json'),
    configFile:join(run,'config.json'),sealedReadyReport:join(run,'sealed-ready.json'),sealedPolicyReport:join(run,'sealed.json'),
    sealedAuditReport:join(run,'audit-sealed.json'),finalAuditReport:join(run,'audit-final-business.json'),
    identityReport:join(run,'identities.json'),originalConfigurationReport:join(run,'original.json')}))proof[field]=await keep(path,field+'.json');
  const prep=join(here,'evidence/ci',context.platformKey),droot=dirname(config.disabledOutput);
  for(const [name,path]of Object.entries({a:join(prep,'baseline-build.json'),aGate:join(prep,'gate.json'),b:join(root,'scripts/xray-cross-platform/evidence/m4/product-ci',context.platformKey,'candidate.json'),d:join(droot,'preparation.json')}))
    proof.admissionReports[name]=await keep(path,'admission-'+name+'.json');
  for(const name of ['roundtrip','disabled']) {
    const path=config[name+'Output'],report=JSON.parse(await rawBytes(path)),base=dirname(path);
    proof.business[name]={rawReport:await keep(path,name+'/runtime.json'),environmentReport:await keep(join(base,'environment.json'),name+'/environment.json'),ciphertextReports:{}};
    const rows=report.keychainFixture?.stageAudits;assert.ok(rows,'BUSINESS_FIXTURE_HOOKS_REQUIRED');assert.equal(rows.length,auditNames(BUSINESS_STAGES[name]).length);
    proof.auditReports[name]=[];
    for(const [index,row]of rows.entries()) {assert.equal(dirname(row.auditReport.path),run);assert.match(basename(row.auditReport.path),/^audit-hook-[1-9][0-9]*-[1-9][0-9]*\.json$/);
      const ref=await keep(row.auditReport.path,name+'/audit-'+index+'.json');assert.equal(ref.sha256,row.auditReport.sha256);proof.auditReports[name].push(ref);}
    proof.business[name].ciphertextReports=await retainBusinessCiphertext(name,path,keep);
    if(name==='disabled') {
      proof.business[name].gateReport=await keep(join(base,'gate.json'),name+'/gate.json');proof.business[name].commandLedger=await keep(join(base,'commands.json'),name+'/commands.json');
      proof.business[name].commandLogs={};for(const command of [...COMMAND_NAMES,...PREPARE_COMMANDS])proof.business[name].commandLogs[command]=await keep(join(base,command+'.log'),name+'/'+command+'.log',true);
    }
  }
  const raw=await readProofBundle(directory,proof),sourceNames=new Set();
  for(const mapping of [config.sourceSha256,raw.business.roundtrip.rawReport.sourceSha256,raw.business.disabled.rawReport.sourceSha256])for(const name of Object.keys(mapping))sourceNames.add(name);
  const sources=await bindSources([...sourceNames],context),gate=validateBusinessEvidence(proof,raw,inputHashes(proof),sources),bytes=Buffer.from(JSON.stringify(gate,null,2)+'\n');
  await writeFile(join(directory,'raw/business-gate.json'),bytes,{flag:'wx',mode:0o600});proof.gateReport={path:'raw/business-gate.json',sha256:sha256(bytes)};
  await writeFile(join(directory,'proof.json'),JSON.stringify(proof,null,2)+'\n',{flag:'wx',mode:0o600});return {directory,proof,gate};
}
