/** Genuine A -> B -> A -> B; existing public IPC, peers and owned cleanup only. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer as httpsServer } from 'node:https';
import { createServer as tcpServer, connect } from 'node:net';
import { readFile, writeFile, realpath } from 'node:fs/promises';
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
import { BASELINE, requireNativeContext } from '../posix/contract.mjs';
import { hashFile, hashBytes, inventoryHash, inside } from '../posix/mac-package.mjs';
import { linuxInventory, inspectLinuxPackage } from './package.mjs';
import { admission, assertLinuxStages, STAGES } from './roundtrip-contract.mjs';
import { connectSession } from './roundtrip-session.mjs';
import { invokePublic, preservedState, assertUnavailableInstances, assertRequest } from '../posix/roundtrip-contract.mjs';

const here = dirname(fileURLToPath(import.meta.url)), portable = value => relative(projectRoot, value).split(sep).join('/');
const MAX_REPORT = 8 * 1024 * 1024;
export async function runLinuxRoundtrip(sessionPath) {
  const session = await connectSession(sessionPath), { context: ctx, receipt: inherited } = session;
  const platformKey = process.platform + '-' + process.arch;
  requireNativeContext({ target: platformKey, platform: process.platform, arch: process.arch, machine: machine(), node: process.versions.node, environment: process.env });
  const run = inherited.taskDirectory, data = inherited.dataDirectory, owner = inherited.owner;
  const output = join(inherited.output, 'roundtrip.json'), receipt = await reserveReceipt(output);
  session.setPhaseDeadline(inherited.admissionDeadline);
  const managed = [], secrets = [], fixtureRoles = [];
  const report = { schemaVersion: 1, platformKey, sourceCommit: ctx.sourceCommit, runId: ctx.runId, runAttempt: ctx.runAttempt, sessionId: ctx.sessionId, taskRunId: ctx.taskRunId, result: 'RUNNING', startedAt: new Date().toISOString(), baselineSourceCommit: BASELINE,
    stages: [], fixtureProcesses: [], cleanupErrors: [], databaseEditedByHarness: false, dataResetBetweenStages: false,
    installerSemverUpgradeTested: false, browserEnginesLaunched: false, uiRendererSandboxAccepted: false,
    privateSessionClosure: 'DEFERRED_TO_M5_OUTER_GATE',
    scope: 'Native Linux same-session application/data A-B-A-B with actual authenticated public network.testSaved requests; not installer or browser upgrade acceptance.',
    ciphertextScope: 'Supplementary unchanged ciphertext check only because this scenario makes no credential edits or re-encryption calls; actual product traffic remains primary.' };
  const redact = value => secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), String(value));
  let saveQueue = Promise.resolve(), observer, detailsExecutable, fixture, initialState, configuredState, a, b, admitted;
  async function ownedData() {
    assert.equal(await realpath(run), run); assert.equal(await realpath(data), data);
    assert.deepEqual(JSON.parse(await readFile(join(run, 'owner.json'), 'utf8')), owner, 'ROUNDTRIP_OWNER_CHANGED');
  }
  async function save() {
    assert.ok(Buffer.byteLength(JSON.stringify(report, null, 2)) < MAX_REPORT, 'ROUNDTRIP_REPORT_TOO_LARGE');
    saveQueue = saveQueue.then(() => receipt.write(report)); await saveQueue;
  }
  async function step(record, name, operation, timeout = 25000) {
    timeout = session.remaining(timeout);
    const entry = { name, status: 'RUNNING', timeoutMs: timeout }; (record.steps ??= []).push(entry); record.phase = name; await save();
    try { const value = await within(Promise.resolve().then(operation), timeout, 'M6_POSIX_STAGE_TIMEOUT'); entry.status = 'DONE'; return value; }
    catch (error) { entry.status = 'FAIL'; entry.error = redact(error.message); throw error; }
    finally { await save(); }
  }
  async function command(executable, args, timeout = 30000, extra = {}) {
    const result = await executeBounded(executable, args, { cwd: run, env: credentialFreeChildEnvironment(process.env), timeout: session.remaining(timeout), closeGrace: 5000, maxOutputBytes: 1024 * 1024, ...extra });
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
    return { allActors: [main, ...rows], applicationActors: [main, ...rows.filter(row => row.kind === 'application-child')], runtimeRoles: rows.filter(row => row.kind !== 'application-child'), observedProcesses: seen.size };
  }
  async function witness() {
    const roles = await Promise.all(fixtureRoles.map(async role => ({ ...role, observation: await inspectProcess(observer, role.pid, role.start) })));
    assert.ok(roles.length === 1 && roles.every(row => row.observation.status === 'same-running'), 'INDEPENDENT_PEER_CHANGED');
    const socket = connect({ host: '127.0.0.1', port: fixture.sentinel.port }), expected = randomBytes(1024);
    try { await within(new Promise((yes, no) => { let received = Buffer.alloc(0); socket.once('error', no); socket.once('connect', () => socket.write(expected));
      socket.on('data', bytes => { received = Buffer.concat([received, bytes]); if (received.length >= expected.length) { try { assert.deepEqual(received, expected); yes(); } catch (error) { no(error); } } }); }), session.remaining(3000), 'INDEPENDENT_SENTINEL_FAILED'); }
    finally { socket.destroy(); }
    return { roles, sentinel: { ownerPid: process.pid, port: fixture.sentinel.port, payloadBytes: 1024 } };
  }
  async function packageSame(bound) {
    const observed = await linuxInventory(bound.bundle, platformKey);
    assert.equal(inventoryHash(observed), bound.package.bundleInventorySha256);
    return true;
  }
  async function stage(plan, bound, index) {
    const record = { name: plan.name, packageRole: bound.role, package: bound.package, result: 'RUNNING', requests: [],
      pageErrors: [], teardownPageErrors: [], cleanupErrors: [], runtimeRoles: [], unsupportedObservations: [] };
    report.stages.push(record); let app, page, actors = [], roles = [], cores = [], unresponsive = false, closing = false, forcedAttempted = false;
    async function forcedCleanup() {
      assert.equal(forcedAttempted, false); forcedAttempted = true;
      record.forcedActorCleanup = { attempted: true, scope: 'Saved owned PID/start identities only', status: 'RUNNING' };
      try { const result = await within(terminateApplicationProcesses(observer, actors), session.remaining(15000), 'M6_OWNED_CLEANUP_TIMEOUT'); Object.assign(record.forcedActorCleanup, { status: 'CONFIRMED', evidence: result }); return { ...result, forced: true }; }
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
      await session.call('register-actors', { stage: plan.name, actors: observed.allActors });
      if (!plan.xraySupported) { record.unsupportedObservations.push(observed); assert.deepEqual(observed.runtimeRoles, [], 'UNSUPPORTED_A_SPAWNED_RUNTIME'); }
      return observed;
    }
    try {
      record.lease = await session.begin(plan.name);
      await ownedData();
      await step(record, 'package-before', () => packageSame(bound));
      const { _electron } = await import(pathToFileURL(join(desktopRoot, 'node_modules/playwright-core/index.mjs')));
      const launched = await step(record, 'launch', () => session.launch(_electron, bound, data, fixture.caPath, observer, plan.name, value => { app = value; }), 65000);
      actors = launched.actors; record.applicationActors = actors;
      record.linuxLaunch = launched.launch; record.mainObservation = launched.observation;
      const spawnargs = app.process().spawnargs;
      assert.ok(secrets.every(secret => !JSON.stringify(spawnargs).includes(secret)), 'CREDENTIAL_IN_APP_SPAWN_ARGUMENTS');
      await app.context().route(/^https?:/, route => route.abort()); page = await step(record, 'first-window', () => app.firstWindow(), 20000);
      page.on('pageerror', error => { const message = redact(error.message); if (closing && /^Error invoking remote method '[^']+': Error: Application is shutting down$/.test(message)) record.teardownPageErrors.push(message); else record.pageErrors.push(message); });
      await step(record, 'public-bridge-ready', () => page.waitForFunction(() => !!window.multizen?.network && !!window.multizen?.xray && document.documentElement.lang === 'zh-CN', null, { timeout: session.remaining(20000) }), 20000);
      const identity = await step(record, 'actual-runtime-account-session-identity', () => app.evaluate(({ app }) => ({ packaged: app.isPackaged, pid: process.pid,
        userData: app.getPath('userData'), sessionData: app.getPath('sessionData'), executable: process.execPath, version: app.getVersion(), applicationName: app.getName(),
        electron: process.versions.electron, modules: process.versions.modules, platform: process.platform, arch: process.arch,
        uid: process.getuid(), euid: process.geteuid(), home: process.env.HOME, sessionId: process.env.XRAY_M5_SESSION_ID,
        display: process.env.DISPLAY, dbus: process.env.DBUS_SESSION_BUS_ADDRESS,
        xdg: Object.fromEntries(['XDG_DATA_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR'].map(key => [key, process.env[key]])),
        passwordStore: app.commandLine.getSwitchValue('password-store') })), 10000);
      assert.equal(identity.pid, actors.find(row => row.kind === 'product-main').pid);
      assert.equal(identity.packaged, true); assert.equal(await realpath(identity.executable), bound.executable); assert.equal(identity.version, bound.package.version);
      assert.equal(await realpath(identity.userData), data); assert.equal(await realpath(identity.sessionData), data);
      assert.equal(identity.uid, process.getuid()); assert.equal(identity.euid, process.geteuid()); assert.equal(identity.home, process.env.HOME);
      assert.equal(identity.electron, '33.4.11'); assert.equal(identity.modules, '130');
      assert.equal(identity.platform, 'linux'); assert.equal(identity.arch, process.arch); record.nativeApplicationArchitecture = identity.arch;
      assert.equal(identity.passwordStore, ''); assert.equal(identity.sessionId, ctx.sessionId); assert.equal(identity.display, ctx.display);
      assert.equal(hashBytes(identity.dbus), ctx.dbusAddressSha256);
      for (const [key,value] of Object.entries(identity.xdg)) assert.equal(value, process.env[key]);
      record.session = structuredClone(admitted.session);
      record.account = { uid: identity.uid, euid: identity.euid, homeSha256: hashBytes(identity.home), applicationName: identity.applicationName, appId: 'com.multizen.desktop', productName: 'MultiZen' };
      record.runtime = { electron: identity.electron, modules: identity.modules };
      record.isolation = { userDataVerified: true, sessionDataVerified: true, userData: portable(data), userProfilesReused: false, applicationExecutable: portable(bound.executable) };
      record.storage = { status: 'PENDING', available: null, platform: 'linux', requestCount: 1 }; await save();
      try {
        const value = await step(record, 'native-storage-availability', () => app.evaluate(({ safeStorage }) => ({ available: safeStorage.isEncryptionAvailable(), platform: process.platform, backend: safeStorage.getSelectedStorageBackend() })), 10000);
        record.storage = { ...value, status: 'OBSERVED', requestCount: 1 }; assert.equal(value.platform, 'linux'); assert.equal(value.available, true);
        assert.ok(!['basic_text','unknown',''].includes(value.backend));
      } catch (error) { record.storage.status = 'FAILED'; throw error; }
      const service = await command('gdbus', ['call','--session','--dest','org.freedesktop.DBus','--object-path','/org/freedesktop/DBus','--method','org.freedesktop.DBus.GetNameOwner','org.freedesktop.secrets'], 5000);
      assert.match(service.trim(), /^\(':[0-9]+\.[0-9]+',\)$/); record.secretServiceOwnerSha256 = hashBytes(service.trim());
      if (index) assert.equal(record.secretServiceOwnerSha256, report.stages[0].secretServiceOwnerSha256);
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
      if (roles.length) await session.call('register-actors', { stage: plan.name, actors: roles });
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
      record.credentialReadbackAbsent = true; record.result = 'PASS_LINUX_APPLICATION_STAGE';
    } catch (error) { record.result = 'FAIL'; record.error = redact(error.message); record.errorCode = error.errorCode ?? error.code ?? null; }
    finally {
      closing = true;
      try { await session.cleanup(plan.name, record.result !== 'PASS_LINUX_APPLICATION_STAGE'); }
      catch (error) { record.cleanupErrors.push(redact(error.message)); }
      if (app && !actors.length) try {
        actors = await captureApplicationProcesses(app, { executable: bound.executable, runtime: { assets: observer } });
        const main = actors.find(row => row.kind === 'product-main');
        await session.call('register-main', { stage: plan.name, pid: main.pid, start: main.start });
        record.applicationActors = actors;
      } catch (error) { record.cleanupErrors.push(redact(error.message)); }
      if (actors.length) {
        try { if ((await inspectProcess(observer, actors[0].pid, actors[0].start)).status === 'same-running') await capture(); } catch (error) { record.cleanupErrors.push(redact(error.message)); }
        try {
          if (app && !unresponsive) {
            record.normalExit = { attempted: true, status: 'RUNNING' }; await within(app.close(), session.remaining(15000), 'ROUNDTRIP_APPLICATION_CLOSE_TIMEOUT');
            record.normalExit.status = 'RETURNED'; record.applicationCleanup = await within(waitApplicationProcessesStopped(observer, actors), session.remaining(6000), 'M6_APPLICATION_STOP_TIMEOUT');
          } else { record.normalExit = { attempted: false, status: 'SKIPPED_KNOWN_UNRESPONSIVE_MAIN' }; record.applicationCleanup = await forcedCleanup(); }
        } catch (error) {
          record.cleanupErrors.push(redact(error.message));
          if (record.normalExit?.status === 'RUNNING') Object.assign(record.normalExit, { status: 'FAILED_OR_TIMED_OUT', error: redact(error.message) });
          if (!forcedAttempted) try { record.applicationCleanup = await forcedCleanup(); } catch (failure) { record.cleanupErrors.push(redact(failure.message)); }
        }
        try { record.allApplicationActorsStopped = await within(waitApplicationProcessesStopped(observer, actors), session.remaining(6000), 'M6_APPLICATION_STOP_TIMEOUT'); } catch (error) { record.cleanupErrors.push(redact(error.message)); }
      } else record.applicationCleanup = { confirmed: null, reason: 'No launch identity obtained; no cleanup success invented' };
      try { record.runtimeCleanup = await within(waitProductCoresStopped(observer, unique([...roles, ...cores])), session.remaining(6000), 'M6_RUNTIME_STOP_TIMEOUT'); } catch (error) {
        record.cleanupErrors.push(redact(error.message));
        try { await within(terminateApplicationProcesses(observer, unique([...roles, ...cores])), session.remaining(10000), 'M6_RUNTIME_FORCED_STOP_TIMEOUT'); record.runtimeCleanup = { ...await within(waitProductCoresStopped(observer, unique([...roles, ...cores])), session.remaining(6000), 'M6_RUNTIME_STOP_TIMEOUT'), forced: true }; }
        catch (failure) { record.cleanupErrors.push(redact(failure.message)); }
      }
      try { record.independentAfter = await witness(); } catch (error) { record.cleanupErrors.push(redact(error.message)); }
      try { record.packageUnchanged = await packageSame(bound); } catch (error) { record.cleanupErrors.push(redact(error.message)); }
      if (fixture.ids && record.applicationCleanup?.confirmed === true && record.allApplicationActorsStopped?.confirmed === true && record.runtimeCleanup?.confirmed === true) {
        try {
          await ownedData();
          const cipherOutput = join(run, plan.name + '-ciphertext.json');
          await command(process.env.PRODUCT_PYTHON ?? 'python3', ['-B', join(here, '../posix/ciphertext-snapshot.py'), '--database', join(data, 'data/profiles.db'),
            '--ids', fixture.ids.nodeId, fixture.ids.proxyId, '--output', cipherOutput], 15000);
          record.ciphertext = JSON.parse(await readFile(cipherOutput, 'utf8'));
        } catch (error) { record.cleanupErrors.push(redact(error.message)); }
      }
      if (record.cleanupErrors.length || record.pageErrors.length || record.applicationCleanup?.confirmed !== true || record.applicationCleanup?.forced === true || record.runtimeCleanup?.confirmed !== true || record.runtimeCleanup?.forced === true || record.allApplicationActorsStopped?.confirmed !== true) record.result = 'FAIL';
      // Persist actual business/cleanup observations before the independent
      // controller ACK; a controller refusal may stop this harness immediately.
      record.leaseReleaseStatus = record.result === 'PASS_LINUX_APPLICATION_STAGE' ? 'PENDING_CONTROLLER_ACK' : 'NOT_REQUESTED_STAGE_FAILED';
      await save();
      if (record.result === 'PASS_LINUX_APPLICATION_STAGE') try {
        record.leaseCleanup = await session.end(plan.name); record.leaseReleaseStatus = 'CONFIRMED';
      } catch (error) { record.cleanupErrors.push(redact(error.message)); record.result = 'FAIL'; record.leaseReleaseStatus = 'FAILED'; }
      await save();
    }
    assert.equal(record.result, 'PASS_LINUX_APPLICATION_STAGE', plan.name + ' failed; no data reset or automatic retry');
  }
  try {
    await save();
    const inputs = {}, hashes = {};
    for (const key of ['baseline','candidate','prepared','session','unpacked','appimage']) {
      inputs[key] = JSON.parse(await readFile(inherited.files[key], 'utf8')); hashes[key] = await hashFile(inherited.files[key]);
    }
    const build = inputs.baseline, candidate = inputs.candidate, aDesktop = join(build.staging.value.sourceDirectory, 'apps/desktop');
    assert.deepEqual(JSON.parse(await readFile(build.staging.marker, 'utf8')), build.staging.value);
    const actualA = await inspectLinuxPackage(build.packageDirectory, aDesktop, platformKey); assert.deepEqual(actualA.evidence, build.package);
    a = { role: 'baseline', package: actualA.evidence, bundle: build.packageDirectory, executable: actualA.executable, resources: actualA.resources };
    const actualB = await inspectProduct(resolve(projectRoot, candidate.executable), run), metadata = packagedMetadata(join(actualB.resources, 'app.asar'));
    const bBundle = dirname(actualB.executable), sqlite = join(actualB.resources, 'app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node');
    b = { role: 'candidate', package: { ...actualB.evidence, manifestSha256: actualB.evidence.runtimeManifestSha256, version: metadata.metadata.version,
      productName: metadata.metadata.productName, appId: 'com.multizen.desktop', mainSha256: metadata.mainSha256, packagedSqliteSha256: await hashFile(sqlite),
      bundleInventorySha256: inventoryHash(await linuxInventory(bBundle, platformKey)) }, bundle: bBundle, executable: actualB.executable, resources: actualB.resources };
    observer = actualB.runtime.assets;
    admitted = admission({ ...inputs, candidateInspection: b.package, hashes, environment: process.env, workspace: projectRoot, taskRunId: ctx.taskRunId,
      native: { target: platformKey, platform: process.platform, arch: process.arch, machine: machine(), node: process.versions.node, uid: process.getuid(), euid: process.geteuid() } });
    const admissionPath = join(inherited.output, 'admission.json');
    await writeFile(admissionPath, JSON.stringify(admitted, null, 2) + '\n', { flag: 'wx' });
    report.inputs = { baseline: { sourceCommit: BASELINE, package: a.package }, candidate: { sourceCommit: ctx.sourceCommit, package: b.package } };
    report.sourceSha256 = inherited.frozenSources;
    for (const [name, expected] of Object.entries(report.sourceSha256)) assert.equal(await hashFile(join(projectRoot, name)), expected);
    detailsExecutable = join(run, 'owned-process-observer'); const flags = ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror'];
    report.processObserver = { sourceSha256: await hashFile(join(projectRoot, 'scripts/xray-cross-platform/m4/product/process-observer.c')), compilerVersion: (await command('cc', ['--version'])).trim(), flags };
    await command('cc', [...flags, join(projectRoot, 'scripts/xray-cross-platform/m4/product/process-observer.c'), '-o', detailsExecutable]); report.processObserver.binarySha256 = await hashFile(detailsExecutable);
    const { build: bundleFixture } = await import(pathToFileURL(join(desktopRoot, 'node_modules/esbuild/lib/main.js'))), fixtureSource = join(desktopRoot, 'tests/fixtures/networkServers.ts'), bundle = join(run, 'network-servers.cjs');
    await bundleFixture({ entryPoints: [fixtureSource], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', define: { 'import.meta.url': JSON.stringify(pathToFileURL(fixtureSource).href) }, logLevel: 'warning' });
    const { proxyFixture } = (await import(pathToFileURL(bundle))).default;
    const key = await readFile(join(desktopRoot, 'tests/fixtures/network-test-key.pem')), cert = await readFile(join(desktopRoot, 'tests/fixtures/network-geo-cert.pem')); let geoHits = 0;
    const geo = await ownedServer(httpsServer({ key, cert }, (_request, response) => { geoHits++; response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ ip: '192.0.2.44', country_code: 'US', country_name: 'United States', timezone: 'America/New_York', city: 'M6 Fixture' })); }), managed);
    const username = 'm6-fixture', password = randomBytes(18).toString('hex'); secrets.push(password);
    const exit = await proxyFixture('socks5', { auth: { username, password }, route: request => request.host === 'ipapi.co' && request.port === 443 ? { host: '127.0.0.1', port: geo.port } : null }); managed.push(exit);
    const front = await proxyFixture('http', { route: request => request.host === 'ipapi.co' && request.port === 443 ? { host: '127.0.0.1', port: geo.port } : request.host === '127.0.0.1' && request.port === exit.port ? { host: '127.0.0.1', port: exit.port } : null }); managed.push(front);
    const peer = await xrayAppPeer({ root: desktopRoot, corePath: observer.corePath, frontPort: front.port, key, cert: await readFile(join(desktopRoot, 'tests/fixtures/network-test-cert.pem')), managed, records: report.fixtureProcesses }); secrets.push(peer.uuid);
    for (const value of report.fixtureProcesses) fixtureRoles.push({ ...await remember('independent-vless-peer', value.pid, observer.corePath, process.pid), port: Number(new URL(peer.uri).port) });
    await session.call('register-fixtures', { actors: fixtureRoles });
    const sentinel = await ownedServer(tcpServer(socket => socket.pipe(socket)), managed), caPath = join(run, 'fixture-ca.pem'); await writeFile(caPath, await readFile(join(desktopRoot, 'tests/fixtures/network-test-cert.pem')), { flag: 'wx' });
    fixture = { uri: peer.uri, username, password, front, exit, sentinel, caPath, counts: () => ({ geo: geoHits, front: front.attempts.length, exit: exit.attempts.length }) };
    // One initial task-only preference file disables unrelated automatic work;
    // business nodes, instances, routes and settings are created by public IPC.
    await writeFile(join(data, 'settings.json'), JSON.stringify({ uiLanguage: 'zh-CN', startupInitialized: true, closeToTray: false, autoUpdate: false,
      engineAutoUpdate: false, usageReporting: false, mcpHttpEnabled: false, appProxyMode: 'direct' }), { flag: 'wx' });
    session.remaining(1); // Entire input inspection and fixture setup share the original 120 seconds.
    session.setPhaseDeadline(inherited.deadline);
    // The parent rechecks every receipt before the fixed worker's separate 90-second startup.
    report.admission = await session.call('admit', { sha256: await hashFile(admissionPath) });
    for (const [index, plan] of STAGES.entries()) await stage(plan, index % 2 === 0 ? a : b, index);
    report.acceptance = assertLinuxStages(report.stages, admitted); await packageSame(a); await packageSame(b);
    for (const [name, expected] of Object.entries(report.sourceSha256)) assert.equal(await hashFile(join(projectRoot, name)), expected);
    assert.equal(await hashFile(detailsExecutable), report.processObserver.binarySha256);
    report.dataReusedWithoutReset = true; report.result = 'PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP';
  } catch (error) { report.result = 'FAIL'; report.error = redact(error.message); report.errorCode = error.errorCode ?? error.code ?? null; }
  finally {
    try { session.setPhaseDeadline(inherited.deadline); } catch (error) { report.cleanupErrors.push(redact(error.message)); }
    for (const item of [...managed].reverse()) try { await within(item.close(), session.remaining(15000), 'M6_FIXTURE_CLOSE_TIMEOUT'); } catch (error) { report.cleanupErrors.push(redact(error.message)); }
    if (observer) try { report.fixtureCleanup = await within(waitProductCoresStopped(observer, fixtureRoles), session.remaining(6000), 'M6_PEER_STOP_TIMEOUT'); } catch (error) { report.cleanupErrors.push(redact(error.message)); }
    for (const bound of [a, b].filter(Boolean)) try { await packageSame(bound); } catch (error) { report.cleanupErrors.push(redact(error.message)); }
    try { await ownedData(); } catch (error) { report.cleanupErrors.push(redact(error.message)); }
    if (report.cleanupErrors.length) report.result = 'FAIL'; report.finishedAt = new Date().toISOString(); await save(); await receipt.close(); session.dispose();
  }
  return report;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ strict: true, options: { session: { type: 'string' } } });
  const result = await runLinuxRoundtrip(values.session); console.log(JSON.stringify({ result: result.result, stages: result.stages.map(row => ({ name: row.name, result: row.result })) }));
  if (result.result !== 'PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP') process.exitCode = 1;
}
