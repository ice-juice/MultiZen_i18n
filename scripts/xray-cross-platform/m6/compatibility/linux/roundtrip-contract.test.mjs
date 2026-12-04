import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { admission, assertLinuxStages, CONTRACT, STAGES } from './roundtrip-contract.mjs';
const sha=value=>createHash('sha256').update(value).digest('hex');
const TASK='119f997f-98f3-411c-9d63-583f23cf1383';

function inputs() {
  const commit='a'.repeat(64),target='linux-arm64',workspace='/repo',sessionId='desktop-'+'1'.repeat(32),hashes=Object.fromEntries(['appimage','baseline','candidate','prepared','session','unpacked'].map(name=>[name,sha(name)]));
  const environment={GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',RUNNER_OS:'Linux',RUNNER_ARCH:'ARM64',PRODUCT_PLATFORM:target,PRODUCT_PHASE:'m5',
    GITHUB_SHA:commit,GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1',GITHUB_JOB:'linux-product',GITHUB_REPOSITORY:'ice-juice/MultiZen_i18n',
    HOME:'/home/runner',RUNNER_TEMP:'/tmp/runner',XRAY_M5_SESSION_ID:sessionId,DISPLAY:':99',DBUS_SESSION_BUS_ADDRESS:'unix:path=/owned/private-bus'};
  for(const [key,name]of [['XDG_DATA_HOME','data'],['XDG_CONFIG_HOME','config'],['XDG_CACHE_HOME','cache'],['XDG_RUNTIME_DIR','runtime']])
    environment[key]=join(workspace,'scripts/xray-cross-platform/m5/linux/.runtime',sessionId,name);
  const session={status:'READY_PRIVATE_DESKTOP_SESSION',sessionId,preparedProofSha256:hashes.prepared,display:environment.DISPLAY,dbusAddressSha256:sha(environment.DBUS_SESSION_BUS_ADDRESS),
    storage:{result:'PASS',safeStorage:{available:true,backend:'gnome_libsecret',roundTrip:true},nativeSqlite:{result:'PASS'},runtime:{modules:'130'}}};
  const identity={sourceCommit:commit,platformKey:target,runId:'123',runAttempt:'1'};
  const prepared={...identity,status:'PASS_M5_PREPARED_RUNTIME',privateInputs:{electronSha256:sha('official-electron'),helper:{sha256:sha('official-helper')}}};
  const directory='/tmp/runner/m6-linux-a-owned',source=directory+'/source',packageDirectory=source+'/apps/desktop/release/m6-native-a/linux-arm64-unpacked';
  const baseline={...identity,status:'PASS_GENUINE_LINUX_BASELINE_PACKAGE',kind:'M6_GENUINE_LINUX_BASELINE_SOURCE_BUILD',baselineSourceCommit:CONTRACT.baselineSourceCommit,
    verificationSourceCommit:commit,m5PreparedRuntimeSha256:hashes.prepared,sourceCodeChanged:false,verificationCheckoutUnchanged:true,baselineApplicationBuilt:true,helperConfigured:true,
    applicationLaunched:false,compatibilityResult:'NOT_EXECUTED',sessionBound:false,executable:packageDirectory+'/@multizendesktop',packageDirectory,
    embeddedRuntime:{electron:'33.4.11',node:'20.18.3',abi:'130',platform:'linux',arch:'arm64',sqliteNativeLoaded:true},
    package:{platformKey:target,xrayNativeAssetsPresent:false,executableSha256:prepared.privateInputs.electronSha256,helperSha256:prepared.privateInputs.helper.sha256,appAsarSha256:sha('A-asar'),mainSha256:sha('A-main')},
    staging:{directory,marker:directory+'/owner.json',value:{kind:'M6_PRIVATE_LINUX_BASELINE',nonce:TASK,baselineSourceCommit:CONTRACT.baselineSourceCommit,
      verificationSourceCommit:commit,runId:'123',runAttempt:'1',target,sourceDirectory:source}}};
  const candidate={sourceCommit:commit,platformKey:target,executable:'apps/desktop/release/xray-product-ci/product-ci-123-1/linux-arm64/linux-arm64-unpacked/@multizendesktop',
    executableSha256:prepared.privateInputs.electronSha256,appAsarSha256:sha('B-asar'),runtimeManifestSha256:sha('B-manifest'),coreSha256:sha('B-core'),hostSha256:sha('B-host'),packagedSqliteSha256:sha('B-sqlite')};
  const candidateInspection={...candidate,mainSha256:sha('B-main')};
  const unpacked={...identity,status:'PASS_LINUX_UNPACKED_PRODUCT',checks:[{passed:true}]};
  const appimage={...identity,status:'PASS_APPIMAGE_MOUNTED_DUAL_BROWSER',appImageDualBrowserAcceptance:true,candidateSha256:hashes.candidate,sessionId,cleanupErrors:[],
    harnessCleanup:{confirmed:true},productCleanup:{confirmed:true,forced:false},mountCleanup:{confirmed:true,forcedUnmount:false},sourcePackageUnchanged:true};
  return {taskRunId:TASK,native:{target,platform:'linux',arch:'arm64',machine:'aarch64',node:'22.23.5',uid:1001,euid:1001},environment,workspace,session,prepared,baseline,candidate,candidateInspection,unpacked,appimage,hashes};
}

