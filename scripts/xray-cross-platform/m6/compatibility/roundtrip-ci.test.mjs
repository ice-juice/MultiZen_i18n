import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {BASELINE_REMOTE} from './inputs.mjs';
import {M4_WINDOWS_CHECKS,PACKAGE_HASH_FIELDS,validateM4Admission,validateRoundTripReport,candidateBeforeEnginesSha256,credentialFreeChildEnvironment} from './roundtrip-contract.mjs';

const hash=text=>createHash('sha256').update(text).digest('hex');
function m4Fixture() {
  const context={sourceCommit:'b'.repeat(64),runId:'12345',runAttempt:'2'};
  const identity={...context,platformKey:'win32-x64'};
  const hashes=Object.fromEntries(PACKAGE_HASH_FIELDS.map((field,index)=>[field,String(index+1).repeat(64)]));
  const candidate={...hashes,sourceCommit:context.sourceCommit,platformKey:'win32-x64',
    executable:'apps/desktop/release/xray-product-ci/product-ci-12345-2/win32-x64/win-unpacked/MultiZen.exe',engineReceiptSha256:'9'.repeat(64)};
  const candidateRaw=JSON.stringify(candidate,null,2)+'\r\n';
  const executable='apps/desktop/release/xray-installation/windows/owned/MultiZen 安装 副本/MultiZen.exe';
  const installed={...candidate,executable,inventorySha256:'8'.repeat(64),installerSha256:'7'.repeat(64)};
  const producer={sourceCommit:context.sourceCommit,publish:'never',sourceCandidateUnmodified:true,
    candidateSha256:candidateBeforeEnginesSha256(candidateRaw),installerSha256:installed.installerSha256,
    installer:'apps/desktop/release/xray-installation/windows/owned/producer/artifacts/task-setup.exe'};
  const matrixReport=count=>({result:'PASS',platformKey:'win32-x64',packaged:true,applicationExecutable:executable,candidate:hashes,
    checks:Array.from({length:count},(_,index)=>'real required matrix case '+index),cleanupErrors:[],pageErrors:[],
    applicationCleanup:{confirmed:true},productCleanup:{confirmed:true},browserCleanup:{confirmed:true}});
  return {context,candidate,candidateRaw,environment:{...identity,status:'PASS_NATIVE_IDENTITY',node:{version:'v22.23.5',platform:'win32',arch:'x64',abi:'127'}},
    gate:{...identity,status:'PASS_PRODUCT_AND_NSIS_INSTALLATION',checks:M4_WINDOWS_CHECKS.map(name=>({name,passed:true}))},
    installation:{status:'PASS_WINDOWS_NSIS_INSTALLATION',sourceCommit:context.sourceCommit,platformKey:'win32-x64',sourceAppUnchanged:true,
      candidateSha256:producer.candidateSha256,cleanupErrors:[],checks:['genuine_nsis_exact_payload_installation','installed_cold_start_system_path'].map(name=>({name,passed:true})),
      installed,producer},matrix:{product:executable,shared:executable},product:matrixReport(22),shared:matrixReport(9)};
}

test('admission selects exactly the real NSIS matrix B and rejects partial gates, cross-run receipts or mixed installation paths',()=>{
  const value=m4Fixture();assert.equal(validateM4Admission(value).executable,value.installation.installed.executable);
  for(const change of [v=>{v.gate.status='FAIL';},v=>{v.gate.checks.pop();},v=>{v.gate.checks[0].passed=false;},
    v=>{v.gate.runId='other';},v=>{v.environment.runAttempt='1';},v=>{v.candidate.sourceCommit=BASELINE_REMOTE;},
    v=>{v.matrix.product=v.candidate.executable;},v=>{v.matrix.shared=v.matrix.shared.replace('/owned/','/another/');},
    v=>{v.product.applicationExecutable=v.product.applicationExecutable.replace('/owned/','/another/');},
    v=>{v.installation.installed.hostSha256='f'.repeat(64);},v=>{v.shared.checks.pop();},
    v=>{v.installation.producer.installer=v.installation.producer.installer.replace('/owned/','/another/');},
    v=>{v.product.applicationCleanup.confirmed=false;}]) {
    const invalid=m4Fixture();change(invalid);assert.throws(()=>validateM4Admission(invalid));
  }
});

test('the original NSIS candidate hash is recovered without changing CRLF, Unicode escaping or unrelated candidate bytes',()=>{
  for(const newline of ['\n','\r\n']) {
    const original='{'+newline+'  "sourceCommit": "'+('b'.repeat(64))+'",'+newline+'  "scope": "\\u5b89\\u88c5"'+newline+'}'+newline;
    const current=original.replace(newline+'}'+newline,','+newline+'  "engineReceiptSha256": "'+('a'.repeat(64))+'"'+newline+'}'+newline);
    assert.equal(candidateBeforeEnginesSha256(current),hash(original));
  }
  assert.throws(()=>candidateBeforeEnginesSha256('{"engineReceiptSha256":"'+'a'.repeat(64)+'"}'));
});

