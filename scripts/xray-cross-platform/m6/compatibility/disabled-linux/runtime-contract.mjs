/** Linux native evidence extends the shared true disabled-policy business contract. */
import assert from 'node:assert/strict';
import {validateRuntimeReport} from '../disabled/runtime-contract.mjs';
import {requireMatchingConfigurations} from '../../../m4/installation/windows/updater-config.mjs';
export function validateLinuxRuntime(report,admitted) {
  requireMatchingConfigurations(report.updater);
  const result=validateRuntimeReport(report);const first=report.stages[0];
  assert.deepEqual(report.updater.B,admitted.packages.B.updaterConfiguration);assert.deepEqual(report.updater.D,admitted.packages.D.updaterConfiguration);
  assert.equal(report.sessionId,admitted.session.sessionId);assert.equal(report.sourceCommit,admitted.sourceCommit);assert.equal(report.disabledCommit,admitted.disabledCommit);
  assert.equal(report.environmentOverrideUsed,false);assert.equal(report.privateSessionClosure,'DEFERRED_TO_M5_OUTER_GATE');
  assert.equal(report.browserEnginesLaunched,false);assert.equal(report.installerSemverUpgradeTested,false);
  for(const stage of report.stages) {
    assert.deepEqual(stage.package,admitted.packages[stage.packageRole]);assert.deepEqual(stage.session,admitted.session);
    assert.deepEqual(stage.account,first.account);assert.equal(stage.account.uid,admitted.account.uid);assert.equal(stage.account.euid,admitted.account.euid);
    assert.equal(stage.account.homeSha256,admitted.account.homeSha256);assert.equal(stage.storage.platform,'linux');assert.equal(stage.storage.available,true);
    assert.equal(typeof stage.storage.backend,'string');assert.equal(stage.storage.backend,first.storage.backend);assert.ok(!['basic_text','unknown',''].includes(stage.storage.backend));
    assert.match(stage.secretServiceOwnerSha256,/^[0-9a-f]{64}$/);
    assert.equal(stage.secretServiceOwnerSha256,first.secretServiceOwnerSha256);assert.equal(stage.linuxLaunch.status,'PASS_LINUX_ELECTRON_LAUNCH');
    assert.equal(stage.leaseReleaseStatus,'CONFIRMED');assert.equal(stage.leaseCleanup.confirmed,true);
    assert.equal(stage.allApplicationActorsStopped.confirmed,true);assert.ok(!stage.runtimeCleanup.forced);
  }
  return {...result,scope:'Same ordinary Linux account/private desktop/keyring B-D-B application data acceptance; browser engines and installer semantics are separate',
    browserEnginesLaunched:false,uiRendererSandboxAccepted:false};
}
