import assert from 'node:assert/strict';
import {assertPreservedFixture} from '../compatibility/disabled/runtime-contract.mjs';
export const STAGES=['A-create','B-upgrade','A-rollback','B-restored'];
export function validateInstalledCycle(report){
  assert.equal(report.kind,'M6_WINDOWS_INSTALLED_SEMVER_ROUNDTRIP');assert.equal(report.platformKey,'win32-x64');
  assert.equal(report.result,'PASS_WINDOWS_MANUAL_NSIS_SEMVER_ROUNDTRIP');
  assert.deepEqual(report.stages.map(row=>row.name),STAGES);assert.deepEqual(report.installations.map(row=>row.stage),STAGES);
  assert.deepEqual(report.stages.map(row=>row.packageRole),['baseline','candidate','baseline','candidate']);
  const version=report.inputs.candidate.package.version;assert.match(version,/^[0-9]+\.[0-9]+\.[0-9]+$/);
  const [major,minor,patch]=version.split('.').map(Number);assert.ok(major>0||minor>4||(minor===4&&patch>6));
  const versions=['0.4.6',version,'0.4.6',version];
  assert.deepEqual(report.stages.map(row=>row.package.version),versions);
  assert.deepEqual(report.stages[0].package,report.stages[2].package);assert.deepEqual(report.stages[1].package,report.stages[3].package);
  assert.notEqual(report.stages[0].package.mainSha256,report.stages[1].package.mainSha256);
  assert.notEqual(report.stages[0].package.appAsarSha256,report.stages[1].package.appAsarSha256);
  assert.equal(report.inputs.baseline.provenance.sourceCommit,'6ff86bcc19811531477c9e3edd3fbfb38cb40ca69e7bfe8b93ae56d6250a06ee');
  assert.equal(report.inputs.candidate.provenance.sourceCommit,report.sourceCommit);
  assert.notEqual(report.inputs.baseline.provenance.sourceCommit,report.sourceCommit);
  assert.notEqual(report.installations[0].installer.sha256,report.installations[1].installer.sha256);
  assert.deepEqual(report.installations[0].installer,report.installations[2].installer);assert.deepEqual(report.installations[1].installer,report.installations[3].installer);
  assert.equal(report.automaticUpdateExecuted,false);assert.equal(report.otherPlatformsAccepted,false);
  assert.equal(report.dataReusedWithoutReset,true);assert.equal(report.databaseEditedByHarness,false);
  assert.equal(report.admission.protectionModifiedByHarness,false);
  const first=report.stages[0],generations=new Set();
  assertPreservedFixture(first.savedState,report.fixtureIds);
  for(const [index,stage]of report.stages.entries()){
    const install=report.installations[index];assert.equal(install.status,'PASS_REAL_NSIS_TRANSITION');
    assert.equal(install.toVersion,stage.package.version);assert.equal(install.protectionModifiedByHarness,false);
    assert.equal(install.process.exitCode,0);assert.equal(install.process.timedOut,false);assert.equal(install.process.cleanupConfirmed,true);
    assert.equal(stage.result,'PASS_APPLICATION_STAGE');assert.deepEqual(stage.savedState,first.savedState);
    assert.equal(stage.isolation.userData,first.isolation.userData);assert.equal(stage.isolation.userDataVerified,true);assert.equal(stage.isolation.sessionDataVerified,true);
    assert.equal(stage.isolation.applicationExecutable,first.isolation.applicationExecutable);assert.equal(stage.isolation.userProfilesReused,false);
    assert.deepEqual(stage.runtime,{electron:'33.4.11',modules:'130'});assert.equal(stage.storageAvailable,true);
    assert.deepEqual(stage.account,report.admission.account);assert.equal(stage.applicationSidSha256,report.admission.account.sidSha256);
    assert.equal(stage.preflight.integrity,true);assert.equal(stage.preflight.storage,true);assert.equal(stage.credentialReadbackAbsent,true);assert.equal(stage.packageUnchanged,true);
    assert.ok(stage.generation);generations.add(stage.generation);
    assert.equal(stage.applicationCleanup.confirmed,true);assert.notEqual(stage.applicationCleanup.forced,true);assert.equal(stage.runtimeCleanup.confirmed,true);
    assert.deepEqual(stage.cleanupErrors,[]);assert.deepEqual(stage.pageErrors,[]);
    assert.deepEqual(stage.requests.map(row=>row.kind),['xray','chain','app','ordinary']);
    for(const row of stage.requests){assert.equal(row.geoIp,'192.0.2.44');assert.ok(row.controlledGeoHits>0);
      assert.equal(row.xrayPeerRequests>0,row.kind!=='ordinary');assert.equal(row.authenticatedExitRequests>0,['chain','ordinary'].includes(row.kind));}
    assert.equal(stage.ciphertext.status,'PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT');assert.equal(stage.ciphertext.databaseUnchangedDuringRead,true);
    assert.equal(stage.ciphertext.decryptionExecuted,false);assert.equal(stage.ciphertext.credentials.length,2);assert.deepEqual(stage.ciphertext.credentials,first.ciphertext.credentials);
    for(const witness of [stage.independentBefore,stage.independentAfter]){assert.equal(witness.roles.length,1);assert.equal(witness.roles[0].observation.status,'same-running');
      assert.equal(witness.roles[0].pid,report.fixtureProcesses[0].pid);assert.equal(witness.roles[0].start,first.independentBefore.roles[0].start);assert.equal(witness.sentinel.payloadBytes,1024);}
  }
  assert.equal(generations.size,4);assert.equal(report.fixtureProcesses.length,1);assert.equal(report.fixtureProcesses[0].stopped,true);
  assert.equal(report.fixtureReclamation.confirmed,true);assert.equal(report.fixtureReclamation.roles[0].portBindable,true);assert.deepEqual(report.cleanupErrors,[]);
  assert.equal(report.installationFinal.status,'PASS_WINDOWS_NSIS_INSTALLER_BYTES_RESTORED');assert.equal(report.installationFinal.originalBRestored,true);
  return {status:'PASS_WINDOWS_MANUAL_NSIS_SEMVER_ROUNDTRIP',platformKey:'win32-x64',method:'NSIS_PER_USER_MANUAL',versions,
    realInstallerTransitions:4,realAuthenticatedRequests:16,originalBRestored:true,automaticUpdateExecuted:false,
    otherPlatformsAccepted:false,minimumOsValidationComplete:false,publicationAuthorized:false};
}