test('admission binds genuine A, exact same-job B and existing private session without claiming a launch',()=>{
  const value=admission(inputs());assert.equal(value.nativeAcceptance,false);assert.equal(value.status,'PASS_LINUX_ROUNDTRIP_METADATA_BINDING');
  assert.match(value.bindings.baseline.executable,/^\/tmp\/runner\/m6-linux-a-owned\//);assert.match(value.bindings.candidate.executable,/^\/repo\/apps\/desktop\/release\//);
  assert.equal(CONTRACT.budgets.extensionSeconds,4*(180+60)+120+90+70);
});
test('admission refuses foreign staging/source/run, changed private bus, injected token and unfinished mount',()=>{
  for(const change of [v=>v.baseline.staging.directory='/tmp/other/m6-linux-a-owned',v=>v.baseline.staging.value.runAttempt='2',
    v=>v.candidate.executable=v.candidate.executable.replace('123-1','123-2'),v=>v.environment.DBUS_SESSION_BUS_ADDRESS='unix:path=/other',
    v=>v.environment.GH_TOKEN='synthetic',v=>v.appimage.mountCleanup.confirmed=false,v=>v.appimage.status='PASS_APPIMAGE_MOUNTED_SMOKE',
    v=>v.candidateInspection.mainSha256=v.baseline.package.mainSha256,v=>delete v.hashes.candidate]) {
    const value=inputs();change(value);assert.throws(()=>admission(value));
  }
});

function stages() {
  const context=admission(inputs()),nodes=[{id:'node',hasAuth:true}],proxies=[{id:'proxy',hasAuth:true}],baseInstances=[{id:'on',enabled:false},{id:'off',enabled:false}];
  const first={stable:{nodes,proxies,instances:baseInstances,profiles:[{id:'ordinary'}]},references:[]};
  const configured={stable:{nodes,proxies,instances:[{id:'on',enabled:true},{id:'off',enabled:false}],profiles:[{id:'ordinary'},{id:'xray'},{id:'chain'},{id:'app'}]},references:[{id:'on',references:[{id:'xray'},{id:'chain'}]}]};
  const rows=STAGES.map((plan,index)=>({name:plan.name,packageRole:plan.role,package:structuredClone(context.packages[plan.role]),result:'PASS_LINUX_APPLICATION_STAGE',packageUnchanged:true,
    account:context.account,session:context.session,isolation:{userData:'/owned/userData',userDataVerified:true,sessionDataVerified:true,userProfilesReused:false},
    runtime:{electron:'33.4.11',modules:'130'},storage:{available:true,platform:'linux',backend:'gnome_libsecret'},preflight:{ok:plan.xraySupported,...(!plan.xraySupported?{errorCode:'XRAY_PLATFORM_UNSUPPORTED'}:{})},
    unsupportedEnable:{ok:false,errorCode:'XRAY_PLATFORM_UNSUPPORTED'},unsupportedObservations:[{runtimeRoles:[]},{runtimeRoles:[]},{runtimeRoles:[]}],
    runtimeRoles:plan.xraySupported?[{kind:'host'},{kind:'core'}]:[],generation:plan.xraySupported?'generation-'+index:null,
    requests:plan.routes.map(kind=>({kind,ok:plan.xraySupported||kind==='ordinary',geoIp:'192.0.2.44',stale:false,
      controlledGeoHits:plan.xraySupported||kind==='ordinary'?1:0,xrayPeerRequests:plan.xraySupported&&kind!=='ordinary'?1:0,
      authenticatedExitRequests:(plan.xraySupported||kind==='ordinary')&&['ordinary','chain'].includes(kind)?1:0,
      errorCode:!plan.xraySupported&&kind!=='ordinary'?'XRAY_NOT_READY':undefined,postRejectionObservationMs:300})),
    savedState:structuredClone(index===0?first:configured),steps:index===0?[{name:'ipc-xray.saveNode'},{name:'ipc-network.create'}]:[],credentialReadbackAbsent:true,
    applicationCleanup:{confirmed:true,forced:false},runtimeCleanup:{confirmed:true,forced:false},allApplicationActorsStopped:{confirmed:true},pageErrors:[],cleanupErrors:[],
    ciphertext:{status:'PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT',databaseUnchangedDuringRead:true,decryptionExecuted:false,credentials:[{sha256:sha('ciphertext')}]},
    independentAfter:{roles:[{pid:999,start:'12345',observation:{status:'same-running'}}],sentinel:{payloadBytes:1024}}}));
  return {rows,context};
}
test('four stages require actual success/refusal observations and preserved enabled intent instead of only storage metadata',()=>{
  const {rows,context}=stages();const result=assertLinuxStages(rows,context);assert.equal(result.authenticatedRequestCount,10);assert.equal(result.unsupportedRouteRefusals,3);
  for(const change of [v=>v[2].savedState.references=[],v=>v[3].generation=v[1].generation,v=>v[2].requests[0].errorCode='UNKNOWN',
    v=>v[2].requests[0].xrayPeerRequests=1,v=>v[3].requests[0].controlledGeoHits=0,v=>v[2].storage.backend='basic_text',
    v=>v[3].session.dbusAddressSha256=sha('other'),v=>v[3].applicationCleanup.forced=true,v=>v[2].ciphertext.credentials=[],
    v=>v[1].package.mainSha256=sha('foreign-main'),v=>v[1].runtimeRoles=v[1].runtimeRoles.filter(row=>row.kind!=='host'),
    v=>v[3].runtimeRoles=v[3].runtimeRoles.filter(row=>row.kind!=='core')]) {
    const value=structuredClone(rows);change(value);assert.throws(()=>assertLinuxStages(value,context));
  }
});
