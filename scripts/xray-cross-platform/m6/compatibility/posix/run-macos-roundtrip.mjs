/** Genuine A -> B -> A -> B; existing public IPC, peers and owned cleanup only. */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer as httpsServer } from 'node:https';
import { createServer as tcpServer, connect } from 'node:net';
import { mkdir, readFile, writeFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve, relative, sep, basename } from 'node:path';
import { machine } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { executeBounded, reserveReceipt } from '../../../../../apps/desktop/scripts/xray/build-support.mjs';
import { xrayAppPeer, ownedServer, within } from '../../../../../apps/desktop/scripts/fixtures/xray-app-peers.mjs';
import { inspectProduct, inspectProcess, captureApplicationProcesses, captureProductCores, waitProductCoresStopped,
  waitApplicationProcessesStopped, terminateApplicationProcesses, projectRoot, desktopRoot } from '../../../m4/product/support.mjs';
import { uiErrorCode } from '../../../m4/product/package-negatives.mjs';
import { packagedMetadata } from '../inputs.mjs';
import { credentialFreeChildEnvironment } from '../roundtrip-contract.mjs';
import { BASELINE, requireNativeContext, ROUNDTRIP, ordinaryGitEntry } from './contract.mjs';
import { attachKeychainFixture, FIXTURE_SOURCE_FILES } from './keychain-fixture-hooks.mjs';
import { hashFile, hashBytes, inventory, inventoryHash, inspectMacPackage, inside } from './mac-package.mjs';
import { bInputs } from './prepare-macos-baseline.mjs';
import { childEnvironment, sameIdentity, validatePreparedBuild } from './mac-baseline-ci.mjs';
import { invokePublic, preservedState, assertUnavailableInstances, assertRequest, assertFourStages } from './roundtrip-contract.mjs';
import { createStorageDiagnostics, assertRealStorageLaunch } from './mac-storage-diagnostics.mjs';

