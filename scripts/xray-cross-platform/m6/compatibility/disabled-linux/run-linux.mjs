/** Genuine declared-policy B -> D -> B in the already accepted Linux private session. */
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
import { inspectProcess, captureApplicationProcesses, captureProductCores, waitProductCoresStopped,
  waitApplicationProcessesStopped, terminateApplicationProcesses, projectRoot, desktopRoot } from '../../../m4/product/support.mjs';
import { credentialFreeChildEnvironment } from '../roundtrip-contract.mjs';
import { requireNativeContext } from '../posix/contract.mjs';
import { hashFile, hashBytes, inventoryHash, inside } from '../posix/mac-package.mjs';
import { inspectCurrentLinux, compareAdmittedPackages, linuxInventory } from './package-contract.mjs';
import { admission, CONTRACT } from './admission.mjs';
import { validateLinuxRuntime } from './runtime-contract.mjs';
import { snapshotPrimary, assertPrimaryUnchanged, assertLinuxDerivedSource } from './source-variant.mjs';
import { connectSession, monotonic } from '../linux/roundtrip-session.mjs';
import { invokePublic, preservedState, successful, explicitlyDisabled, assertInstanceState, assertRefusedEnableState, assertProbe, observeRefusalQueue, CIPHERTEXT_HELPER_SHA256 } from '../disabled/runtime-contract.mjs';

