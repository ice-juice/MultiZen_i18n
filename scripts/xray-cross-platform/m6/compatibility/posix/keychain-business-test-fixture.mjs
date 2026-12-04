/** Synthetic metadata only; exports a reusable bundle for JS/Python adapter tests. */
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {SCENARIO,sha256,stable,sealedPolicy} from './keychain-fixture-contract.mjs';
import {ROUNDTRIP,BASELINE} from './contract.mjs';
import {preservedState as posixState} from './roundtrip-contract.mjs';
import {preservedState as disabledState,ROUTES,DISABLED_CODE} from '../disabled/runtime-contract.mjs';
import {FIXTURE_SOURCE_FILES} from './keychain-fixture-hooks.mjs';
import {BUSINESS_STAGES,COMMAND_NAMES,PREPARE_COMMANDS,auditNames,inputHashes,readProofBundle,validateBusinessEvidence} from './keychain-business-gate.mjs';
const here=dirname(fileURLToPath(import.meta.url));
const hash=value=>sha256(Buffer.from(value));
export function syntheticSecurity() {
  const identities=['A','B','D'].map((role,i)=>{const cdhash=String(i+1).repeat(40),requirementHex='abcd'+String(i+1).repeat(8);
    return {role,bundle:'/native/'+role+'.app',signatureValid:true,adHoc:true,identifier:'com.multizen.desktop',cdhash,
      requirementHex,requirementSha256:sha256(Buffer.from(requirementHex,'hex')),requirementText:`cdhash H"${cdhash}"`};});
  const prompt={kind:'PROMPT',slots:[{word:3},{data:'0000000000000000'},{data:'4100'}]},threshold=rows=>({kind:'THRESHOLD',slots:[{word:1},{word:1},{word:rows.length+1},
    ...rows.map(x=>({list:{kind:'CODE_SIGNATURE',requirementValid:true,signatureTypeSupported:true,slots:[{word:2},{word:1},{data:'11'.repeat(20)},{data:'2f4100'},{data:x.requirementHex}]}})),{list:prompt}]});
  const acl={owner:{delegate:false,subject:threshold([])},entries:[{delegate:false,authorizations:['DECRYPT'],subject:threshold(identities)},
    {delegate:false,authorizations:['PARTITION_ID'],subject:{kind:'PARTITION',slots:[],payload:{Partitions:identities.map(x=>'cdhash:'+x.cdhash)}}}]};
  const privateItem={path:'/native/run/private.keychain-db',apiPath:'/native/run/private.keychain-db',dev:'1',ino:'2',uid:501,mode:0o600},login={path:'/login.keychain-db',dev:'1',ino:'3'},
    original={dynamic:[],common:[],system:[],user:[login],effective:[login],userDefault:login,effectiveDefault:login};
  const audit={passwordDataRead:false,itemCount:1,legacyItemCount:0,service:'MultiZen Safe Storage',account:'MultiZen Key',label:'m6-synthetic',keychain:privateItem,
    firstMatchKeychain:privateItem,snapshot:{...original,user:[privateItem],effective:[privateItem],userDefault:privateItem,effectiveDefault:privateItem},acl,
    persistentReferenceSha256:hash('synthetic-keychain-item-reference'),nativeSettings:{noTimeout:true,lockOnSleep:false,exitCode:0,rawTextSha256:hash('no-timeout')}};
  return {identities,original,audit};
}
const account={uid:501,euid:501,homeSha256:hash('owned-home'),applicationName:'MultiZen',appId:'com.multizen.desktop'};
const ciphertext=()=>({status:'PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT',databaseUnchangedDuringRead:true,decryptionExecuted:false,
  credentials:[{id:'node',protocol:'vless',bytes:32,ciphertextSha256:hash('encrypted-node')},{id:'proxy',protocol:'socks5',bytes:40,ciphertextSha256:hash('encrypted-proxy')}]});
