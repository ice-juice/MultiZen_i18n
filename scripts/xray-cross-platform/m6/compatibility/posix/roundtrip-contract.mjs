/** Observable POSIX four-stage requirements, independent of process launching. */
import assert from 'node:assert/strict';
import { stableState } from '../inputs.mjs';
import { ROUNDTRIP } from './contract.mjs';
import { assertRealStorageLaunch } from './mac-storage-diagnostics.mjs';

export const PUBLIC_METHODS = ['xray.nodes', 'xray.list', 'network.list', 'profiles.list', 'settings.get', 'xray.preflight',
  'xray.parse', 'xray.saveNode', 'xray.create', 'xray.action', 'network.create', 'profiles.create', 'settings.update', 'network.testSaved'];

/** Executed as-is in the existing renderer bridge; no private handler replacement. */
export async function invokePublic({ method, args }) {
  const allowed = ['xray.nodes', 'xray.list', 'network.list', 'profiles.list', 'settings.get', 'xray.preflight',
    'xray.parse', 'xray.saveNode', 'xray.create', 'xray.action', 'network.create', 'profiles.create', 'settings.update', 'network.testSaved'];
  if (!allowed.includes(method)) throw Error('PUBLIC_ROUNDTRIP_METHOD_REFUSED');
  const [domain, action] = method.split('.');
  try { return { ok: true, value: await window.multizen[domain][action](...args) }; }
  catch (error) { return { ok: false, message: String(error.message) }; }
}