const here = dirname(fileURLToPath(import.meta.url)), portable = value => relative(projectRoot, value).split(sep).join('/');
const MAX_REPORT = 8 * 1024 * 1024;
export async function runLinuxDisabled(sessionPath) {
  const session = await connectSession(sessionPath), { context: ctx, receipt: inherited } = session;
  assert.equal(ctx.scenario, 'B-D-B'); assert.equal(inherited.owner.kind, 'M6_LINUX_DISABLED_OWNED_DATA');
  assert.ok(inherited.deadline - monotonic() <= 1000);
  const platformKey = process.platform + '-' + process.arch;
  requireNativeContext({ target: platformKey, platform: process.platform, arch: process.arch, machine: machine(), node: process.versions.node, environment: process.env });
  const run = inherited.taskDirectory, data = inherited.dataDirectory, owner = inherited.owner;
  const output = join(inherited.output, 'runtime.json'), receipt = await reserveReceipt(output);
  session.setPhaseDeadline(inherited.admissionDeadline);
  const managed = [], secrets = [], fixtureRoles = [];
  const report = { schemaVersion: 1, platformKey, sourceCommit: ctx.sourceCommit, runId: ctx.runId, runAttempt: ctx.runAttempt, sessionId: ctx.sessionId, taskRunId: ctx.taskRunId, result: 'RUNNING', startedAt: new Date().toISOString(), secretEditingCalled: false, environmentOverrideUsed: false,
    stages: [], fixtureProcesses: [], cleanupErrors: [], databaseEditedByHarness: false, dataResetBetweenStages: false,
    installerSemverUpgradeTested: false, browserEnginesLaunched: false, uiRendererSandboxAccepted: false,
    privateSessionClosure: 'DEFERRED_TO_M5_OUTER_GATE',
    scope: 'Native Linux same-session B-D-B declared policy with public IPC and real authentication; not installer/browser upgrade acceptance.',
    ciphertextScope: 'Supplementary unchanged ciphertext check only because this scenario makes no credential edits or re-encryption calls; actual product traffic remains primary.' };
  const redact = value => secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), String(value));
  let saveQueue = Promise.resolve(), observer, detailsExecutable, fixture, configuredState, a, b, admitted, preparation, primaryRuntime;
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
        const path = await realpath(child.executable), host = path === join(product.resources, 'xray/xray-host'), core = path === join(product.resources, 'xray/xray');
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
      pageErrors: [], teardownPageErrors: [], cleanupErrors: [], runtimeRoles: [], runtimeAbsence: [] };
    report.stages.push(record); let app, page, actors = [], roles = [], cores = [], unresponsive = false, closing = false, forcedAttempted = false;
    async function forcedCleanup() {
      assert.equal(forcedAttempted, false); forcedAttempted = true;
      record.forcedActorCleanup = { attempted: true, scope: 'Saved owned PID/start identities only', status: 'RUNNING' };
      try { const result = await within(terminateApplicationProcesses(observer, actors), session.remaining(15000), 'M6_OWNED_CLEANUP_TIMEOUT'); Object.assign(record.forcedActorCleanup, { status: 'CONFIRMED', evidence: result }); return { ...result, forced: true }; }
      catch (error) { Object.assign(record.forcedActorCleanup, { status: 'UNKNOWN_OR_FAILED', error: redact(error.message) }); throw error; }
    }
    async function ipc(method, args = [], disabled = false) {
      const result = await step(record, 'ipc-' + method, () => page.evaluate(invokePublic, { method, args }), 30000)
        .catch(error => { if (error.errorCode === 'M6_POSIX_STAGE_TIMEOUT') unresponsive = true; throw error; });
      return disabled ? explicitlyDisabled(result) : successful(result);
    }
    async function state() { return await ipc('state'); }
    async function capture() {
      const main = actors.find(row => row.kind === 'product-main'); assert.ok(main);
      const observed = await observeApplication(main, bound); actors = unique([...actors, ...observed.applicationActors]); roles = unique([...roles, ...observed.runtimeRoles]);
      record.applicationActors = actors; record.runtimeRoles = roles;
      await session.call('register-actors', { stage: plan.name, actors: observed.allActors });
      if (plan.disabled) assert.deepEqual(observed.runtimeRoles, [], 'DECLARED_DISABLED_D_SPAWNED_RUNTIME');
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
      record.capabilities = await ipc('capabilities');
      if (!plan.disabled) record.preflight = { ok: true, value: await ipc('preflight') };
      else record.preflight = await ipc('preflight', [], true);
      if (index === 0) {
        assert.deepEqual((await state()).instances, []);
        fixture.ids = await ipc('create', [{ uri: fixture.uri, exitPort: fixture.exit.port, username: fixture.username, password: fixture.password }]);
        report.fixtureIds = fixture.ids;
      }
      let current = await state();
      if (plan.disabled) {
        const restored = assertInstanceState(current, fixture.ids, true);
        record.restoredState = { id: restored.id, enabled: restored.enabled, status: restored.status, errorCode: restored.errorCode };
        record.enableAttempt = await ipc('enable', [fixture.ids.disabledId], true);
        current = await state(); record.enableRefusalState = assertRefusedEnableState(current, fixture.ids);
      }
      const enabled = assertInstanceState(current, fixture.ids, plan.disabled, { offEnableRefused: plan.disabled });
      assert.ok(secrets.every(secret => !JSON.stringify(current).includes(secret)), 'PUBLIC_READBACK_EXPOSED_CREDENTIAL');
      record.generation = plan.disabled ? null : enabled.generation;
      if (!plan.disabled) cores = await captureProductCores(observer, current.instances);
      const beforeRequests = await capture();
      if (plan.disabled) record.runtimeAbsence.push({ phase: 'before-requests', mainIdentityVerified: true, ownedRuntimeChildren: beforeRequests.runtimeRoles });
      for (const core of cores) { const role = roles.find(row => row.pid === core.pid && row.kind === 'core'); assert.ok(role); Object.assign(role, { port: core.port, generation: core.generation }); }
      if (roles.length) await session.call('register-actors', { stage: plan.name, actors: roles });
      record.savedState = preservedState(current);
      if (index === 0) configuredState = record.savedState; else assert.deepEqual(record.savedState, configuredState);
      record.independentBefore = await witness();
      for (const profile of fixture.ids.profiles) {
        const before = fixture.counts(), failure = plan.disabled && profile.kind !== 'ordinary';
        const value = await ipc('request', [profile.id], failure);
        const observationMs = failure ? await within(observeRefusalQueue(), session.remaining(1000), 'M6_D_REFUSAL_WINDOW_TIMEOUT') : 0;
        const after = fixture.counts();
        const request = { kind: profile.kind, profileId: profile.id, outcome: failure ? 'explicit-refusal' : 'success', controlledGeoHits: after.geo - before.geo,
          xrayPeerRequests: after.front - before.front, authenticatedExitRequests: after.exit - before.exit,
          ...(failure ? { errorCode: value.errorCode, observationMs } : { geoIp: value.geo.ip, stale: value.stale }) };
        assertProbe(request, plan.disabled); record.requests.push(request);
      }
      const afterCapture = await capture();
      if (plan.disabled) record.runtimeAbsence.push({ phase: 'after-requests', mainIdentityVerified: true, ownedRuntimeChildren: afterCapture.runtimeRoles });
      const afterRequests = await state();
      assertInstanceState(afterRequests, fixture.ids, plan.disabled, { offEnableRefused: plan.disabled });
      assert.ok(secrets.every(secret => !JSON.stringify(afterRequests).includes(secret)), 'POST_REQUEST_PUBLIC_READBACK_EXPOSED_CREDENTIAL');
      assert.deepEqual(preservedState(afterRequests), record.savedState); assert.deepEqual(record.pageErrors, []);
      record.credentialReadbackAbsent = true; record.result = 'PASS_DISABLED_POLICY_STAGE';
    } catch (error) { record.result = 'FAIL'; record.error = redact(error.message); record.errorCode = error.errorCode ?? error.code ?? null; }
    finally {
      closing = true;
      try { await session.cleanup(plan.name, record.result !== 'PASS_DISABLED_POLICY_STAGE'); }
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
          assert.equal(await hashFile(join(here, '../posix/ciphertext-snapshot.py')), CIPHERTEXT_HELPER_SHA256);
          const cipherOutput = join(run, plan.name + '-ciphertext.json');
          await command(process.env.PRODUCT_PYTHON ?? 'python3', ['-B', join(here, '../posix/ciphertext-snapshot.py'), '--database', join(data, 'data/profiles.db'),
            '--ids', fixture.ids.nodeId, fixture.ids.proxyId, '--output', cipherOutput], 15000);
          record.ciphertext = JSON.parse(await readFile(cipherOutput, 'utf8'));
        } catch (error) { record.cleanupErrors.push(redact(error.message)); }
      }
      if (record.cleanupErrors.length || record.pageErrors.length || record.applicationCleanup?.confirmed !== true || record.applicationCleanup?.forced === true || record.runtimeCleanup?.confirmed !== true || record.runtimeCleanup?.forced === true || record.allApplicationActorsStopped?.confirmed !== true) record.result = 'FAIL';
      // Persist actual business/cleanup observations before the independent
      // controller ACK; a controller refusal may stop this harness immediately.
      record.leaseReleaseStatus = record.result === 'PASS_DISABLED_POLICY_STAGE' ? 'PENDING_CONTROLLER_ACK' : 'NOT_REQUESTED_STAGE_FAILED';
      await save();
      if (record.result === 'PASS_DISABLED_POLICY_STAGE') try {
        record.leaseCleanup = await session.end(plan.name); record.leaseReleaseStatus = 'CONFIRMED';
      } catch (error) { record.cleanupErrors.push(redact(error.message)); record.result = 'FAIL'; record.leaseReleaseStatus = 'FAILED'; }
      await save();
    }
    assert.equal(record.result, 'PASS_DISABLED_POLICY_STAGE', plan.name + ' failed; no data reset or automatic retry');
  }
  try {
    await save();
    const inputs = {}, hashes = {};
    for (const key of ['candidate','prepared','session','unpacked','appimage','preparation','ababGate','ababController','ababRaw']) {
      inputs[key] = JSON.parse(await readFile(inherited.files[key], 'utf8')); hashes[key] = await hashFile(inherited.files[key]);
    }
    preparation = inputs.preparation; report.disabledCommit = preparation.disabledCommit; report.preparationSha256 = hashes.preparation;
    const source = preparation.source, desktopD = join(source.staging.checkout, 'apps/desktop');
    const marker = JSON.parse(await readFile(source.staging.marker, 'utf8'));
    assert.equal(marker.baseCommit, ctx.sourceCommit); assert.equal(marker.checkout, source.staging.checkout);
    assert.equal(await hashFile(source.staging.marker), source.staging.markerSha256);
    await assertLinuxDerivedSource(source.staging.checkout, source);
    const original = JSON.parse(await readFile(inherited.files.originalBSource, 'utf8'));
    primaryRuntime = await snapshotPrimary(projectRoot, ctx.sourceCommit);
    const { nativeFiles: originalNative, ...originalSource } = original, { nativeFiles: runtimeNative, ...runtimeSource } = primaryRuntime;
    assert.deepEqual(runtimeSource, originalSource, 'PRIMARY_SOURCE_OR_REFS_CHANGED_SINCE_D_PREPARATION');
    const currentNative = new Map(runtimeNative.map(row => [row.path, row.sha256]));
    for (const row of originalNative) assert.equal(currentNative.get(row.path), row.sha256, 'PREEXISTING_NATIVE_INPUT_CHANGED_SINCE_D_PREPARATION');
    report.sourceGuardBoundary = { originalNativeFiles: originalNative.length, runtimeNativeFiles: runtimeNative.length,
      addedBetweenPreparationAndM5: runtimeNative.filter(row => !originalNative.some(old => old.path === row.path)),
      scope: 'D preparation has its own complete guard; M5 creates B before this separate complete runtime guard begins' };
    const actualB = await inspectCurrentLinux(resolve(projectRoot, inputs.candidate.executable), run);
    const actualD = await inspectCurrentLinux(preparation.executable, run, { sourceDesktop: desktopD });
    assert.deepEqual(actualD.evidence, preparation.package); compareAdmittedPackages(actualB.evidence, actualD.evidence, source);
    b = { role: 'B', package: actualB.evidence, bundle: actualB.bundle, executable: actualB.executable, resources: actualB.resources };
    a = { role: 'D', package: actualD.evidence, bundle: actualD.bundle, executable: actualD.executable, resources: actualD.resources };
    observer = actualB.runtime.assets;
    report.updater = { B: actualB.updater, D: actualD.updater };
    admitted = admission({ ...inputs, packages: { B: b.package, D: a.package }, hashes, environment: process.env, workspace: projectRoot, taskRunId: ctx.taskRunId,
      native: { target: platformKey, platform: process.platform, arch: process.arch, machine: machine(), node: process.versions.node, uid: process.getuid(), euid: process.geteuid() } });
    const admissionPath = join(inherited.output, 'admission.json');
    await writeFile(admissionPath, JSON.stringify(admitted, null, 2) + '\n', { flag: 'wx' });
    report.inputs = { B: { sourceCommit: ctx.sourceCommit, package: b.package }, D: { sourceCommit: report.disabledCommit, package: a.package } };
    report.packageInventories = { before: { B: b.package.bundleInventorySha256, D: a.package.bundleInventorySha256 } };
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
    for (const [index, plan] of CONTRACT.stages.entries()) await stage(plan, plan.disabled ? a : b, index);
    await packageSame(a); await packageSame(b);
    for (const [name, expected] of Object.entries(report.sourceSha256)) assert.equal(await hashFile(join(projectRoot, name)), expected);
    assert.equal(await hashFile(detailsExecutable), report.processObserver.binarySha256);
    report.dataReusedWithoutReset = true; report.result = 'PENDING_FIXTURE_CLEANUP';
  } catch (error) { report.result = 'FAIL'; report.error = redact(error.message); report.errorCode = error.errorCode ?? error.code ?? null; }
  finally {
    try { session.setPhaseDeadline(inherited.deadline); } catch (error) { report.cleanupErrors.push(redact(error.message)); }
    for (const item of [...managed].reverse()) try { await within(item.close(), session.remaining(15000), 'M6_FIXTURE_CLOSE_TIMEOUT'); } catch (error) { report.cleanupErrors.push(redact(error.message)); }
    if (observer) try { report.fixtureReclamation = await within(waitProductCoresStopped(observer, fixtureRoles), session.remaining(6000), 'M6_PEER_STOP_TIMEOUT'); } catch (error) { report.cleanupErrors.push(redact(error.message)); }
    for (const bound of [a, b].filter(Boolean)) try { await packageSame(bound); } catch (error) { report.cleanupErrors.push(redact(error.message)); }
    try { await ownedData(); } catch (error) { report.cleanupErrors.push(redact(error.message)); }
    try {
      if (primaryRuntime) { await assertPrimaryUnchanged(projectRoot, primaryRuntime); await assertLinuxDerivedSource(preparation.source.staging.checkout, preparation.source); report.sourceGuardsVerified = true; }
      if (a && b) report.packageInventories.after = { B: inventoryHash(await linuxInventory(b.bundle, platformKey)), D: inventoryHash(await linuxInventory(a.bundle, platformKey)) };
      if (report.result === 'PENDING_FIXTURE_CLEANUP' && !report.cleanupErrors.length) {
        report.validation = validateLinuxRuntime(report, admitted); report.result = report.validation.status;
      }
    } catch (error) { report.cleanupErrors.push(redact(error.message)); }
    if (report.cleanupErrors.length || report.result !== 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP') report.result = 'FAIL';
    report.finishedAt = new Date().toISOString(); await save(); await receipt.close(); session.dispose();
  }
  return report;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ strict: true, options: { session: { type: 'string' } } });
  const result = await runLinuxDisabled(values.session); console.log(JSON.stringify({ result: result.result, stages: result.stages.map(row => ({ name: row.name, result: row.result })) }));
  if (result.result !== 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP') process.exitCode = 1;
}