function roundtripFixture() {
  const baseline={role:'baseline',package:{version:'0.4.6',manifestSchemaVersion:1,appAsarSha256:'old-asar',mainSha256:'old-main'},
    provenance:{kind:'M6_GENUINE_BASELINE_SOURCE_BUILD',sourceCommit:BASELINE_REMOTE}};
  const candidate={role:'candidate',package:{version:'0.4.6',manifestSchemaVersion:2,appAsarSha256:'new-asar',mainSha256:'new-main'},
    provenance:{kind:'M4_CANDIDATE_RECEIPT',sourceCommit:'b'.repeat(64)}};
  const stages=['A-create','B-upgrade-data','A-rollback-data'].map((name,index)=>({name,packageRole:index===1?'candidate':'baseline',
    package:index===1?candidate.package:baseline.package,result:'PASS_APPLICATION_STAGE',savedState:{route:'xray'},generation:String(index),
    isolation:{userData:'one-owned-dataset',userDataVerified:true,sessionDataVerified:true,userProfilesReused:false},runtime:{electron:'33.4.11',modules:'130'},applicationCleanup:{confirmed:true},
    runtimeCleanup:{confirmed:true,roles:[{observation:{status:'missing'},port:123,portBindable:true}]},runtimeRoles:[{kind:'host'},{kind:'core'}],
    packageUnchanged:true,cleanupErrors:[],independentAfter:{roles:[{kind:'independent-vless-peer',pid:999,parentPid:888,start:'1234',observation:{status:'same-running'}}],sentinel:{ownerPid:888,payloadBytes:1024}},
    requests:['xray','chain','app','ordinary'].map(kind=>({kind,geoIp:'192.0.2.44',controlledGeoHits:1,xrayPeerRequests:kind==='ordinary'?0:1,authenticatedExitRequests:['chain','ordinary'].includes(kind)?1:0}))}));
  const a={inventorySha256:'a'.repeat(64)},b={inventorySha256:'b'.repeat(64)};
  return {report:{result:'PASS_APPLICATION_PACKAGE_ROUNDTRIP',inputs:{baseline,candidate},dataReusedWithoutReset:true,databaseEditedByHarness:false,cleanupErrors:[],stages,
    fixtureProcesses:[{role:'test-peer-direct-core',pid:999,stopped:true,credentialInArgvOrEnv:false,credentialInOutput:false}]},
    bindings:{baseline,candidate,baselineInventory:a,candidateInventory:b,finalBaselineInventory:{...a},finalCandidateInventory:{...b}}};
}
test('A B A admission rejects forged old packages, skipped credential traffic, uncertain cleanup and changed complete directories',()=>{
  const f=roundtripFixture();assert.deepEqual(validateRoundTripReport(f.report,f.bindings),{stages:3,authenticatedRouteRequests:12,
    baselineSourceCommit:BASELINE_REMOTE,candidateSourceCommit:'b'.repeat(64),sameVersionString:true,installerSemverUpgradeTested:false});
  for(const change of [v=>{v.bindings.baseline.provenance.kind='HISTORICAL_VERIFIED_WINDOWS_0_4_6';},
    v=>{v.report.stages[1].requests[1].authenticatedExitRequests=0;},v=>{v.report.stages[2].applicationCleanup.forced=true;},
    v=>{v.report.stages[1].isolation.userData='reset-dataset';},v=>{v.bindings.finalCandidateInventory.inventorySha256='changed';},
    v=>{v.bindings.finalBaselineInventory.inventorySha256='changed';},v=>{v.report.databaseEditedByHarness=true;},
    v=>{v.report.fixtureProcesses[0].stopped=false;},v=>{v.report.stages[1].independentAfter.roles=[];},
    v=>{v.report.stages[2].independentAfter.roles[0].start='changed';},v=>{v.report.fixtureProcesses[0].credentialInOutput=true;},
    v=>{v.report.stages[1].runtime.modules='127';},v=>{v.report.stages[0].independentAfter.roles[0].parentPid=55;}]) {
    const invalid=roundtripFixture();change(invalid);assert.throws(()=>validateRoundTripReport(invalid.report,invalid.bindings));
  }
});

test('build and application child environments exclude job credentials while retaining the current source/run identity',()=>{
  const inherited={GH_TOKEN:'secret',GITHUB_TOKEN:'secret',XRAY_ENGINE_GITHUB_TOKEN:'secret',ACTIONS_RUNTIME_TOKEN:'secret',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN:'secret',NPM_TOKEN:'secret',NODE_AUTH_TOKEN:'secret',GIT_CONFIG_COUNT:'1',GIT_CONFIG_VALUE_0:'secret',
    GIT_TRACE_CURL:'1',GIT_CURL_VERBOSE:'1',GITHUB_SHA:'b'.repeat(64),GITHUB_RUN_ID:'12345',GITHUB_RUN_ATTEMPT:'2',PATH:'native-tools'};
  const clean=credentialFreeChildEnvironment(inherited);
  assert.deepEqual(clean,{GITHUB_SHA:'b'.repeat(64),GITHUB_RUN_ID:'12345',GITHUB_RUN_ATTEMPT:'2',PATH:'native-tools'});
  assert.equal(inherited.GH_TOKEN,'secret','Cleaning a child environment must not mutate the caller');
});
