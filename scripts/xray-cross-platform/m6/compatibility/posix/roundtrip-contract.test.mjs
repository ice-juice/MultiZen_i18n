/** Synthetic stage-evidence checks; never claims actual product acceptance. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { ROUNDTRIP } from './contract.mjs';
import { preservedState, assertUnavailableInstances, assertRequest, assertFourStages, invokePublic } from './roundtrip-contract.mjs';
import { runMacRoundtrip } from './run-macos-roundtrip.mjs';

const ids = { enabledId: 'instance-1', disabledId: 'instance-2' };
function state(configured) {
  return preservedState({ nodes: [{ id: 'node-1', name: 'encrypted node', revision: 1, type: 'vless', host: '127.0.0.1', port: 123, hasAuth: true, vless: {} }],
    proxies: [{ id: 'proxy-1', name: 'authenticated proxy', revision: 1, type: 'socks5', host: '127.0.0.1', port: 124, hasAuth: true }],
    instances: [1, 2].map(number => ({ id: 'instance-' + number, name: 'instance ' + number, proxyId: 'node-1', revision: 1, enabled: configured && number === 1,
      references: configured && number === 1 ? [{ id: 'profile-xray', name: 'xray' }, { id: 'profile-chain', name: 'chain' }] : [] })),
    profiles: (configured ? ['ordinary', 'xray', 'chain', 'app'] : ['ordinary']).map(kind => ({ id: 'profile-' + kind, name: kind, engine: 'cloakbrowser', network: { version: 1, mode: kind === 'ordinary' ? 'profile' : kind } })),
    settings: { appProxyMode: configured ? 'xray' : 'direct', appXrayInstanceId: configured ? ids.enabledId : null, appProxyId: null } });
}
function stages() {
  return ROUNDTRIP.map((plan, index) => {
    const supported = plan.xraySupported;
    return { name: plan.name, packageRole: plan.role, package: { appAsarSha256: plan.role, mainSha256: plan.role }, result: 'PASS_POSIX_APPLICATION_STAGE', packageUnchanged: true,
      savedState: state(index > 0), isolation: { userData: 'owned', userDataVerified: true, sessionDataVerified: true, userProfilesReused: false },
      account: { uid: 501, euid: 501, homeSha256: 'same-owned-account' }, storage: { available: true, platform: 'darwin', status: 'OBSERVED', requestCount: 1, outcome: 'returned' }, runtime: { electron: '33.4.11', modules: '130' },
      launchArguments: { args: ['/owned/MultiZen', '--inspect=0', '--remote-debugging-port=0'] }, runtimeStorageSwitches: { mockKeychain: false, passwordStorePresent: false, passwordStoreValue: '' },
      preflight: supported ? { ok: true } : { ok: false, errorCode: 'XRAY_PLATFORM_UNSUPPORTED' },
      unsupportedEnable: supported ? undefined : { ok: false, errorCode: 'XRAY_PLATFORM_UNSUPPORTED' },
      unsupportedObservations: supported ? [] : Array.from({ length: 3 }, () => ({ runtimeRoles: [] })),
      runtimeRoles: supported ? ['host', 'core', 'guardian'].map(kind => ({ kind })) : [], generation: supported ? 'generation-' + index : undefined,
      requests: (index === 0 ? ['ordinary'] : ['xray', 'chain', 'app', 'ordinary']).map(kind => supported || kind === 'ordinary'
        ? { kind, ok: true, geoIp: '192.0.2.44', stale: false, controlledGeoHits: 1, xrayPeerRequests: kind === 'ordinary' ? 0 : 1, authenticatedExitRequests: ['ordinary', 'chain'].includes(kind) ? 1 : 0 }
        : { kind, ok: false, errorCode: 'XRAY_NOT_READY', controlledGeoHits: 0, xrayPeerRequests: 0, authenticatedExitRequests: 0, postRejectionObservationMs: 250 }),
      applicationCleanup: { confirmed: true }, runtimeCleanup: { confirmed: true }, allApplicationActorsStopped: { confirmed: true }, cleanupErrors: [], pageErrors: [], credentialReadbackAbsent: true,
      ciphertext: { status: 'PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT', databaseUnchangedDuringRead: true, credentials: [{ id: 'node-1', ciphertextSha256: 'same-node' }, { id: 'proxy-1', ciphertextSha256: 'same-proxy' }] },
      independentAfter: { roles: [{ pid: 333, start: '1234567', observation: { status: 'same-running' } }], sentinel: { payloadBytes: 1024 } },
      steps: index === 0 ? [{ name: 'ipc-xray.saveNode' }, { name: 'ipc-network.create' }] : [] };
  });
}
test('complete A-B-A-B allows unsupported A while preserving B intent and references', () => { assertFourStages(stages()); });
test('same credential digest cannot substitute for traffic, rejection, cleanup or stable references', () => {
  for (const change of [v => { v[2].savedState.stable.instances[0].enabled = false; }, v => { v[2].savedState.references[0].references = []; },
    v => { v[2].requests[0].controlledGeoHits = 1; }, v => { v[2].requests[0].errorCode = 'PROXY_TEST_FAILED'; }, v => { v[2].requests.at(-1).authenticatedExitRequests = 0; },
    v => { v[3].requests[0].xrayPeerRequests = 0; }, v => { v[3].generation = v[1].generation; }, v => { v[3].applicationCleanup.forced = true; },
    v => { v[1].allApplicationActorsStopped.confirmed = false; }, v => { v[2].runtimeRoles.push({ kind: 'host' }); },
    v => { v[2].unsupportedObservations[0].runtimeRoles.push({ kind: 'core' }); }, v => { v[1].storage.available = false; }, v => { v[2].account.uid = 502; },
    v => { v[3].independentAfter.roles[0].start = 'different'; }, v => { v[3].steps.push({ name: 'ipc-xray.saveNode' }); },
    v => { v[0].storage.status = 'TIMED_OUT'; }, v => { v[1].storage.requestCount = 2; }, v => { v[2].runtimeStorageSwitches.mockKeychain = true; },
    v => { v[3].ciphertext.credentials[0].ciphertextSha256 = 'unexpected-rewrite-in-no-edit-scenario'; }]) {
    const value = stages(); change(value); assert.throws(() => assertFourStages(value));
  }
});
test('old POSIX stopped instances retain enabled intent only in the rollback stage', () => {
  const values = [{ id: ids.enabledId, enabled: false, status: 'stopped' }, { id: ids.disabledId, enabled: false, status: 'stopped' }];
  assertUnavailableInstances(values, ids, false); values[0].enabled = true; assertUnavailableInstances(values, ids, true);
  assert.throws(() => assertUnavailableInstances(values, ids, false));
  for (const key of ['pid', 'port', 'generation']) { const altered = structuredClone(values); altered[0][key] = key === 'generation' ? 'unexpected' : 444; assert.throws(() => assertUnavailableInstances(altered, ids, true)); }
});
test('fail-closed route observations reject an ordinary control failure or hidden upstream attempt', () => {
  const good = { kind: 'chain', ok: false, errorCode: 'XRAY_NOT_READY', controlledGeoHits: 0, xrayPeerRequests: 0, authenticatedExitRequests: 0, postRejectionObservationMs: 250 };
  assertRequest(good, false);
  for (const patch of [{ xrayPeerRequests: 1 }, { authenticatedExitRequests: 1 }, { ok: true }, { kind: 'ordinary' }, { postRejectionObservationMs: 0 }]) assert.throws(() => assertRequest({ ...good, ...patch }, false));
});
test('actual runner refuses a non-hosted context before creating evidence or launching anything', async () => {
  const prior = process.env.GITHUB_ACTIONS, output = fileURLToPath(new URL('.refused-' + randomUUID() + '.json', import.meta.url));
  process.env.GITHUB_ACTIONS = 'false';
  try { await assert.rejects(runMacRoundtrip(output)); await assert.rejects(access(output), { code: 'ENOENT' }); }
  finally { if (prior === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = prior; }
});
test('public bridge dispatcher uses existing exposed methods and returns rejection metadata', async () => {
  const original = globalThis.window;
  globalThis.window = { multizen: { xray: { preflight: () => { throw Error('MULTIZEN_UI_ERROR:{"errorCode":"XRAY_PLATFORM_UNSUPPORTED"}'); }, nodes: () => [{ id: 'node' }] } } };
  try {
    assert.deepEqual(await invokePublic({ method: 'xray.nodes', args: [] }), { ok: true, value: [{ id: 'node' }] });
    assert.equal((await invokePublic({ method: 'xray.preflight', args: [] })).ok, false);
    await assert.rejects(invokePublic({ method: 'private.decrypt', args: [] }), /PUBLIC_ROUNDTRIP_METHOD_REFUSED/);
  } finally { if (original === undefined) delete globalThis.window; else globalThis.window = original; }
});
