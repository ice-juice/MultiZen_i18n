import assert from 'node:assert/strict';
import {validateRuntimeReport} from '../disabled/runtime-contract.mjs';
import {MAC_TARGETS} from './source-variant.mjs';

export const CRYPTO_SWITCHES=Object.freeze(['password-store','use-mock-keychain']);
export function assertMacStageSecurity(stage,expected) {
  assert.ok(MAC_TARGETS.includes(stage.package.platformKey));assert.equal(stage.nativeApplicationArchitecture,stage.package.platformKey.slice(7));
  assert.deepEqual(stage.account,expected.account,'Mac account/application identity changed');
  assert.equal(stage.account.appId,'com.multizen.desktop');assert.equal(stage.account.applicationName,'MultiZen');
  assert.ok(Number.isInteger(stage.account.uid)&&stage.account.uid>=0);assert.equal(stage.account.uid,stage.account.euid);
  assert.match(stage.account.homeSha256,/^[a-f0-9]{64}$/);
  assert.deepEqual(stage.cryptoOptions,{passwordStore:false,mockKeychain:false,runAsNode:false,preparedRuntimeOverride:false});
  assert.deepEqual(stage.storage,{available:true,platform:'darwin'});
  assert.deepEqual(stage.storageProbe,{status:'AVAILABLE',attempts:1,completed:true});
  assert.equal(stage.steps.filter(row=>row.name==='safeStorage-availability').length,1,'Exactly one bounded crypto probe is required');
  const identity=stage.steps.findIndex(row=>row.name==='identity-account-options'),crypto=stage.steps.findIndex(row=>row.name==='safeStorage-availability');
  assert.ok(identity>=0&&crypto>identity,'Non-crypto identity must be recorded before probing Keychain availability');
  assert.equal(stage.allApplicationActorsStopped.confirmed,true);assert.notEqual(stage.runtimeCleanup.forced,true);
  if(stage.packageRole==='B')assert.ok(stage.runtimeRoles.some(row=>row.kind==='guardian'),'Mac B guardian identity is required');
}
export function validateMacRuntimeReport(report) {
  const generic=validateRuntimeReport(report);assert.ok(MAC_TARGETS.includes(report.platformKey));
  assert.equal(report.developerIdTrusted,false);assert.equal(report.notarizationTested,false);assert.equal(report.installerSemverUpgradeTested,false);
  const expected=report.stages[0];
  const peer=report.fixtureProcesses[0];assert.ok(Number.isInteger(peer.port)&&peer.port>0);
  assert.equal(report.fixtureReclamation.roles[0].port,peer.port);assert.equal(report.fixtureReclamation.roles[0].portBindable,true);
  for(const stage of report.stages) {
    assert.equal(stage.package.platformKey,report.platformKey);assertMacStageSecurity(stage,expected);
    assert.deepEqual(stage.signatureBefore,stage.signatureAfter);assert.equal(stage.signatureAfter.status,'PASS_MAC_ADHOC_SIGNATURE');
    assert.equal(stage.independentBefore.roles[0].port,peer.port);assert.equal(stage.independentAfter.roles[0].port,peer.port);
  }
  assert.equal(report.cryptoBackendChanged,false);assert.equal(report.keychainOrAclModified,false);
  return {...generic,status:'PASS_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP',platformKey:report.platformKey,accountPreserved:true,
    cryptoAvailabilityVerified:true,developerIdTrusted:false,notarizationTested:false};
}
