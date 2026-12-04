import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {admission,CONTRACT} from './admission.mjs';
import {fixture} from './test-fixtures.mjs';
const sha=value=>createHash('sha256').update(value).digest('hex');
function inputs(target='linux-arm64') {
  const f=fixture(target),workspace='/repo',sessionId='desktop-'+'1'.repeat(32),taskRunId='119f997f-98f3-411c-9d63-583f23cf1383',arch=target.slice(6);
  const hashes=Object.fromEntries(['candidate','prepared','session','unpacked','appimage','preparation','ababGate','ababController','ababRaw'].map(key=>[key,sha(key)]));
  const environment={GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',RUNNER_OS:'Linux',RUNNER_ARCH:arch==='arm64'?'ARM64':'X64',PRODUCT_PLATFORM:target,PRODUCT_PHASE:'m5',
    GITHUB_SHA:f.source.baseCommit,GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1',GITHUB_JOB:'linux-product',GITHUB_REPOSITORY:'ice-juice/MultiZen_i18n',
    HOME:'/home/runner',RUNNER_TEMP:'/tmp/runner',XRAY_M5_SESSION_ID:sessionId,DISPLAY:':99',DBUS_SESSION_BUS_ADDRESS:'unix:path=/owned/private-bus'};
  for(const [key,name]of [['XDG_DATA_HOME','data'],['XDG_CONFIG_HOME','config'],['XDG_CACHE_HOME','cache'],['XDG_RUNTIME_DIR','runtime']])
    environment[key]=join(workspace,'scripts/xray-cross-platform/m5/linux/.runtime',sessionId,name);
  const identity={sourceCommit:f.source.baseCommit,platformKey:target,runId:'123',runAttempt:'1'};
  const session={status:'READY_PRIVATE_DESKTOP_SESSION',sessionId,preparedProofSha256:hashes.prepared,display:environment.DISPLAY,dbusAddressSha256:sha(environment.DBUS_SESSION_BUS_ADDRESS),
    storage:{result:'PASS',safeStorage:{available:true,backend:'gnome_libsecret',roundTrip:true},nativeSqlite:{result:'PASS'},runtime:{modules:'130'}}};
  const directory='/tmp/runner/m6-linux-d-owned',checkout=directory+'/source',name=arch==='arm64'?'linux-arm64-unpacked':'linux-unpacked';
  f.source.staging={directory,checkout,marker:directory+'/owner.json'};
  const d=f.disabledPackage,b={...structuredClone(d),manifestSourceCommit:f.source.baseCommit,mainSha256:sha('b-main'),appAsarSha256:sha('b-asar')};
  const candidate={...identity,...Object.fromEntries(['executableSha256','appAsarSha256','runtimeManifestSha256','coreSha256','hostSha256','packagedSqliteSha256'].map(key=>[key,b[key]])),
    executable:'apps/desktop/release/xray-product-ci/product-ci-123-1/'+target+'/'+name+'/@multizendesktop'};
  const preparation={...identity,kind:'M6_DECLARED_LINUX_DISABLED_PACKAGE_PREPARATION',status:'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION',
    candidateBPackage:'NOT_REQUIRED_BEFORE_M5_SESSION',compatibilityResult:'NOT_EXECUTED',runtimeResult:'NOT_EXECUTED',sessionBound:false,guiApplicationLaunched:false,
    m5PreparedRuntimeSha256:hashes.prepared,source:f.source,package:d,packageDirectory:checkout+'/apps/desktop/release/disabled-output/'+name,
    executable:checkout+'/apps/desktop/release/disabled-output/'+name+'/@multizendesktop',steps:CONTRACT.preparationSteps.map(name=>({name,status:'PASS',cleanupConfirmed:true}))};
  const unpacked={...identity,status:'PASS_LINUX_UNPACKED_PRODUCT',checks:[{passed:true}]};
  const appimage={...identity,status:'PASS_APPIMAGE_MOUNTED_DUAL_BROWSER',appImageDualBrowserAcceptance:true,candidateSha256:hashes.candidate,sessionId,cleanupErrors:[],
    harnessCleanup:{confirmed:true},productCleanup:{confirmed:true},mountCleanup:{confirmed:true,forcedUnmount:false},sourcePackageUnchanged:true};
  const ababGate={...identity,sessionId,kind:'M6_LINUX_SAME_SESSION_ROUNDTRIP_GATE',status:'PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP',
    roundtripSha256:hashes.ababRaw,controllerSha256:hashes.ababController,checks:[{passed:true}],cleanupErrors:[]};
  const ababController={...identity,sessionId,status:'PASS_M6_LINUX_CONTROLLER',cleanupErrors:[],harnessStopped:true,harnessExitCode:0,fixtureCleanupConfirmed:true,
    policyCleanupConfirmed:true,inputsAndSourcesUnchanged:true,actorOrder:{status:'PASS_LOGICAL_ACTOR_LEASE_ORDER',completed:[{},{},{},{}],current:null}};
  const ababRaw={...identity,sessionId,result:'PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP',stages:Array.from({length:4},()=>({result:'PASS_LINUX_APPLICATION_STAGE',leaseReleaseStatus:'CONFIRMED',leaseCleanup:{confirmed:true}}))};
  return {native:{target,platform:'linux',arch,machine:arch==='arm64'?'aarch64':'x86_64',node:'22.23.5',uid:1001,euid:1001},environment,workspace,taskRunId,
    prepared:{...f.prepared,...identity},session,candidate,unpacked,appimage,preparation,ababGate,ababController,ababRaw,hashes,packages:{B:b,D:d}};
}
for(const target of ['linux-x64','linux-arm64'])test(target+' late admission binds actual B to separately prepared D without claiming runtime',()=>{
  const result=admission(inputs(target));assert.equal(result.status,'PASS_LINUX_DISABLED_METADATA_BINDING');assert.equal(result.nativeAcceptance,false);
  assert.match(result.bindings.baseline.executable,/\/m6-linux-d-owned\/source\//);assert.equal(result.packages.B.version,result.packages.D.version);
});
test('foreign run/session/D source, unfinished ABAB and changed original updater never admit',()=>{
  for(const edit of [v=>v.preparation.source.soleParent='foreign',v=>v.preparation.source.staging.directory='/other/m6-linux-d-owned',v=>v.preparation.runAttempt='2',
    v=>v.environment.DBUS_SESSION_BUS_ADDRESS='unix:path=/other',v=>v.environment.GITHUB_TOKEN='synthetic',v=>v.ababController.harnessExitCode=-15,
    v=>v.ababController.policyCleanupConfirmed=false,v=>v.ababRaw.stages.pop(),v=>v.ababRaw.stages[0].leaseReleaseStatus='PENDING_CONTROLLER_ACK',
    v=>v.appimage.mountCleanup.confirmed=false,v=>v.packages.D.updaterConfiguration.sha256=sha('foreign'),v=>v.candidate.executable=v.candidate.executable.replace('123-1','123-2')]) {
    const value=inputs();edit(value);assert.throws(()=>admission(value));
  }
});
