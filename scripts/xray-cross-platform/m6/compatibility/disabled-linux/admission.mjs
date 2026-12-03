/** Pure same-session B/D package admission after complete M5 and ABAB cleanup. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {posix} from 'node:path';
import {requireNativeContext} from '../posix/contract.mjs';
import {assertFutureSession} from '../linux/contract.mjs';
import {exactLinuxPath} from '../linux/roundtrip-contract.mjs';
import {hashBytes} from '../posix/mac-package.mjs';
import {compareAdmittedPackages} from './package-contract.mjs';
export const CONTRACT=JSON.parse(readFileSync(new URL('./contract.json',import.meta.url),'utf8'));

export function admission(input) {
  const {native,environment,workspace,taskRunId,prepared,session,candidate,unpacked,appimage,preparation,ababGate,ababController,ababRaw,hashes,packages}=input;
  const wanted=requireNativeContext({...native,environment});assert.equal(wanted.platform,'linux');assert.equal(environment.GITHUB_JOB,'linux-product');
  assert.equal(environment.GITHUB_REPOSITORY,'ice-juice/MultiZen_i18n');assert.ok(Number.isInteger(native.uid)&&native.uid>0&&native.uid===native.euid);
  assert.match(taskRunId,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  for(const name of ['GH_TOKEN','GITHUB_TOKEN','XRAY_ENGINE_GITHUB_TOKEN'])assert.ok(!environment[name]);
  assert.deepEqual(Object.keys(hashes).sort(),['ababController','ababGate','ababRaw','appimage','candidate','preparation','prepared','session','unpacked']);
  for(const value of Object.values(hashes))assert.match(value,/^[a-f0-9]{64}$/);
  for(const row of [prepared,unpacked,appimage,preparation,ababGate,ababController,ababRaw]) {
    assert.equal(row.sourceCommit,environment.GITHUB_SHA);assert.equal(row.platformKey,native.target);
    assert.equal(row.runId,environment.GITHUB_RUN_ID);assert.equal(row.runAttempt,environment.GITHUB_RUN_ATTEMPT);
  }
  assert.equal(prepared.status,'PASS_M5_PREPARED_RUNTIME');const continuity=assertFutureSession(session,environment,hashes.prepared,workspace);
  assert.equal(unpacked.status,'PASS_LINUX_UNPACKED_PRODUCT');assert.ok(unpacked.checks.length&&unpacked.checks.every(row=>row.passed===true));
  assert.equal(appimage.status,'PASS_APPIMAGE_MOUNTED_DUAL_BROWSER');assert.equal(appimage.appImageDualBrowserAcceptance,true);
  assert.equal(appimage.candidateSha256,hashes.candidate);assert.deepEqual(appimage.cleanupErrors,[]);
  for(const key of ['harnessCleanup','productCleanup','mountCleanup'])assert.equal(appimage[key].confirmed,true);
  assert.equal(appimage.mountCleanup.forcedUnmount,false);assert.ok(!appimage.productCleanup.forced);assert.equal(appimage.sourcePackageUnchanged,true);
  assert.equal(ababGate.kind,'M6_LINUX_SAME_SESSION_ROUNDTRIP_GATE');assert.equal(ababGate.status,'PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP');
  assert.equal(ababGate.roundtripSha256,hashes.ababRaw);assert.equal(ababGate.controllerSha256,hashes.ababController);
  assert.ok(ababGate.checks.length&&ababGate.checks.every(row=>row.passed===true));assert.deepEqual(ababGate.cleanupErrors,[]);
  assert.equal(ababController.status,'PASS_M6_LINUX_CONTROLLER');assert.deepEqual(ababController.cleanupErrors,[]);
  for(const key of ['harnessStopped','fixtureCleanupConfirmed','policyCleanupConfirmed','inputsAndSourcesUnchanged'])assert.equal(ababController[key],true);
  assert.equal(ababController.harnessExitCode,0);assert.ok(!ababController.forcedHarnessCleanup&&!ababController.forcedActorCleanup);
  assert.equal(ababController.actorOrder.status,'PASS_LOGICAL_ACTOR_LEASE_ORDER');assert.equal(ababController.actorOrder.completed.length,4);assert.equal(ababController.actorOrder.current,null);
  assert.equal(ababRaw.result,'PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP');assert.equal(ababRaw.stages.length,4);
  assert.ok(ababRaw.stages.every(row=>row.result==='PASS_LINUX_APPLICATION_STAGE'&&row.leaseReleaseStatus==='CONFIRMED'&&row.leaseCleanup.confirmed===true));
  for(const row of [appimage,ababGate,ababController,ababRaw])assert.equal(row.sessionId,session.sessionId);
  assert.equal(preparation.kind,'M6_DECLARED_LINUX_DISABLED_PACKAGE_PREPARATION');assert.equal(preparation.status,'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION');
  assert.equal(preparation.candidateBPackage,'NOT_REQUIRED_BEFORE_M5_SESSION');assert.equal(preparation.compatibilityResult,'NOT_EXECUTED');assert.equal(preparation.runtimeResult,'NOT_EXECUTED');
  assert.equal(preparation.sessionBound,false);assert.equal(preparation.guiApplicationLaunched,false);assert.equal(preparation.m5PreparedRuntimeSha256,hashes.prepared);
  assert.deepEqual(preparation.steps.map(row=>row.name),CONTRACT.preparationSteps);assert.ok(preparation.steps.every(row=>row.status==='PASS'&&row.cleanupConfirmed===true));
  const source=preparation.source;assert.equal(source.kind,'M6_DECLARED_LINUX_DISABLED_SOURCE');assert.equal(source.status,'PASS_DECLARED_LINUX_DISABLED_SOURCE');
  assert.equal(source.baseCommit,environment.GITHUB_SHA);assert.equal(source.soleParent,source.baseCommit);assert.notEqual(source.disabledCommit,source.baseCommit);
  assert.equal(source.target,native.target);assert.equal(source.policy.path,'apps/desktop/src/main/xray/XrayReleasePolicy.ts');assert.deepEqual(source.policy.disabledPlatforms,[native.target]);
  assert.notEqual(source.policy.beforeSha256,source.policy.afterSha256);assert.match(source.disabledCommit,/^[0-9a-f]{64}$/);
  const staging=source.staging;exactLinuxPath(staging.directory);assert.equal(posix.dirname(staging.directory),environment.RUNNER_TEMP);
  assert.match(posix.basename(staging.directory),/^m6-linux-d-[A-Za-z0-9_-]+$/);assert.equal(staging.checkout,posix.join(staging.directory,'source'));
  assert.equal(staging.marker,posix.join(staging.directory,'owner.json'));
  const directoryName=wanted.arch==='x64'?'linux-unpacked':'linux-arm64-unpacked';
  const d=posix.join(staging.checkout,'apps/desktop/release/disabled-output',directoryName,'@multizendesktop');
  assert.equal(preparation.executable,d);assert.equal(preparation.packageDirectory,posix.dirname(d));
  const relativeB=`apps/desktop/release/xray-product-ci/product-ci-${environment.GITHUB_RUN_ID}-${environment.GITHUB_RUN_ATTEMPT}/${native.target}/${directoryName}/@multizendesktop`;
  assert.equal(candidate.executable,relativeB);assert.equal(candidate.sourceCommit,environment.GITHUB_SHA);assert.equal(candidate.platformKey,native.target);
  for(const key of ['executableSha256','appAsarSha256','runtimeManifestSha256','coreSha256','hostSha256','packagedSqliteSha256'])assert.equal(packages.B[key],candidate[key]);
  assert.deepEqual(packages.D,preparation.package);compareAdmittedPackages(packages.B,packages.D,source);
  for(const row of Object.values(packages)) {
    assert.equal(row.executableSha256,prepared.privateInputs.electronSha256);assert.equal(row.helperSha256,prepared.privateInputs.helper.sha256);
    assert.equal(row.helperMetadata.uid,0);assert.equal(row.helperMetadata.gid,0);assert.equal(row.helperMetadata.mode,0o4755);
  }
  return {status:'PASS_LINUX_DISABLED_METADATA_BINDING',nativeAcceptance:false,taskRunId,platformKey:native.target,sourceCommit:environment.GITHUB_SHA,
    runId:environment.GITHUB_RUN_ID,runAttempt:environment.GITHUB_RUN_ATTEMPT,disabledCommit:source.disabledCommit,session:continuity,
    account:{uid:native.uid,euid:native.euid,homeSha256:hashBytes(environment.HOME)},packages:structuredClone(packages),
    bindings:{candidate:{executable:exactLinuxPath(posix.join(workspace,relativeB)),receiptSha256:hashes.candidate},baseline:{executable:d,receiptSha256:hashes.preparation}},
    scope:'Metadata only; native file, actor, same-session traffic and exact lease cleanup remain mandatory'};
}