export function preservedState(state) {
  return { stable: stableState(state), references: state.instances.map(value => ({ id: value.id,
    references: (value.references ?? []).map(({ id, name }) => ({ id, name })).sort((a, b) => a.id.localeCompare(b.id)) })).sort((a, b) => a.id.localeCompare(b.id)) };
}
export function assertUnavailableInstances(instances, ids, rollback) {
  assert.equal(instances.length, 2);
  for (const value of instances) {
    assert.ok([ids.enabledId, ids.disabledId].includes(value.id));
    assert.equal(value.enabled, rollback && value.id === ids.enabledId);
    assert.ok(!value.pid && !value.port && !value.generation && ['stopped', 'failed'].includes(value.status), 'OLD_POSIX_MUST_NOT_OWN_A_RUNTIME');
  }
}
export function assertRequest(row, supported) {
  if (supported || row.kind === 'ordinary') {
    assert.equal(row.ok, true); assert.equal(row.geoIp, '192.0.2.44'); assert.equal(row.stale, false); assert.ok(row.controlledGeoHits > 0);
    assert.equal(row.xrayPeerRequests > 0, row.kind !== 'ordinary');
    assert.equal(row.authenticatedExitRequests > 0, ['ordinary', 'chain'].includes(row.kind));
  } else {
    assert.equal(row.ok, false); assert.equal(row.errorCode, 'XRAY_NOT_READY');
    assert.ok(row.postRejectionObservationMs >= 250, 'REJECTION_OBSERVATION_WINDOW_REQUIRED');
    assert.equal(row.controlledGeoHits, 0); assert.equal(row.xrayPeerRequests, 0); assert.equal(row.authenticatedExitRequests, 0);
  }
}
export function assertFourStages(stages) {
  assert.deepEqual(stages.map(row => row.name), ROUNDTRIP.map(row => row.name));
  assert.deepEqual(stages.map(row => row.packageRole), ['baseline', 'candidate', 'baseline', 'candidate']);
  assert.deepEqual(stages[0].package, stages[2].package); assert.deepEqual(stages[1].package, stages[3].package);
  assert.notEqual(stages[0].package.appAsarSha256, stages[1].package.appAsarSha256); assert.notEqual(stages[0].package.mainSha256, stages[1].package.mainSha256);
  const first = stages[0], configured = stages[1];
  assert.deepEqual(first.savedState.stable.nodes, configured.savedState.stable.nodes); assert.deepEqual(first.savedState.stable.proxies, configured.savedState.stable.proxies);
  assert.deepEqual(first.savedState.stable.instances.map(row => ({ ...row, enabled: false })), configured.savedState.stable.instances.map(row => ({ ...row, enabled: false })));
  assert.equal(first.savedState.stable.profiles.length, 1); assert.deepEqual(first.savedState.stable.profiles[0], configured.savedState.stable.profiles.find(row => row.id === first.savedState.stable.profiles[0].id));
  assert.equal(configured.savedState.stable.profiles.length, 4);
  const peerIdentities = new Set();
  for (let index = 0; index < stages.length; index++) {
    const value = stages[index], supported = ROUNDTRIP[index].xraySupported;
    assert.equal(value.result, 'PASS_POSIX_APPLICATION_STAGE'); assert.equal(value.packageUnchanged, true);
    assert.equal(value.isolation.userDataVerified, true); assert.equal(value.isolation.sessionDataVerified, true); assert.equal(value.isolation.userProfilesReused, false);
    assert.deepEqual(value.account, first.account); assert.equal(value.isolation.userData, first.isolation.userData);
    assert.equal(value.storage.available, true); assert.equal(value.storage.platform, 'darwin');
    assert.equal(value.storage.status, 'OBSERVED'); assert.equal(value.storage.requestCount, 1); assert.equal(value.storage.outcome, 'returned');
    assertRealStorageLaunch(value.launchArguments.args, value.runtimeStorageSwitches);
    assert.deepEqual(value.runtime, { electron: '33.4.11', modules: '130' });
    assert.equal(value.savedState.stable.nodes.length, 1); assert.equal(value.savedState.stable.proxies.length, 1); assert.equal(value.savedState.stable.instances.length, 2);
    assert.equal(value.savedState.stable.instances.filter(row => row.enabled).length, index === 0 ? 0 : 1);
    for (const method of ['xray.saveNode', 'network.create']) assert.equal(value.steps.filter(row => row.name === 'ipc-' + method).length, index === 0 ? 1 : 0, 'NO_LATER_CREDENTIAL_REPLACEMENT_CALLS');
    assert.equal(value.preflight.ok, supported);
    if (!supported) { assert.equal(value.preflight.errorCode, 'XRAY_PLATFORM_UNSUPPORTED'); assert.equal(value.unsupportedEnable.errorCode, 'XRAY_PLATFORM_UNSUPPORTED'); assert.equal(value.unsupportedEnable.ok, false);
      assert.deepEqual(value.runtimeRoles, []); assert.ok(value.unsupportedObservations.length >= 3 && value.unsupportedObservations.every(row => row.runtimeRoles.length === 0)); }
    else { assert.ok(value.runtimeRoles.some(row => row.kind === 'core') && value.runtimeRoles.some(row => row.kind === 'host') && value.runtimeRoles.some(row => row.kind === 'guardian')); assert.ok(value.generation); }
    assert.deepEqual(value.requests.map(row => row.kind), index === 0 ? ['ordinary'] : ['xray', 'chain', 'app', 'ordinary']);
    for (const row of value.requests) assertRequest(row, supported);
    if (index >= 2) assert.deepEqual(value.savedState, configured.savedState, 'ENABLED_INTENT_OR_REFERENCES_CHANGED');
    assert.equal(value.applicationCleanup.confirmed, true); assert.notEqual(value.applicationCleanup.forced, true); assert.equal(value.runtimeCleanup.confirmed, true); assert.notEqual(value.runtimeCleanup.forced, true);
    assert.equal(value.allApplicationActorsStopped.confirmed, true);
    assert.deepEqual(value.cleanupErrors, []); assert.deepEqual(value.pageErrors, []); assert.equal(value.credentialReadbackAbsent, true);
    assert.equal(value.ciphertext.status, 'PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT'); assert.equal(value.ciphertext.databaseUnchangedDuringRead, true);
    assert.deepEqual(value.ciphertext.credentials, first.ciphertext.credentials, 'THIS_NO_SECRET_EDIT_SCENARIO_REWROTE_CREDENTIAL_BYTES');
    assert.equal(value.independentAfter.roles.length, 1); assert.ok(value.independentAfter.roles.every(row => row.observation.status === 'same-running')); assert.equal(value.independentAfter.sentinel.payloadBytes, 1024);
    peerIdentities.add(value.independentAfter.roles[0].pid + ':' + value.independentAfter.roles[0].start);
  }
  assert.equal(peerIdentities.size, 1, 'INDEPENDENT_PEER_MUST_SURVIVE_ALL_STAGES');
  assert.notEqual(configured.generation, stages[3].generation, 'FINAL_B_MUST_START_A_FRESH_GENERATION');
}