const here = dirname(fileURLToPath(import.meta.url)), portable = value => relative(projectRoot, value).split(sep).join('/');
const MAX_REPORT = 8 * 1024 * 1024;
export async function captureRoundtripCandidatePackage({candidate,expectedInputs,productEvidence,metadata,bundleInventorySha256}) {
  const measured=await bInputs(candidate);
  assert.deepEqual(measured,expectedInputs,'ROUNDTRIP_ADMITTED_B_FILES_CHANGED');
  for(const [field,value] of Object.entries(measured)) {
    // The generic product inspector omits SQLite. Preserve its independently
    // measured bytes as well as the five hashes reported by both inspectors.
    if(field!=='packagedSqliteSha256'||Object.hasOwn(productEvidence,field))
      assert.equal(productEvidence[field],value,'ROUNDTRIP_B_INSPECTION_CHANGED:'+field);
  }
  return {...productEvidence,...measured,version:metadata.metadata.version,mainSha256:metadata.mainSha256,bundleInventorySha256};
}
export async function captureRoundtripCiphertext({output,stage,database,ids,command,python=process.env.PRODUCT_PYTHON??'python3'}) {
  assert.ok(ROUNDTRIP.some(plan=>plan.name===stage),'EXACT_ROUNDTRIP_STAGE_REQUIRED');
  assert.equal(resolve(output),output);
  // The post-recovery business collector consumes originals beside roundtrip.json.
  // Write the helper's original bytes there, never reconstruct them from the report.
  const destination=join(dirname(output),stage+'-ciphertext.json');
  await command(python,['-B',join(here,'ciphertext-snapshot.py'),'--database',database,'--ids',...ids,'--output',destination],15000);
  return JSON.parse(await readFile(destination,'utf8'));
}
export async function runMacRoundtrip(output) {
  const platformKey = process.platform + '-' + process.arch;
  requireNativeContext({ target: platformKey, platform: process.platform, arch: process.arch, machine: machine(), node: process.versions.node, environment: process.env });
  assert.equal(process.platform, 'darwin'); assert.equal(process.env.GITHUB_JOB, 'product');
  assert.equal(await realpath(process.env.GITHUB_WORKSPACE), projectRoot);
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'XRAY_ENGINE_GITHUB_TOKEN']) assert.ok(!process.env[key], 'ROUNDTRIP_MUST_NOT_INHERIT_FETCH_TOKEN');
  const ctx = { platformKey, arch: process.arch, sourceCommit: process.env.GITHUB_SHA, runId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT };
  output = resolve(output); assert.ok(inside(join(here, 'evidence'), output)); await mkdir(dirname(output), { recursive: true });
  assert.equal(await realpath(dirname(output)), dirname(output)); const receipt = await reserveReceipt(output);
  const run = join(here, '.runtime/roundtrip', randomUUID()), data = join(run, 'userData');
  await mkdir(dirname(run), { recursive: true }); await mkdir(run); await mkdir(data);
  const owner = { kind: 'M6_MAC_ROUNDTRIP_OWNED_DATA', ...ctx, data };
  await writeFile(join(run, 'owner.json'), JSON.stringify(owner), { flag: 'wx' });
  const managed = [], secrets = [], fixtureRoles = [];
  const report = { schemaVersion: 1, ...ctx, result: 'RUNNING', startedAt: new Date().toISOString(), baselineSourceCommit: BASELINE,
    stages: [], fixtureProcesses: [], cleanupErrors: [], databaseEditedByHarness: false, dataResetBetweenStages: false,
    developerIdTrusted: false, notarizationTested: false, installerSemverUpgradeTested: false, browserEnginesLaunched: false,
    scope: 'Native Mac application/data A-B-A-B using public network.testSaved and controlled authenticated peers; ad-hoc application trust only, not installer or browser upgrade acceptance.',
    ciphertextScope: 'Supplementary unchanged ciphertext check only because this scenario makes no credential edits or re-encryption calls; actual product traffic remains primary.' };
  const redact = value => secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), String(value));
  let saveQueue = Promise.resolve(), observer, detailsExecutable, fixture, initialState, configuredState, a, b, sourceRefs, storageDiagnostics;
  async function ownedData() {
    assert.equal(await realpath(run), run); assert.equal(await realpath(data), data);
    assert.deepEqual(JSON.parse(await readFile(join(run, 'owner.json'), 'utf8')), owner, 'ROUNDTRIP_OWNER_CHANGED');
  }
  async function save() {
    assert.ok(Buffer.byteLength(JSON.stringify(report, null, 2)) < MAX_REPORT, 'ROUNDTRIP_REPORT_TOO_LARGE');
    saveQueue = saveQueue.then(() => receipt.write(report)); await saveQueue;
  }
  async function step(record, name, operation, timeout = 25000) {
    const entry = { name, status: 'RUNNING', timeoutMs: timeout }; (record.steps ??= []).push(entry); record.phase = name; await save();
    try { const value = await within(Promise.resolve().then(operation), timeout, 'M6_POSIX_STAGE_TIMEOUT'); entry.status = 'DONE'; return value; }
    catch (error) { entry.status = 'FAIL'; entry.error = redact(error.message); throw error; }
    finally { await save(); }
  }
  async function command(executable, args, timeout = 30000, extra = {}) {
    const result = await executeBounded(executable, args, { cwd: run, env: childEnvironment(process.env), timeout, closeGrace: 5000, maxOutputBytes: 1024 * 1024, ...extra });
    assert.ok(result.closeConfirmed && !result.timedOut && !result.overflow, 'ROUNDTRIP_COMMAND_DID_NOT_CLOSE');
    if (result.code !== 0) throw Object.assign(new Error(redact(result.stderr || 'ROUNDTRIP_COMMAND_FAILED')), { code: result.code });
    return result.stdout;
  }
  async function details(pid) {
    assert.ok(Number.isInteger(pid) && pid > 1);
    const value = JSON.parse(await command(detailsExecutable, [String(pid)], 3000)); assert.equal(value.pid, pid); return value;
  }
  async function remember(kind, pid, expectedPath, parentPid) {
    const before = await inspectProcess(observer, pid), value = await details(pid);
    assert.ok(before.start && ['same-running', 'different'].includes(before.status));
    assert.equal(await realpath(value.executable), await realpath(expectedPath)); if (parentPid !== undefined) assert.equal(value.ppid, parentPid);
    assert.equal((await inspectProcess(observer, pid, before.start)).status, 'same-running');
    return { kind, pid, start: before.start, parentPid: value.ppid, executable: value.executable };
  }
  const unique = rows => {
    const saved = new Map();
    for (const row of rows) { const key = row.pid + ':' + row.start; saved.set(key, { ...saved.get(key), ...row }); }
    return [...saved.values()];
  };
  async function observeApplication(main, product) {
    assert.equal((await inspectProcess(observer, main.pid, main.start)).status, 'same-running');
    const pending = [main.pid], rows = [], seen = new Set();
    while (pending.length) {
      const pid = pending.shift(); if (seen.has(pid)) continue; seen.add(pid); assert.ok(seen.size < 128, 'OWNED_APPLICATION_TREE_LIMIT');
      let parent;
      try { parent = await details(pid); } catch (error) { if (pid !== main.pid && [3, 4].includes(error.code)) continue; throw error; }
      if (pid === main.pid) assert.equal(await realpath(parent.executable), product.executable, 'OBSERVED_MAIN_IS_NOT_THE_BOUND_PACKAGE');
      for (const childPid of parent.children) {
        let child;
        try { child = await details(childPid); } catch (error) { if ([3, 4].includes(error.code)) continue; throw error; }
        if (child.ppid !== pid) continue;
        const path = await realpath(child.executable), host = path === observer.hostPath, core = path === observer.corePath;
        const runtime = host || core || inside(join(product.resources, 'xray'), path) || ['xray', 'xray-host', 'xray.exe', 'XrayHost.exe'].includes(basename(path));
        const kind = host ? (pid === main.pid ? 'host' : 'guardian') : core ? 'core' : runtime ? 'unexpected-runtime' : 'application-child';
        const role = await remember(kind, childPid, path, pid); rows.push(role); pending.push(childPid);
      }
    }
    assert.equal((await inspectProcess(observer, main.pid, main.start)).status, 'same-running');
    return { applicationActors: [main, ...rows.filter(row => row.kind === 'application-child')], runtimeRoles: rows.filter(row => row.kind !== 'application-child'), observedProcesses: seen.size };
  }
  async function witness() {
    const roles = await Promise.all(fixtureRoles.map(async role => ({ ...role, observation: await inspectProcess(observer, role.pid, role.start) })));
    assert.ok(roles.length === 1 && roles.every(row => row.observation.status === 'same-running'), 'INDEPENDENT_PEER_CHANGED');
    const socket = connect({ host: '127.0.0.1', port: fixture.sentinel.port }), expected = randomBytes(1024);
    try { await within(new Promise((yes, no) => { let received = Buffer.alloc(0); socket.once('error', no); socket.once('connect', () => socket.write(expected));
      socket.on('data', bytes => { received = Buffer.concat([received, bytes]); if (received.length >= expected.length) { try { assert.deepEqual(received, expected); yes(); } catch (error) { no(error); } } }); }), 3000, 'INDEPENDENT_SENTINEL_FAILED'); }
    finally { socket.destroy(); }
    return { roles, sentinel: { ownerPid: process.pid, port: fixture.sentinel.port, payloadBytes: 1024 } };
  }
  async function packageSame(bound) {
    const observed = await inventory(bound.bundle, process.arch); assert.equal(inventoryHash(observed), bound.package.bundleInventorySha256);
    if (bound.role === 'baseline') assert.deepEqual((await inspectMacPackage(bound.bundle, bound.desktop, process.arch)).evidence, bound.package);
    else assert.deepEqual(await bInputs(bound.candidate), bound.hashes);
    return true;
  }
  async function stage(plan, bound, index) {
    const record = { name: plan.name, packageRole: bound.role, package: bound.package, result: 'RUNNING', requests: [],
      pageErrors: [], teardownPageErrors: [], cleanupErrors: [], runtimeRoles: [], unsupportedObservations: [] };
    report.stages.push(record); let app, page, actors = [], roles = [], cores = [], unresponsive = false, closing = false, forcedAttempted = false;
    async function diagnoseFailure(error, label) {
      if (error.errorCode === 'M6_POSIX_STAGE_TIMEOUT') unresponsive = true;
      record.nativeProbeFailure = { phase: label, error: redact(error.message), outcome: record.storage?.outcome ?? 'unknown', retried: false };
      record.nativeProbeDiagnostics = await storageDiagnostics.blocked({ actor: actors.find(row => row.kind === 'product-main'), assets: observer,
        executable: bound.executable, processDetails: details, name: plan.name + '-' + label });
      await save();
    }
    async function forcedCleanup() {
      assert.equal(forcedAttempted, false); forcedAttempted = true;
      record.forcedActorCleanup = { attempted: true, scope: 'Saved owned PID/start identities only', status: 'RUNNING' };
      try { const result = await terminateApplicationProcesses(observer, actors); Object.assign(record.forcedActorCleanup, { status: 'CONFIRMED', evidence: result }); return { ...result, forced: true }; }
      catch (error) { Object.assign(record.forcedActorCleanup, { status: 'UNKNOWN_OR_FAILED', error: redact(error.message) }); throw error; }
    }
    async function ipc(method, args = [], expectedError) {
      const result = await step(record, 'ipc-' + method, () => page.evaluate(invokePublic, { method, args }), 30000).catch(error => { if (error.errorCode === 'M6_POSIX_STAGE_TIMEOUT') unresponsive = true; throw error; });
      if (!result.ok) {
        const code = uiErrorCode(result.message);
        if (expectedError) { assert.equal(code, expectedError); return { ok: false, errorCode: code }; }
        throw Object.assign(new Error(redact(result.message)), { errorCode: code });
      }
      assert.ok(!expectedError, 'EXPECTED_PUBLIC_REJECTION_DID_NOT_OCCUR'); return result.value;
    }
    async function state() { return { nodes: await ipc('xray.nodes'), instances: await ipc('xray.list'), proxies: await ipc('network.list'), profiles: await ipc('profiles.list'), settings: await ipc('settings.get') }; }
    async function capture() {
      const main = actors.find(row => row.kind === 'product-main'); assert.ok(main);
      const observed = await observeApplication(main, bound); actors = unique([...actors, ...observed.applicationActors]); roles = unique([...roles, ...observed.runtimeRoles]);
      record.applicationActors = actors; record.runtimeRoles = roles;
      if (!plan.xraySupported) { record.unsupportedObservations.push(observed); assert.deepEqual(observed.runtimeRoles, [], 'UNSUPPORTED_A_SPAWNED_RUNTIME'); }
      return observed;
    }
    try {
      await ownedData();
      await step(record, 'package-before', () => packageSame(bound));
      record.systemBeforeLaunch = await storageDiagnostics.beforeLaunch();
      const { _electron } = await import(pathToFileURL(join(desktopRoot, 'node_modules/playwright-core/index.mjs')));
      const env = credentialFreeChildEnvironment(process.env);
      for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS', 'MULTIZEN_XRAY_PREPARED_DIRECTORY']) delete env[key];
      Object.assign(env, { MULTIZEN_USER_DATA_DIR: data, MULTIZEN_NO_TELEMETRY: '1', MULTIZEN_SKIP_ENGINE_BOOTSTRAP: '1', NODE_EXTRA_CA_CERTS: fixture.caPath });
      app = await step(record, 'launch', () => _electron.launch({ executablePath: bound.executable, args: [], cwd: desktopRoot, env, timeout: 60000 }), 65000);
      actors = await captureApplicationProcesses(app, { executable: bound.executable, runtime: { assets: observer } }); record.applicationActors = actors;
      const spawnargs = app.process().spawnargs;
      assert.ok(secrets.every(secret => !JSON.stringify(spawnargs).includes(secret)), 'CREDENTIAL_IN_APP_SPAWN_ARGUMENTS');
      record.launchArguments = { source: 'ChildProcess.spawnargs', pid: app.process().pid, args: [...spawnargs], sha256: hashBytes(JSON.stringify(spawnargs)) };
      await app.context().route(/^https?:/, route => route.abort()); page = await step(record, 'first-window', () => app.firstWindow(), 20000);
      page.on('pageerror', error => { const message = redact(error.message); if (closing && /^Error invoking remote method '[^']+': Error: Application is shutting down$/.test(message)) record.teardownPageErrors.push(message); else record.pageErrors.push(message); });
      await step(record, 'public-bridge-ready', () => page.waitForFunction(() => !!window.multizen?.xray && !!window.multizen?.network), 25000);
      record.storage = { status: 'NOT_EXECUTED', available: null, platform: 'darwin', requestCount: 0, outcome: 'unknown' };
      let identity;
      try {
        identity = await step(record, 'actual-runtime-account-identity', () => app.evaluate(({ app }) => ({ packaged: app.isPackaged, pid: process.pid,
          userData: app.getPath('userData'), sessionData: app.getPath('sessionData'), executable: process.execPath, version: app.getVersion(), applicationName: app.getName(),
          electron: process.versions.electron, modules: process.versions.modules, platform: process.platform, arch: process.arch,
          uid: process.getuid(), euid: process.geteuid(), home: process.env.HOME,
          storageSwitches: { mockKeychain: app.commandLine.hasSwitch('use-mock-keychain'), passwordStorePresent: app.commandLine.hasSwitch('password-store'), passwordStoreValue: app.commandLine.getSwitchValue('password-store') } })), 10000);
      } catch (error) { await diagnoseFailure(error, 'pure-identity'); throw error; }
      record.runtimeStorageSwitches = identity.storageSwitches; assertRealStorageLaunch(spawnargs, identity.storageSwitches);
      assert.equal(identity.pid, actors.find(row => row.kind === 'product-main').pid);
      assert.equal(identity.packaged, true); assert.equal(await realpath(identity.executable), bound.executable); assert.equal(identity.version, bound.package.version);
      assert.equal(await realpath(identity.userData), data); assert.equal(await realpath(identity.sessionData), data);
      assert.equal(identity.uid, process.getuid()); assert.equal(identity.euid, process.geteuid()); assert.equal(identity.home, process.env.HOME);
      assert.equal(identity.electron, '33.4.11'); assert.equal(identity.modules, '130');
      assert.equal(identity.platform, 'darwin'); assert.equal(identity.arch, process.arch); record.nativeApplicationArchitecture = identity.arch;
      record.account = { uid: identity.uid, euid: identity.euid, homeSha256: hashBytes(identity.home), applicationName: identity.applicationName, appId: 'com.multizen.desktop', productName: 'MultiZen' };
      record.runtime = { electron: identity.electron, modules: identity.modules };
      record.isolation = { userDataVerified: true, sessionDataVerified: true, userData: portable(data), userProfilesReused: false, applicationExecutable: portable(bound.executable) };
      record.storage = { ...record.storage, status: 'PENDING', requestCount: 1 }; await save();
      try {
        const value = await step(record, 'native-storage-availability', () => app.evaluate(({ safeStorage }) => ({ available: safeStorage.isEncryptionAvailable(), platform: process.platform })), 10000);
        record.storage = { ...value, status: 'OBSERVED', requestCount: 1, outcome: 'returned' }; assert.equal(value.platform, 'darwin'); assert.equal(value.available, true);
      } catch (error) {
        record.storage = { ...record.storage, status: error.errorCode === 'M6_POSIX_STAGE_TIMEOUT' ? 'TIMED_OUT' : 'FAILED',
          outcome: record.storage.status === 'OBSERVED' ? 'returned' : 'unknown' };
        await diagnoseFailure(error, 'native-storage'); throw error;
      }
      await capture();
      if (plan.xraySupported) { const value = await ipc('xray.preflight'); assert.equal(value.integrity, true); assert.equal(value.storage, true); record.preflight = { ok: true, value }; }
      else record.preflight = await ipc('xray.preflight', [], 'XRAY_PLATFORM_UNSUPPORTED');
      await capture();
      if (index === 0) {
        assert.deepEqual((await state()).instances, []);
        const parsed = await ipc('xray.parse', [fixture.uri]), node = await ipc('xray.saveNode', [{ ...parsed, name: 'M6 preserved encrypted node' }]);
        const enabled = await ipc('xray.create', ['M6 preserved enabled intent', node.id]), disabled = await ipc('xray.create', ['M6 preserved disabled intent', node.id]);
        const proxy = await ipc('network.create', [{ name: 'M6 authenticated ordinary/chain exit', type: 'socks5', host: '127.0.0.1', port: fixture.exit.port, username: fixture.username, password: fixture.password }]);
        const ordinary = await ipc('profiles.create', [{ name: 'M6 ordinary', engine: 'cloakbrowser', startUrl: 'about:blank', network: { version: 1, mode: 'profile', proxyId: proxy.id } }]);
        fixture.ids = { nodeId: node.id, enabledId: enabled.id, disabledId: disabled.id, proxyId: proxy.id, profiles: [{ kind: 'ordinary', id: ordinary.id }] }; report.fixtureIds = fixture.ids;
      } else if (index === 1) {
        assert.deepEqual(preservedState(await state()), initialState, 'FIRST_B_CHANGED_A_DATA_BEFORE_USER_ACTION');
        await ipc('xray.action', [fixture.ids.enabledId, 'enable']);
        const profiles = [];
        for (const [kind, network] of [['xray', { version: 1, mode: 'xray', instanceId: fixture.ids.enabledId }],
          ['chain', { version: 1, mode: 'chain', upstream: { source: 'xray', instanceId: fixture.ids.enabledId }, exitProxyId: fixture.ids.proxyId }], ['app', { version: 1, mode: 'app' }]]) {
          const profile = await ipc('profiles.create', [{ name: 'M6 ' + kind, engine: 'cloakbrowser', startUrl: 'about:blank', network }]); profiles.push({ kind, id: profile.id });
        }
        fixture.ids.profiles = [...profiles, ...fixture.ids.profiles]; await ipc('settings.update', [{ appProxyMode: 'xray', appXrayInstanceId: fixture.ids.enabledId }]);
      }
      if (!plan.xraySupported) record.unsupportedEnable = await ipc('xray.action', [fixture.ids.enabledId, 'enable'], 'XRAY_PLATFORM_UNSUPPORTED');
      const current = await state(); assert.ok(secrets.every(secret => !JSON.stringify(current).includes(secret)), 'PUBLIC_READBACK_EXPOSED_CREDENTIAL');
      if (plan.xraySupported) {
        const enabled = current.instances.find(row => row.id === fixture.ids.enabledId), disabled = current.instances.find(row => row.id === fixture.ids.disabledId);
        assert.equal(enabled.enabled, true); assert.equal(enabled.status, 'ready'); assert.ok(enabled.pid > 1 && enabled.port > 0 && enabled.generation);
        assert.equal(disabled.enabled, false); assert.equal(disabled.status, 'stopped'); assert.ok(!disabled.pid && !disabled.port);
        record.generation = enabled.generation; cores = await captureProductCores(observer, current.instances);
      } else assertUnavailableInstances(current.instances, fixture.ids, index === 2);
      await capture();
      for (const core of cores) { const role = roles.find(row => row.pid === core.pid && row.kind === 'core'); assert.ok(role); Object.assign(role, { port: core.port, generation: core.generation }); }
      record.savedState = preservedState(current);
      if (index === 0) initialState = record.savedState; else if (index === 1) configuredState = record.savedState; else assert.deepEqual(record.savedState, configuredState);
      record.independentBefore = await witness();
      for (const profile of fixture.ids.profiles) {
        const before = fixture.counts(), failure = !plan.xraySupported && profile.kind !== 'ordinary';
        const value = await ipc('network.testSaved', [profile.id], failure ? 'XRAY_NOT_READY' : undefined);
        if (failure) await new Promise(yes => setTimeout(yes, 250)); // include queued loopback work after the rejected IPC
        const after = fixture.counts();
        const request = { kind: profile.kind, profileId: profile.id, ok: !failure, controlledGeoHits: after.geo - before.geo,
          xrayPeerRequests: after.front - before.front, authenticatedExitRequests: after.exit - before.exit,
          ...(failure ? { errorCode: value.errorCode, postRejectionObservationMs: 250 } : { geoIp: value.geo.ip, stale: value.stale }) };
        assertRequest(request, plan.xraySupported); record.requests.push(request);
      }
      await capture(); const afterRequests = await state();
      assert.ok(secrets.every(secret => !JSON.stringify(afterRequests).includes(secret)), 'POST_REQUEST_PUBLIC_READBACK_EXPOSED_CREDENTIAL');
      assert.deepEqual(preservedState(afterRequests), record.savedState); assert.deepEqual(record.pageErrors, []);
      record.credentialReadbackAbsent = true; record.result = 'PASS_POSIX_APPLICATION_STAGE';
    } catch (error) { record.result = 'FAIL'; record.error = redact(error.message); record.errorCode = error.errorCode ?? error.code ?? null; }
    finally {
      closing = true;
      if (!app && !actors.length) try {
        for (const childPid of (await details(process.pid)).children) { let child; try { child = await details(childPid); } catch { continue; }
          if (child.ppid === process.pid && child.executable === bound.executable) actors.push(await remember('product-main', childPid, bound.executable, process.pid)); }
        assert.ok(actors.length <= 1, 'AMBIGUOUS_LAUNCH_RECOVERY'); record.applicationActors = actors;
      } catch (error) { record.cleanupErrors.push(redact(error.message)); }
      if (actors.length) {
        try { if ((await inspectProcess(observer, actors[0].pid, actors[0].start)).status === 'same-running') await capture(); } catch (error) { record.cleanupErrors.push(redact(error.message)); }
        try {
          if (app && !unresponsive) {
            record.normalExit = { attempted: true, status: 'RUNNING' }; await within(app.close(), 15000, 'ROUNDTRIP_APPLICATION_CLOSE_TIMEOUT');
            record.normalExit.status = 'RETURNED'; record.applicationCleanup = await waitApplicationProcessesStopped(observer, actors);
          } else { record.normalExit = { attempted: false, status: 'SKIPPED_KNOWN_UNRESPONSIVE_MAIN' }; record.applicationCleanup = await forcedCleanup(); }
        } catch (error) {
          record.cleanupErrors.push(redact(error.message));
          if (record.normalExit?.status === 'RUNNING') Object.assign(record.normalExit, { status: 'FAILED_OR_TIMED_OUT', error: redact(error.message) });
          if (!forcedAttempted) try { record.applicationCleanup = await forcedCleanup(); } catch (failure) { record.cleanupErrors.push(redact(failure.message)); }
        }
        try { record.allApplicationActorsStopped = await waitApplicationProcessesStopped(observer, actors); } catch (error) { record.cleanupErrors.push(redact(error.message)); }
      } else record.applicationCleanup = { confirmed: null, reason: 'No launch identity obtained; no cleanup success invented' };
      try { record.runtimeCleanup = await waitProductCoresStopped(observer, unique([...roles, ...cores])); } catch (error) {
        record.cleanupErrors.push(redact(error.message));
        try { await terminateApplicationProcesses(observer, unique([...roles, ...cores])); record.runtimeCleanup = { ...await waitProductCoresStopped(observer, unique([...roles, ...cores])), forced: true }; }
        catch (failure) { record.cleanupErrors.push(redact(failure.message)); }
      }
      try { record.independentAfter = await witness(); } catch (error) { record.cleanupErrors.push(redact(error.message)); }
      try { record.packageUnchanged = await packageSame(bound); } catch (error) { record.cleanupErrors.push(redact(error.message)); }
      if (fixture.ids && record.applicationCleanup?.confirmed === true && record.allApplicationActorsStopped?.confirmed === true && record.runtimeCleanup?.confirmed === true) {
        try {
          await ownedData();
          record.ciphertext = await captureRoundtripCiphertext({output,stage:plan.name,database:join(data,'data/profiles.db'),
            ids:[fixture.ids.nodeId,fixture.ids.proxyId],command});
        } catch (error) { record.cleanupErrors.push(redact(error.message)); }
      }
      if (record.cleanupErrors.length || record.pageErrors.length || record.applicationCleanup?.confirmed !== true || record.applicationCleanup?.forced === true || record.runtimeCleanup?.confirmed !== true) record.result = 'FAIL';
      await save();
    }
    assert.equal(record.result, 'PASS_POSIX_APPLICATION_STAGE', plan.name + ' failed; no data reset or automatic retry');
  }
  try {
    await save();
    const preparation = join(here, 'evidence/ci', platformKey), sourceEnvironment = JSON.parse(await readFile(join(preparation, 'environment.json'), 'utf8'));
    sameIdentity(sourceEnvironment, ctx); const gate = JSON.parse(await readFile(join(preparation, 'gate.json'), 'utf8')); sameIdentity(gate, ctx);
    assert.equal(gate.status, 'PASS_GENUINE_MAC_BASELINE_PREPARATION'); assert.equal(gate.compatibilityResult, 'NOT_EXECUTED');
    const build = JSON.parse(await readFile(join(preparation, 'baseline-build.json'), 'utf8')); validatePreparedBuild(build, ctx);
    assert.equal(await hashFile(join(preparation, 'baseline-build.json')), gate.baselineBuildSha256);
    const candidatePath = join(projectRoot, 'scripts/xray-cross-platform/evidence/m4/product-ci', platformKey, 'candidate.json'), candidate = JSON.parse(await readFile(candidatePath, 'utf8'));
    assert.equal(candidate.sourceCommit, ctx.sourceCommit); assert.equal(candidate.platformKey, platformKey); assert.equal(await hashFile(candidatePath), build.candidateB.receiptSha256);
    assert.deepEqual(await bInputs(candidate), build.candidateB.files);
    const additionalSources = [fileURLToPath(import.meta.url), ...FIXTURE_SOURCE_FILES.map(name => join(here, name)), join(here, 'roundtrip-contract.mjs'), join(here, 'ciphertext-snapshot.py'),
      join(here, 'roundtrip-contract.test.mjs'), join(here, 'test_ciphertext.py'),
      join(here, 'mac-storage-diagnostics.mjs'), join(here, 'mac-storage-diagnostics.test.mjs'), join(here, 'mac-auth-windows.c'),
      join(projectRoot, 'scripts/xray-cross-platform/m4/product/package-negatives.mjs'), join(projectRoot, 'scripts/xray-cross-platform/m4/product/process-observer.c'),
      join(projectRoot, 'scripts/xray-cross-platform/m6/compatibility/roundtrip-contract.mjs'), join(desktopRoot, 'scripts/fixtures/xray-app-peers.mjs'),
      join(desktopRoot, 'tests/fixtures/networkServers.ts'), join(desktopRoot, 'tests/fixtures/network-test-key.pem'), join(desktopRoot, 'tests/fixtures/network-geo-cert.pem'), join(desktopRoot, 'tests/fixtures/network-test-cert.pem')];
    report.sourceSha256 = { ...sourceEnvironment.sourceSha256 };
    for (const path of additionalSources) report.sourceSha256[portable(path)] = await hashFile(path);
    for (const [name, expected] of Object.entries(report.sourceSha256)) {
      ordinaryGitEntry('100644', name); assert.equal(await hashFile(join(projectRoot, name)), expected);
      const actual = await command('git', ['hash-object', '--no-filters', join(projectRoot, name)], 30000, { cwd: projectRoot });
      const committed = await command('git', ['rev-parse', ctx.sourceCommit + ':' + name], 30000, { cwd: projectRoot });
      assert.equal(actual.trim(), committed.trim(), 'ROUNDTRIP_VERIFIER_MUST_BE_COMMITTED:' + name);
    }
    assert.equal((await command('git', ['rev-parse', 'HEAD'], 30000, { cwd: projectRoot })).trim(), ctx.sourceCommit);
    sourceRefs = hashBytes(await command('git', ['for-each-ref', '--format=%(refname) %(objectname)'], 30000, { cwd: projectRoot }));
    const environmentPath = join(dirname(output), 'environment.json'), environmentReceipt = await reserveReceipt(environmentPath);
    try { await environmentReceipt.write({ schemaVersion: 1, kind: 'M6_MAC_ROUNDTRIP_CURRENT_CONTEXT', status: 'PASS_NATIVE_IDENTITY', ...ctx,
      baselineSourceCommit: BASELINE, sourceSha256: report.sourceSha256, macPreparationGateSha256: await hashFile(join(preparation, 'gate.json')),
      baselineBuildSha256: gate.baselineBuildSha256, candidateReceiptSha256: build.candidateB.receiptSha256,
      scope: 'Current committed native verifier and same-job package inputs; this environment alone is not roundtrip acceptance.' }); }
    finally { await environmentReceipt.close(); }
    report.environmentSha256 = await hashFile(environmentPath);
    const aDesktop = join(build.staging.value.sourceDirectory, 'apps/desktop');
    assert.deepEqual(JSON.parse(await readFile(build.staging.marker, 'utf8')), build.staging.value);
    const actualA = await inspectMacPackage(build.app, aDesktop, process.arch); assert.deepEqual(actualA.evidence, build.package);
    a = { role: 'baseline', package: actualA.evidence, bundle: build.app, desktop: aDesktop, executable: actualA.executable, resources: actualA.resources };
    const actualB = await inspectProduct(resolve(projectRoot, candidate.executable), run), metadata = packagedMetadata(join(actualB.resources, 'app.asar'));
    b = { role: 'candidate', package: await captureRoundtripCandidatePackage({candidate,expectedInputs:build.candidateB.files,
      productEvidence:actualB.evidence,metadata,bundleInventorySha256:inventoryHash(await inventory(actualB.bundle, process.arch))}), bundle: actualB.bundle, executable: actualB.executable,
      resources: actualB.resources, candidate, hashes: build.candidateB.files };
    observer = actualB.runtime.assets; report.inputs = { baseline: { sourceCommit: BASELINE, package: a.package }, candidate: { sourceCommit: ctx.sourceCommit, package: b.package } };
    assert.notEqual(a.package.appAsarSha256, b.package.appAsarSha256); assert.notEqual(a.package.mainSha256, b.package.mainSha256);
    detailsExecutable = join(run, 'owned-process-observer'); const flags = ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror'];
    report.processObserver = { sourceSha256: await hashFile(join(projectRoot, 'scripts/xray-cross-platform/m4/product/process-observer.c')), compilerVersion: (await command('cc', ['--version'])).trim(), flags };
    await command('cc', [...flags, join(projectRoot, 'scripts/xray-cross-platform/m4/product/process-observer.c'), '-o', detailsExecutable]); report.processObserver.binarySha256 = await hashFile(detailsExecutable);
    storageDiagnostics = await createStorageDiagnostics(run, redact); report.storageDiagnosticsHelper = storageDiagnostics.helper;
    const { build: bundleFixture } = await import(pathToFileURL(join(desktopRoot, 'node_modules/esbuild/lib/main.js'))), fixtureSource = join(desktopRoot, 'tests/fixtures/networkServers.ts'), bundle = join(run, 'network-servers.cjs');
    await bundleFixture({ entryPoints: [fixtureSource], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', define: { 'import.meta.url': JSON.stringify(pathToFileURL(fixtureSource).href) }, logLevel: 'warning' });
    const { proxyFixture } = (await import(pathToFileURL(bundle))).default;
    const key = await readFile(join(desktopRoot, 'tests/fixtures/network-test-key.pem')), cert = await readFile(join(desktopRoot, 'tests/fixtures/network-geo-cert.pem')); let geoHits = 0;
    const geo = await ownedServer(httpsServer({ key, cert }, (_request, response) => { geoHits++; response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ ip: '192.0.2.44', country_code: 'US', country_name: 'United States', timezone: 'America/New_York', city: 'M6 Fixture' })); }), managed);
    const username = 'm6-fixture', password = randomBytes(18).toString('hex'); secrets.push(password);
    const exit = await proxyFixture('socks5', { auth: { username, password }, route: request => request.host === 'ipapi.co' && request.port === 443 ? { host: '127.0.0.1', port: geo.port } : null }); managed.push(exit);
    const front = await proxyFixture('http', { route: request => request.host === 'ipapi.co' && request.port === 443 ? { host: '127.0.0.1', port: geo.port } : request.host === '127.0.0.1' && request.port === exit.port ? { host: '127.0.0.1', port: exit.port } : null }); managed.push(front);
    const peer = await xrayAppPeer({ root: desktopRoot, corePath: observer.corePath, frontPort: front.port, key, cert: await readFile(join(desktopRoot, 'tests/fixtures/network-test-cert.pem')), managed, records: report.fixtureProcesses }); secrets.push(peer.uuid);
    for (const value of report.fixtureProcesses) fixtureRoles.push(await remember('independent-vless-peer', value.pid, observer.corePath, process.pid));
    const sentinel = await ownedServer(tcpServer(socket => socket.pipe(socket)), managed), caPath = join(run, 'fixture-ca.pem'); await writeFile(caPath, await readFile(join(desktopRoot, 'tests/fixtures/network-test-cert.pem')), { flag: 'wx' });
    fixture = { uri: peer.uri, username, password, front, exit, sentinel, caPath, counts: () => ({ geo: geoHits, front: front.attempts.length, exit: exit.attempts.length }) };
    // One initial task-only preference file disables unrelated automatic work;
    // business nodes, instances, routes and settings are created by public IPC.
    await writeFile(join(data, 'settings.json'), JSON.stringify({ uiLanguage: 'zh-CN', startupInitialized: true, closeToTray: false, autoUpdate: false,
      engineAutoUpdate: false, usageReporting: false, mcpHttpEnabled: false, appProxyMode: 'direct' }), { flag: 'wx' });
    const keychainHooks = await attachKeychainFixture(report, ROUNDTRIP.map(plan => plan.name));
    for (const [index, plan] of ROUNDTRIP.entries()) {
      await keychainHooks.beforeStage(plan.name);
      await stage(plan, index % 2 === 0 ? a : b, index);
      await keychainHooks.afterStage(plan.name);
    }
    await keychainHooks.finish();
    assertFourStages(report.stages); await packageSame(a); await packageSame(b);
    for (const [name, expected] of Object.entries(report.sourceSha256)) assert.equal(await hashFile(join(projectRoot, name)), expected);
    assert.equal(await hashFile(environmentPath), report.environmentSha256);
    assert.equal((await command('git', ['rev-parse', 'HEAD'], 30000, { cwd: projectRoot })).trim(), ctx.sourceCommit);
    assert.equal(hashBytes(await command('git', ['for-each-ref', '--format=%(refname) %(objectname)'], 30000, { cwd: projectRoot })), sourceRefs);
    assert.equal(await hashFile(detailsExecutable), report.processObserver.binarySha256);
    report.dataReusedWithoutReset = true; report.result = 'PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP';
  } catch (error) { report.result = 'FAIL'; report.error = redact(error.message); report.errorCode = error.errorCode ?? error.code ?? null; }
  finally {
    for (const item of [...managed].reverse()) try { await item.close(); } catch (error) { report.cleanupErrors.push(redact(error.message)); }
    for (const bound of [a, b].filter(Boolean)) try { await packageSame(bound); } catch (error) { report.cleanupErrors.push(redact(error.message)); }
    try { await ownedData(); } catch (error) { report.cleanupErrors.push(redact(error.message)); }
    if (report.cleanupErrors.length) report.result = 'FAIL'; report.finishedAt = new Date().toISOString(); await save(); await receipt.close();
  }
  return report;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ strict: true, options: { output: { type: 'string' } } });
  const result = await runMacRoundtrip(values.output); console.log(JSON.stringify({ result: result.result, stages: result.stages.map(row => ({ name: row.name, result: row.result })) }));
  if (result.result !== 'PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP') process.exitCode = 1;
}