function saved(configured=true) {
  return {nodes:[{id:'node',name:'node',revision:1,type:'vless',host:'localhost',port:443,hasAuth:true,vless:{security:'tls'}}],
    proxies:[{id:'proxy',name:'proxy',revision:1,type:'socks5',host:'localhost',port:4001,hasAuth:true}],
    instances:['on','off'].map(id=>({id,name:id,proxyId:'node',revision:1,enabled:configured&&id==='on',references:configured&&id==='on'?[{id:'xray'},{id:'chain'}]:[]})),
    profiles:(configured?ROUTES:['ordinary']).map(kind=>({id:kind,name:kind,engine:'cloakbrowser',network:({xray:{version:1,mode:'xray',instanceId:'on'},
      chain:{version:1,mode:'chain',upstream:{source:'xray',instanceId:'on'},exitProxyId:'proxy'},app:{version:1,mode:'app'},ordinary:{version:1,mode:'profile',proxyId:'proxy'}})[kind]})),
    settings:{appProxyMode:configured?'xray':'direct',appXrayInstanceId:configured?'on':null,appProxyId:null}};
}
function commonStage(pkg,name) {
  return {name,package:pkg,account:structuredClone(account),isolation:{userData:'owned-business-data',userDataVerified:true,sessionDataVerified:true,userProfilesReused:false},
    runtime:{electron:'33.4.11',modules:'130'},packageUnchanged:true,credentialReadbackAbsent:true,applicationCleanup:{confirmed:true},runtimeCleanup:{confirmed:true},
    allApplicationActorsStopped:{confirmed:true},pageErrors:[],cleanupErrors:[],ciphertext:ciphertext()};
}
function roundtripStages(a,b) {
  return ROUNDTRIP.map((plan,index)=>({...commonStage(plan.role==='baseline'?a:b,plan.name),packageRole:plan.role,result:'PASS_POSIX_APPLICATION_STAGE',
    savedState:posixState(saved(index>0)),storage:{available:true,platform:'darwin',status:'OBSERVED',requestCount:1,outcome:'returned'},
    launchArguments:{args:['/native/MultiZen','--inspect=0','--remote-debugging-port=0']},runtimeStorageSwitches:{mockKeychain:false,passwordStorePresent:false,passwordStoreValue:''},
    preflight:plan.xraySupported?{ok:true}:{ok:false,errorCode:'XRAY_PLATFORM_UNSUPPORTED'},unsupportedEnable:plan.xraySupported?undefined:{ok:false,errorCode:'XRAY_PLATFORM_UNSUPPORTED'},
    unsupportedObservations:plan.xraySupported?[]:Array.from({length:3},()=>({runtimeRoles:[]})),
    runtimeRoles:plan.xraySupported?['host','core','guardian'].map(kind=>({kind})):[],generation:plan.xraySupported?'generation-'+index:undefined,
    requests:(index===0?['ordinary']:ROUTES).map(kind=>plan.xraySupported||kind==='ordinary'
      ?{kind,ok:true,geoIp:'192.0.2.44',stale:false,controlledGeoHits:1,xrayPeerRequests:kind==='ordinary'?0:1,authenticatedExitRequests:['ordinary','chain'].includes(kind)?1:0}
      :{kind,ok:false,errorCode:'XRAY_NOT_READY',controlledGeoHits:0,xrayPeerRequests:0,authenticatedExitRequests:0,postRejectionObservationMs:250}),
    independentAfter:{roles:[{pid:333,start:'1234567',observation:{status:'same-running'}}],sentinel:{payloadBytes:1024}},
    steps:index===0?[{name:'ipc-xray.saveNode'},{name:'ipc-network.create'}]:[]}));
}
function disabledStages(b,d) {
  const witness={roles:[{kind:'independent-vless-peer',pid:10,start:'100',parentPid:5,port:4000,observation:{status:'same-running'}}],sentinel:{ownerPid:5,payloadBytes:1024}};
  return BUSINESS_STAGES.disabled.map((name,index)=>{const disabled=index===1;
    return {...commonStage(disabled?d:b,name),packageRole:disabled?'D':'B',generation:disabled?null:'generation-'+index,result:'PASS_DISABLED_POLICY_STAGE',
      savedState:disabledState(saved()),applicationActors:[{kind:'product-main',pid:20+index,start:String(200+index)}],nativeApplicationArchitecture:b.platformKey.slice(7),
      cryptoOptions:{passwordStore:false,mockKeychain:false,runAsNode:false,preparedRuntimeOverride:false},storage:{available:true,platform:'darwin'},storageProbe:{status:'AVAILABLE',attempts:1,completed:true},
      steps:[{name:'identity-account-options'},{name:'safeStorage-availability'}],signatureBefore:{status:'PASS_MAC_ADHOC_SIGNATURE'},signatureAfter:{status:'PASS_MAC_ADHOC_SIGNATURE'},
      capabilities:{availability:disabled?'disabled':'supported',...(disabled?{reasonCode:DISABLED_CODE}:{})},preflight:disabled?{ok:false,errorCode:DISABLED_CODE}:{ok:true,value:{integrity:true,storage:true}},
      enableAttempt:disabled?{ok:false,errorCode:DISABLED_CODE}:undefined,restoredState:disabled?{enabled:true,status:'failed',errorCode:DISABLED_CODE}:undefined,
      enableRefusalState:disabled?{id:'off',enabled:false,status:'failed',errorCode:DISABLED_CODE,pid:null,port:null,generation:null,consumers:[]}:undefined,
      runtimeRoles:disabled?[]:[{kind:'host'},{kind:'core',port:2000},{kind:'guardian'}],runtimeAbsence:disabled?['before-requests','after-requests'].map(phase=>({phase,mainIdentityVerified:true,ownedRuntimeChildren:[]})):[],
      requests:ROUTES.map(kind=>disabled&&kind!=='ordinary'?{kind,outcome:'explicit-refusal',errorCode:DISABLED_CODE,observationMs:250,controlledGeoHits:0,xrayPeerRequests:0,authenticatedExitRequests:0}
        :{kind,outcome:'success',geoIp:'192.0.2.44',stale:false,controlledGeoHits:1,xrayPeerRequests:kind==='ordinary'?0:1,authenticatedExitRequests:['ordinary','chain'].includes(kind)?1:0}),
      independentBefore:structuredClone(witness),independentAfter:structuredClone(witness)};});
}
export async function writeSyntheticProof(directory,{mutate=()=>{},includeGate=true,platformKey='darwin-x64',context:providedContext={},subject={},sourceSha256:providedSources,candidate:providedCandidate={}}={}) {
  directory=resolve(directory);await mkdir(directory,{recursive:true});
  if(providedContext.platformKey!==undefined)assert.equal(providedContext.platformKey,platformKey);
  const context={sourceCommit:'a'.repeat(64),runId:'12345',runAttempt:'2',...providedContext,platformKey,arch:platformKey.slice(7)};
  const values={},put=async(name,value,binary=false)=>{mutate(name,value);const bytes=binary?Buffer.from(value):Buffer.from(JSON.stringify(value)+'\n');
    const path=join(directory,'raw',name);await mkdir(dirname(path),{recursive:true});await writeFile(path,bytes);values[name]=structuredClone(value);return {path:'raw/'+name,sha256:sha256(bytes)};};
  const sources={...providedSources};for(const name of FIXTURE_SOURCE_FILES) {
    const key='scripts/xray-cross-platform/m6/compatibility/posix/'+name,actual=sha256(await readFile(join(here,name)));
    if(providedSources)assert.equal(sources[key],actual,'SYNTHETIC_FIXTURE_SOURCE_MUST_MATCH_EXECUTING_MODULE:'+name);else sources[key]=actual;
  }
  const security=syntheticSecurity(),nativeRoot='/native/repo',nativeHere=nativeRoot+'/scripts/xray-cross-platform/m6/compatibility/posix',
    nativeRun=nativeHere+'/.runtime/keychain-fixture/12345678-1234-4123-8123-123456789abc';
  security.audit.keychain.path=nativeRun+'/private.keychain-db';security.audit.keychain.apiPath=security.audit.keychain.path;security.audit.label='m6-keychain-12345678-1234-4123-8123-123456789abc';
  const packages={};for(const role of ['A','B','D'])packages[role]={platformKey,version:role==='A'?'0.4.6':'0.4.7',productName:'MultiZen',appId:'com.multizen.desktop',
    mainSha256:hash(role+' main'),appAsarSha256:hash(role+' asar'),bundleInventorySha256:hash(role+' inventory'),manifestSourceCommit:role==='A'?BASELINE:role==='B'?context.sourceCommit:'d'.repeat(64),
    ...Object.fromEntries(['executableSha256','runtimeManifestSha256','coreSha256','hostSha256','packagedSqliteSha256'].map(key=>[key,hash(role+key)]))};
  if(Object.keys(subject).length) {
    assert.deepEqual(Object.keys(subject).sort(),['executableSha256','appAsarSha256','runtimeManifestSha256','coreSha256','hostSha256','packagedSqliteSha256'].sort());
    for(const hash of Object.values(subject))assert.match(hash,/^[a-f0-9]{64}$/);Object.assign(packages.B,subject);
  }
  const proof={schemaVersion:1,kind:'M6_MAC_PREPROVISIONED_KEYCHAIN_PROOF',scenario:SCENARIO,admissionReports:{},auditReports:{},business:{}};
  const candidate={...providedCandidate,sourceCommit:context.sourceCommit,platformKey,...Object.fromEntries(['executableSha256','appAsarSha256','runtimeManifestSha256','coreSha256','hostSha256','packagedSqliteSha256'].map(key=>[key,packages.B[key]]))};
  for(const field of ['sourceCommit','platformKey',...Object.keys(subject)])if(field in providedCandidate)assert.equal(candidate[field],providedCandidate[field],'SYNTHETIC_ORIGINAL_CANDIDATE_CHANGED');
  proof.admissionReports.b=await put('candidate.json',candidate);
  const a={status:'PASS_GENUINE_MAC_BASELINE_PACKAGE',baselineSourceCommit:BASELINE,package:packages.A,candidateB:{receiptSha256:proof.admissionReports.b.sha256}};
  proof.admissionReports.a=await put('a-build.json',a);
  proof.admissionReports.aGate=await put('a-gate.json',{...context,status:'PASS_GENUINE_MAC_BASELINE_PREPARATION',baselineBuildSha256:proof.admissionReports.a.sha256});
  const logRefs={},command=name=>({name,status:'PASS',credentialEnvironmentAbsent:true,log:{file:name+'.log',sha256:logRefs[name].sha256}});
  for(const name of [...COMMAND_NAMES,...PREPARE_COMMANDS])logRefs[name]=await put('disabled/'+name+'.log','synthetic bounded log '+name,true);
  const d={...context,status:'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION',disabledCommit:'d'.repeat(64),baseBinding:{package:packages.B},package:packages.D,
    source:{status:'PASS_DECLARED_MAC_DISABLED_SOURCE',baseCommit:context.sourceCommit,soleParent:context.sourceCommit,disabledCommit:'d'.repeat(64),policy:{path:'apps/desktop/src/main/xray/XrayReleasePolicy.ts',disabledPlatforms:[platformKey],beforeSha256:hash('policy B'),afterSha256:hash('policy D')}},steps:PREPARE_COMMANDS.map(command)};
  proof.admissionReports.d=await put('d-preparation.json',d);
  const launcher={path:'/native/python-launcher',sha256:hash('python launcher')},pythonRuntime={path:'/native/python',sha256:hash('python runtime')},helperSha256=hash('helper');
  const pythonIdentity={schemaVersion:1,kind:'M6_PYTHON_LAUNCHER_RUNTIME_BINDING',launcher,runtime:pythonRuntime,probes:[0,1].map(index=>{
    const actor={status:'running',pid:700+index,ppid:900,pgid:700+index,uid:501,start:String(7000+index),executable:pythonRuntime.path};
    return {schemaVersion:1,kind:'M6_NATIVE_PYTHON_IDENTITY_PROBE',status:'PASS_NATIVE_PYTHON_IDENTITY_PROBE',launcher,runtime:pythonRuntime,observations:[actor,{...actor}],
      helperSha256,probeSha256:sources['scripts/xray-cross-platform/m6/compatibility/posix/mac-python-identity.py'],platform:'darwin',machine:platformKey==='darwin-x64'?'x86_64':'arm64',
      ...(index?{expectedLauncher:launcher.path}:{}),keychainAccessed:false};})};
  const configBody={schemaVersion:1,context,runDirectory:nativeRun,projectRoot:nativeRoot,uid:501,keychainPath:security.audit.keychain.path,label:security.audit.label,
    nodeExecutable:'/native/node',pythonExecutable:launcher.path,output:nativeHere+'/evidence/keychain-fixture/'+platformKey+'/fixture.json',
    roundtripOutput:nativeHere+'/evidence/keychain-roundtrip/'+platformKey+'/roundtrip.json',disabledOutput:nativeRoot+'/scripts/xray-cross-platform/m6/compatibility/disabled-macos/evidence/'+platformKey+'/runtime.json',
    sourceSha256:sources,helperSha256,pythonIdentity,receiptSha256:Object.fromEntries(ADMISSION_ORDER().map(name=>[name,proof.admissionReports[name].sha256])),
    bundles:['A','B','D'].map(role=>({role,bundle:'/native/'+role+'.app',inventorySha256:packages[role].bundleInventorySha256}))};
  const config={...configBody,configSha256ForHooks:hash(stable(configBody))};proof.configFile=await put('config.json',config);
  proof.identityReport=await put('identities.json',security.identities);proof.originalConfigurationReport=await put('original.json',security.original);
  proof.sealedAuditReport=await put('audit-sealed.json',structuredClone(security.audit));proof.finalAuditReport=await put('audit-final-business.json',structuredClone(security.audit));
  proof.sealedPolicyReport=await put('sealed.json',sealedPolicy(security.audit));
  const owner={pid:100,start:'1000',uid:501,executable:'/native/python'},guardian={pid:101,start:'1001',uid:501,executable:'/native/python'};
  proof.sealedReadyReport=await put('sealed-ready.json',{status:'SEALED',scenario:SCENARIO,configSha256:config.configSha256ForHooks,sealedSha256:proof.sealedPolicyReport.sha256,owner,guardian});
  const environment={...context,kind:'M6_MAC_KEYCHAIN_FIXTURE_ENVIRONMENT',status:'PASS_NATIVE_IDENTITY',sourceSha256:sources,configSha256:config.configSha256ForHooks,
    runDirectory:config.runDirectory,receiptSha256:config.receiptSha256,pythonIdentity:config.pythonIdentity,nativeFixtureExecuted:false,
    helper:{binary:nativeRun+'/mac-keychain-fixture',binarySha256:config.helperSha256,sourceSha256:sources['scripts/xray-cross-platform/m6/compatibility/posix/mac-keychain-fixture.c']}};
  proof.environmentReport=await put('environment.json',environment);
  const reports={roundtrip:{...context,result:'PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP',dataReusedWithoutReset:true,databaseEditedByHarness:false,dataResetBetweenStages:false,cleanupErrors:[],sourceSha256:sources,
    inputs:{baseline:{sourceCommit:BASELINE,package:packages.A},candidate:{sourceCommit:context.sourceCommit,package:packages.B}},stages:roundtripStages(packages.A,packages.B)},
    disabled:{...context,kind:'M6_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP',result:'PASS_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP',disabledCommit:d.disabledCommit,preparationSha256:proof.admissionReports.d.sha256,
      sourceSha256:sources,dataReusedWithoutReset:true,databaseEditedByHarness:false,secretEditingCalled:false,cryptoBackendChanged:false,keychainOrAclModified:false,sourceGuardsVerified:true,
      developerIdTrusted:false,notarizationTested:false,installerSemverUpgradeTested:false,cleanupErrors:[],
      inputs:{B:{package:packages.B,binding:d.baseBinding},D:{package:packages.D}},fixtureIds:{nodeId:'node',proxyId:'proxy',enabledId:'on',disabledId:'off',profiles:ROUTES.map(kind=>({kind,id:kind}))},
      fixtureProcesses:[{pid:10,port:4000,stopped:true,credentialInArgvOrEnv:false,credentialInOutput:false}],fixtureReclamation:{confirmed:true,roles:[{port:4000,portBindable:true}]},
      packageInventories:{before:{B:'b',D:'d'},after:{B:'b',D:'d'}},stages:disabledStages(packages.B,packages.D)}};
  for(const name of ['roundtrip','disabled']) {
    const report=reports[name],business={ciphertextReports:{}};proof.business[name]=business;
    const env={...context,status:'PASS_NATIVE_IDENTITY',sourceSha256:sources,...(name==='roundtrip'?{kind:'M6_MAC_ROUNDTRIP_CURRENT_CONTEXT',candidateReceiptSha256:proof.admissionReports.b.sha256,
      baselineBuildSha256:proof.admissionReports.a.sha256,macPreparationGateSha256:proof.admissionReports.aGate.sha256}:{kind:'M6_MAC_DISABLED_ENVIRONMENT'})};
    business.environmentReport=await put(name+'/environment.json',env);if(name==='roundtrip')report.environmentSha256=business.environmentReport.sha256;
    report.keychainFixture={schemaVersion:1,scenario:SCENARIO,configSha256:config.configSha256ForHooks,preprovisionedBeforeBusiness:true,sealedPolicyUnchanged:true,
      applicationFirstSystemItemCreateCovered:false,existingLoginItemUpgradeCovered:false,developerIdNoPromptCovered:false,sourceSha256:sources,expectedStages:BUSINESS_STAGES[name],stageAudits:[]};
    proof.auditReports[name]=[];
    for(const [index,label]of auditNames(BUSINESS_STAGES[name]).entries()) {
      const ref=await put(name+'/audit-'+index+'.json',structuredClone(security.audit));proof.auditReports[name].push(ref);
      report.keychainFixture.stageAudits.push({name:label,status:'PASS_READ_ONLY_SEALED_AUDIT',configSha256:config.configSha256ForHooks,sealedSha256:proof.sealedPolicyReport.sha256,
        auditReport:{path:nativeRun+'/audit-hook-'+(name==='roundtrip'?200:300)+'-'+(index+1)+'.json',sha256:ref.sha256}});
    }
    for(const stage of report.stages)business.ciphertextReports[stage.name]=await put(name+'/'+stage.name+'-ciphertext.json',stage.ciphertext);
    business.rawReport=await put(name+'/runtime.json',report);
    if(name==='disabled') {
      business.commandLedger=await put('disabled/commands.json',COMMAND_NAMES.map(command));business.commandLogs=logRefs;
      business.gateReport=await put('disabled/gate.json',{...context,kind:'M6_SAME_JOB_MAC_DISABLED_POLICY_ROUNDTRIP_GATE',status:'PASS_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP',sourceSha256:sources,
        disabledCommit:d.disabledCommit,runtimeSha256:business.rawReport.sha256,environmentSha256:business.environmentReport.sha256,preparationSha256:proof.admissionReports.d.sha256,checks:[{passed:true}],fixtureReclamation:{confirmed:true}});
    }
  }
  const cleanup={restoreVerified:true,privateKeychainDeletionVerified:true,allOwnedActorsStopped:true,guardianObservedCompletion:true,restoredConfiguration:security.original};
  proof.fixtureReport=await put('fixture.json',{...context,status:'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_BUSINESS',mode:'business',scenario:SCENARIO,preprovisionedBeforeBusiness:true,nativeFixtureExecuted:true,
    applicationFirstSystemItemCreateCovered:false,existingLoginItemUpgradeCovered:false,developerIdNoPromptCovered:false,identities:security.identities,sourceSha256:sources,
    sealedAudit:security.audit,originalKeychainConfiguration:security.original,policyUnchangedWhileSealed:true,cleanupErrors:[],cleanup,guardianEvidence:{status:'PASS_INDEPENDENT_RESTORE_OBSERVATION',cleanup},
    nativeGate:{status:'PASS_NATIVE_FIXTURE_GATE',probes:['A','B','D','A'].map(role=>({role,status:'PASS_REAL_SAFESTORAGE',cleanup:{confirmed:true},requestCount:1,mockKeychain:false,passwordStorePresent:false})),denied:{returnedBytes:0,status:'PASS_UNAUTHORIZED_READ_DENIED'}},
    business:['roundtrip','disabled'].map(name=>({name,exitCode:0,fixtureHooksVerified:true,reportSha256:proof.business[name].rawReport.sha256}))});
  proof.recoveryReport=await put('recovery.json',{...context,kind:'M6_MAC_KEYCHAIN_INDEPENDENT_RECOVERY',status:'PASS_INDEPENDENT_KEYCHAIN_RECOVERY',fixtureStatusModified:false,recoveryInvoked:true,
    totalTimeoutMs:300000,command:{exitCode:0,timeoutMs:200000},originalConfigurationVerified:true,privateKeychainAbsenceVerified:true,ownedActorsStoppedVerified:true,guardianStoppedVerified:true,cleanup,
    environmentSha256:proof.environmentReport.sha256,configSha256:config.configSha256ForHooks,helperSha256:config.helperSha256,runDirectory:config.runDirectory,sourceSha256:sources,
    ownerObservation:{pid:100,status:'absent'},guardianObservation:{pid:101,status:'absent'},guardianFinalObservation:{pid:101,status:'absent'},actorObservations:[]});
  const raw=await readProofBundle(directory,proof);let gate;
  if(includeGate){gate=validateBusinessEvidence(proof,raw,inputHashes(proof),sources);proof.gateReport=await put('business-gate.json',gate);}
  await writeFile(join(directory,'proof.json'),JSON.stringify(proof,null,2)+'\n');return {proof,raw,gate,sources,values,context,directory};
}
const ADMISSION_ORDER=()=>['a','aGate','b','d'];
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  if(process.argv.length!==4||process.argv[2]!=='--output')throw Error('Expected --output <new synthetic bundle>');
  const result=await writeSyntheticProof(process.argv[3]);console.log(JSON.stringify({status:'SYNTHETIC_TEST_BUNDLE_ONLY',directory:result.directory,proof:'proof.json'}));
}
