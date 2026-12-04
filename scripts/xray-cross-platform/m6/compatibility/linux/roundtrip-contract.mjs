/** Pure Linux admission/stage requirements; no launch, file mutation or grant. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { createHash } from 'node:crypto';
import { ROUNDTRIP, requireNativeContext } from '../posix/contract.mjs';
import { assertRequest, preservedState } from '../posix/roundtrip-contract.mjs';
import { assertFutureSession } from './contract.mjs';

export const CONTRACT = Object.freeze(JSON.parse(readFileSync(new URL('./roundtrip-contract.json', import.meta.url), 'utf8')));
export const STAGES = CONTRACT.stages;
assert.deepEqual(STAGES.map(row => [row.name, row.role, row.xraySupported]), ROUNDTRIP.map(row => [row.name, row.role, row.xraySupported]));
const checksum = value => createHash('sha256').update(value).digest('hex');
const sha = value => assert.match(value, /^[0-9a-f]{64}$/);
const task = value => assert.match(value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

export function exactLinuxPath(value) {
  assert.equal(typeof value, 'string'); assert.ok(value.startsWith('/') && !/[\\"\r\n\0*?\[\]{}]/.test(value));
  assert.ok(value.split('/').slice(1).every(part => part && part !== '.' && part !== '..'));
  return value;
}

export function admission(input) {
  const { native, environment, session, workspace, prepared, baseline, candidate, candidateInspection, unpacked, appimage, hashes } = input;
  const wanted = requireNativeContext({ ...native, environment });
  assert.equal(wanted.platform, 'linux'); assert.equal(environment.GITHUB_JOB, 'linux-product');
  assert.equal(environment.GITHUB_REPOSITORY, 'ice-juice/MultiZen_i18n');
  for (const name of ['GH_TOKEN','GITHUB_TOKEN','XRAY_ENGINE_GITHUB_TOKEN']) assert.ok(!environment[name], 'NO_TOKEN_IN_ROUNDTRIP');
  assert.ok(Number.isInteger(native.uid) && native.uid > 0 && native.uid === native.euid);
  assert.equal(typeof environment.HOME, 'string'); assert.ok(environment.HOME); task(input.taskRunId);
  assert.deepEqual(Object.keys(hashes).sort(), ['appimage','baseline','candidate','prepared','session','unpacked']);
  for (const value of Object.values(hashes)) sha(value);
  for (const [name, value] of [['sourceCommit',environment.GITHUB_SHA],['platformKey',native.target],['runId',environment.GITHUB_RUN_ID],['runAttempt',environment.GITHUB_RUN_ATTEMPT]]) {
    assert.equal(prepared[name], value); assert.equal(baseline[name], value); assert.equal(unpacked[name], value); assert.equal(appimage[name], value);
  }
  assert.equal(prepared.status, 'PASS_M5_PREPARED_RUNTIME');
  const continuity = assertFutureSession(session, environment, hashes.prepared, workspace);
  assert.equal(baseline.kind, 'M6_GENUINE_LINUX_BASELINE_SOURCE_BUILD'); assert.equal(baseline.status, 'PASS_GENUINE_LINUX_BASELINE_PACKAGE');
  assert.equal(baseline.baselineSourceCommit, CONTRACT.baselineSourceCommit); assert.equal(baseline.verificationSourceCommit, environment.GITHUB_SHA);
  assert.equal(baseline.m5PreparedRuntimeSha256, hashes.prepared); assert.equal(baseline.sourceCodeChanged, false);
  assert.equal(baseline.verificationCheckoutUnchanged, true); assert.equal(baseline.baselineApplicationBuilt, true); assert.equal(baseline.helperConfigured, true);
  assert.equal(baseline.package.xrayNativeAssetsPresent, false); assert.equal(baseline.applicationLaunched, false);
  assert.equal(baseline.compatibilityResult, 'NOT_EXECUTED'); assert.equal(baseline.sessionBound, false);
  assert.equal(baseline.package.platformKey, native.target); assert.equal(baseline.package.helperSha256, prepared.privateInputs.helper.sha256);
  assert.equal(baseline.package.executableSha256, prepared.privateInputs.electronSha256);
  assert.equal(candidate.executableSha256, prepared.privateInputs.electronSha256);
  assert.deepEqual({ ...baseline.embeddedRuntime, node: undefined }, { electron:'33.4.11',node:undefined,abi:'130',platform:'linux',arch:wanted.arch,sqliteNativeLoaded:true });
  const owned = baseline.staging, marker = owned.value;
  exactLinuxPath(owned.directory); assert.equal(posix.dirname(owned.directory), exactLinuxPath(environment.RUNNER_TEMP));
  assert.match(posix.basename(owned.directory), /^m6-linux-a-[A-Za-z0-9_-]+$/); assert.equal(owned.marker, posix.join(owned.directory, 'owner.json'));
  assert.equal(marker.kind, 'M6_PRIVATE_LINUX_BASELINE'); task(marker.nonce);
  assert.equal(marker.baselineSourceCommit, CONTRACT.baselineSourceCommit); assert.equal(marker.verificationSourceCommit, environment.GITHUB_SHA);
  assert.equal(marker.runId, environment.GITHUB_RUN_ID); assert.equal(marker.runAttempt, environment.GITHUB_RUN_ATTEMPT); assert.equal(marker.target, native.target);
  const source = posix.join(owned.directory, 'source'); assert.equal(marker.sourceDirectory, source);
  const directoryName = wanted.arch === 'x64' ? 'linux-unpacked' : 'linux-arm64-unpacked';
  const a = posix.join(source, 'apps/desktop/release/m6-native-a', directoryName, '@multizendesktop');
  assert.equal(baseline.executable, a); assert.equal(baseline.packageDirectory, posix.dirname(a));
  assert.equal(candidate.sourceCommit, environment.GITHUB_SHA); assert.equal(candidate.platformKey, native.target);
  const relativeB = `apps/desktop/release/xray-product-ci/product-ci-${environment.GITHUB_RUN_ID}-${environment.GITHUB_RUN_ATTEMPT}/${native.target}/${directoryName}/@multizendesktop`;
  assert.equal(candidate.executable, relativeB); const b = exactLinuxPath(posix.join(workspace, relativeB));
  for (const name of ['executableSha256','appAsarSha256','runtimeManifestSha256','coreSha256','hostSha256','packagedSqliteSha256']) {
    sha(candidate[name]); assert.equal(candidateInspection[name], candidate[name]);
  }
  sha(candidateInspection.mainSha256); sha(baseline.package.mainSha256);
  assert.notEqual(baseline.package.appAsarSha256, candidate.appAsarSha256); assert.notEqual(baseline.package.mainSha256, candidateInspection.mainSha256);
  assert.equal(unpacked.status, 'PASS_LINUX_UNPACKED_PRODUCT'); assert.ok(unpacked.checks.length && unpacked.checks.every(row => row.passed === true));
  assert.equal(appimage.status, 'PASS_APPIMAGE_MOUNTED_DUAL_BROWSER'); assert.equal(appimage.appImageDualBrowserAcceptance, true);
  assert.equal(appimage.candidateSha256, hashes.candidate);
  assert.equal(appimage.sessionId, session.sessionId); assert.deepEqual(appimage.cleanupErrors, []);
  for (const name of ['harnessCleanup','productCleanup','mountCleanup']) assert.equal(appimage[name].confirmed, true);
  assert.equal(appimage.mountCleanup.forcedUnmount, false); assert.ok(!appimage.productCleanup.forced);
  assert.equal(appimage.sourcePackageUnchanged, true);
  return { status:'PASS_LINUX_ROUNDTRIP_METADATA_BINDING', nativeAcceptance:false, taskRunId:input.taskRunId,
    sourceCommit:environment.GITHUB_SHA, platformKey:native.target, runId:environment.GITHUB_RUN_ID, runAttempt:environment.GITHUB_RUN_ATTEMPT,
    session:continuity, account:{ uid:native.uid,euid:native.euid,homeSha256:checksum(environment.HOME) },
    bindings:{ baseline:{ executable:a,receiptSha256:hashes.baseline },candidate:{ executable:b,receiptSha256:hashes.candidate } },
    packages:{ baseline:structuredClone(baseline.package),candidate:structuredClone(candidateInspection) },
    scope:'Metadata continuity only; native file/marker/process observations must independently precede any launch or policy grant.' };
}

export function assertLinuxStages(stages, context) {
  assert.deepEqual(stages.map(row => row.name), STAGES.map(row => row.name));
  assert.deepEqual(stages.map(row => row.packageRole), STAGES.map(row => row.role));
  assert.deepEqual(stages[0].package, stages[2].package); assert.deepEqual(stages[1].package, stages[3].package);
  assert.notEqual(stages[0].package.appAsarSha256, stages[1].package.appAsarSha256);
  assert.notEqual(stages[0].package.mainSha256, stages[1].package.mainSha256);
  const first=stages[0],configured=stages[1],peers=new Set();
  assert.deepEqual(first.savedState.stable.nodes,configured.savedState.stable.nodes);
  assert.deepEqual(first.savedState.stable.proxies,configured.savedState.stable.proxies);
  assert.deepEqual(first.savedState.stable.instances.map(row=>({...row,enabled:false})),configured.savedState.stable.instances.map(row=>({...row,enabled:false})));
  for (const [index,row] of stages.entries()) {
    assert.equal(row.result,'PASS_LINUX_APPLICATION_STAGE'); assert.equal(row.packageUnchanged,true);
    assert.deepEqual(row.package,context.packages[row.packageRole],'STAGE_PACKAGE_DIFFERS_FROM_ADMISSION');
    assert.deepEqual(row.account,first.account); assert.deepEqual(row.session,context.session);
    assert.equal(row.account.uid,context.account.uid);assert.equal(row.account.euid,context.account.euid);assert.equal(row.account.homeSha256,context.account.homeSha256);
    assert.equal(row.isolation.userData,first.isolation.userData);assert.equal(row.isolation.userDataVerified,true);
    assert.equal(row.isolation.sessionDataVerified,true);assert.equal(row.isolation.userProfilesReused,false);
    assert.deepEqual(row.runtime,{electron:'33.4.11',modules:'130'});
    assert.equal(row.storage.platform,'linux');assert.equal(row.storage.available,true);assert.equal(typeof row.storage.backend,'string');
    assert.ok(!['basic_text','unknown',''].includes(row.storage.backend));assert.equal(row.storage.backend,first.storage.backend);
    assert.equal(row.preflight.ok,STAGES[index].xraySupported);
    if (!STAGES[index].xraySupported) {
      assert.equal(row.preflight.errorCode,'XRAY_PLATFORM_UNSUPPORTED');assert.equal(row.unsupportedEnable.errorCode,'XRAY_PLATFORM_UNSUPPORTED');assert.equal(row.unsupportedEnable.ok,false);
      assert.deepEqual(row.runtimeRoles,[]);assert.ok(row.unsupportedObservations.length>=3&&row.unsupportedObservations.every(value=>value.runtimeRoles.length===0));
    } else {
      // Linux uses the native parent-death mechanism; guardian is a Mac role.
      assert.ok(['host','core'].every(kind=>row.runtimeRoles.some(actor=>actor.kind===kind)));assert.ok(row.generation);
    }
    assert.deepEqual(row.requests.map(value=>value.kind),STAGES[index].routes);
    for (const request of row.requests) assertRequest(request,STAGES[index].xraySupported);
    assert.equal(row.savedState.stable.nodes.length,1);assert.equal(row.savedState.stable.proxies.length,1);assert.equal(row.savedState.stable.instances.length,2);
    assert.equal(row.savedState.stable.instances.filter(value=>value.enabled).length,index===0?0:1);
    assert.equal(row.savedState.stable.profiles.length,index===0?1:4);
    for (const name of ['ipc-xray.saveNode','ipc-network.create']) assert.equal(row.steps.filter(value=>value.name===name).length,index===0?1:0);
    if(index>=2)assert.deepEqual(row.savedState,configured.savedState,'ENABLED_INTENT_OR_REFERENCES_CHANGED');
    assert.equal(row.credentialReadbackAbsent,true);assert.equal(row.applicationCleanup.confirmed,true);assert.ok(!row.applicationCleanup.forced);
    assert.equal(row.runtimeCleanup.confirmed,true);assert.ok(!row.runtimeCleanup.forced);assert.equal(row.allApplicationActorsStopped.confirmed,true);
    assert.deepEqual(row.pageErrors,[]);assert.deepEqual(row.cleanupErrors,[]);
    assert.equal(row.ciphertext.status,'PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT');assert.equal(row.ciphertext.databaseUnchangedDuringRead,true);
    assert.equal(row.ciphertext.decryptionExecuted,false);assert.deepEqual(row.ciphertext.credentials,first.ciphertext.credentials);
    assert.equal(row.independentAfter.roles.length,1);const peer=row.independentAfter.roles[0];assert.equal(peer.observation.status,'same-running');
    assert.equal(row.independentAfter.sentinel.payloadBytes,1024);peers.add(peer.pid+':'+peer.start);
  }
  assert.equal(peers.size,1);assert.notEqual(configured.generation,stages[3].generation);
  return {stageCount:4,authenticatedRequestCount:10,unsupportedRouteRefusals:3,browserEngineUpgradeAccepted:false,uiRendererSandboxAccepted:false};
}

export { preservedState };
