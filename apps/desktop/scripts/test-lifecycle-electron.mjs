import { controlValue } from "./select-control.mjs";
/** Windows lifecycle acceptance against real Electron or --executable <unpacked exe>.
 * Only task-owned temporary userData, random loopback ports and UUID-named login
 * entries are used. Build/rebuild/package beforehand; this script does none.
 */
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm, lstat, readdir, cp, realpath } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve, join, sep, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createServer, connect as connectSocket } from 'node:net';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron } from 'playwright-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

if (process.platform !== 'win32') throw new Error('This acceptance script requires Windows; it does not certify macOS/Linux lifecycle behavior.');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const executableIndex = process.argv.indexOf('--executable');
if (executableIndex >= 0 && !process.argv[executableIndex + 1]) throw new Error('Missing --executable value');
const packaged = executableIndex >= 0;
const executablePath = packaged ? resolve(process.argv[executableIndex + 1]) : require('electron');
const engineCacheIndex = process.argv.indexOf('--engine-cache');
if (engineCacheIndex >= 0 && !process.argv[engineCacheIndex + 1]) throw new Error('Missing --engine-cache value');
const engineCache = engineCacheIndex >= 0 ? resolve(process.argv[engineCacheIndex + 1]) : null;
const evidence = resolve(root, '../../docs/audit/evidence', packaged ? 'lifecycle-packaged' : 'lifecycle-electron');
await mkdir(evidence, { recursive: true });
const catalog = {};
for (const ns of ['onboarding', 'settings', 'shell', 'native']) {
  catalog[ns] = JSON.parse(await readFile(join(root, 'src/shared/i18n/locales/en', `${ns}.json`), 'utf8'));
}
const report = {
  packaged, startedAt: new Date().toISOString(), checks: [], screenshots: [],
  kernel: { requested: !!engineCache, result: 'SKIP', reason: 'No engine cache supplied' },
  boundaries: [
    'Windows only; OS logout/reboot and installer/update execution are not exercised',
    'No browser engine downloaded or launched; browser-process survival is not certified',
    'Native BrowserWindow.close and app activate are exercised; no physical tray mouse click is claimed',
    'Native application-menu Quit callback is invoked programmatically',
    'Startup test only adds/removes UUID acceptance entries; production MultiZen entry is untouched',
    'Startup flag launch is simulated; a real Windows sign-in is not performed',
    'Business UI receives a test engine-status event; actual engine remains missing',
  ],
};
const sessions = [];
const workspaces = [];
const pageErrors = [];
let mcp;
let activeSession;
let stage = 'prepare';
function check(name) { report.checks.push(name); console.log(`PASS ${name}`); }
function within(parent, child) {
  const path = relative(resolve(parent), resolve(child));
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}
async function noLinksTree(directory) {
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe cache directory');
  for (const name of await readdir(directory)) {
    const candidate = join(directory, name);
    const entry = await lstat(candidate);
    if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) throw new Error('Unsupported cache entry');
    if (entry.isDirectory()) await noLinksTree(candidate);
  }
}
async function fileHash(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
async function copyEngineCache(owned) {
  if (!engineCache) return false;
  const target = join(owned.data, 'chromium', 'cloakbrowser');
  assert.ok(within(owned.data, target));
  try {
    const rootStat = await lstat(engineCache);
    const manifestPath = join(engineCache, 'current.json');
    const manifestStat = await lstat(manifestPath);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !manifestStat.isFile() || manifestStat.isSymbolicLink() || manifestStat.size > 65536) throw new Error('Unsafe cache metadata');
    const raw = await readFile(manifestPath, 'utf8');
    const metadata = JSON.parse(raw);
    if (typeof metadata.version !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(metadata.version) || metadata.version === '.' || metadata.version === '..') throw new Error('Invalid cache version segment');
    if (typeof metadata.binaryRelative !== 'string' || !metadata.binaryRelative || isAbsolute(metadata.binaryRelative) || /[\x00-\x1f:]/.test(metadata.binaryRelative)) throw new Error('Invalid binary path');
    const sourceVersion = resolve(engineCache, metadata.version);
    const sourceBinary = resolve(sourceVersion, metadata.binaryRelative);
    if (!within(engineCache, sourceVersion) || !within(sourceVersion, sourceBinary)) throw new Error('Cache path escapes version');
    await noLinksTree(sourceVersion);
    if (!(await lstat(sourceBinary)).isFile() || !within(await realpath(sourceVersion), await realpath(sourceBinary))) throw new Error('Invalid cached executable');
    const destinationVersion = join(target, metadata.version);
    const destinationBinary = resolve(destinationVersion, metadata.binaryRelative);
    if (!within(target, destinationVersion) || !within(destinationVersion, destinationBinary)) throw new Error('Unsafe copy target');
    await mkdir(target, { recursive: true });
    await cp(sourceVersion, destinationVersion, { recursive: true, dereference: false, verbatimSymlinks: true, force: false, errorOnExist: true });
    await noLinksTree(destinationVersion);
    const [beforeHash, copiedHash] = await Promise.all([fileHash(sourceBinary), fileHash(destinationBinary)]);
    if (beforeHash !== copiedHash || await readFile(manifestPath, 'utf8') !== raw) throw new Error('Cache changed while copying');
    await writeFile(join(target, 'current.json'), raw, { flag: 'wx' });
    owned.engineBinary = destinationBinary;
    report.kernel = { requested: true, result: 'PENDING', cacheCopied: true, version: metadata.version, executableSha256: copiedHash };
    return true;
  } catch {
    // Source never changes. Remove only our checked temporary destination; no
    // junction/hardlink shortcut and no user's profiles are read or copied.
    await rm(target, { recursive: true, force: true }).catch(() => {});
    report.kernel = { requested: true, result: 'SKIP', reason: 'Specified engine cache was unavailable, unsafe, changed during copy, or could not be copied' };
    return false;
  }
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code !== 'ESRCH'; }
}
async function connectMcp(info) {
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', info.mcpHttpUrl), {
    requestInit: { headers: { Authorization: `Bearer ${info.mcpAuthToken}` } },
    fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
  });
  const client = new Client({ name: 'multizen-lifecycle-acceptance', version: '1.0.0' }, { capabilities: {} });
  client.onerror = () => {};
  await client.connect(transport, { timeout: 10000 });
  return client;
}
async function poll(observe, accept, description, timeout = 15000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await observe();
    if (accept(value)) return value;
    await delay(75);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${description}`);
}
async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}
async function workspace() {
  const data = await mkdtemp(join(tmpdir(), 'multizen-lifecycle-'));
  const owned = { data, port: await reservePort(), acceptanceName: `MultiZen.Acceptance-${randomUUID()}`, loginMayExist: false };
  workspaces.push(owned);
  await writeFile(join(data, 'settings.json'), JSON.stringify({
    uiLanguage: 'en', closeToTray: true, autoUpdate: false, engineAutoUpdate: false,
    mcpHttpEnabled: true, mcpHttpPort: owned.port,
  }));
  return owned;
}
function environment(owned) {
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: owned.data, MULTIZEN_SKIP_ENGINE_BOOTSTRAP: '1',
    MULTIZEN_NO_TELEMETRY: '1', MULTIZEN_STARTUP_TEST_NAME: owned.acceptanceName };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  return env;
}
function launchArgs(extra = []) { return [...(packaged ? [] : [root]), ...extra]; }
async function launch(owned, extra = []) {
  owned.loginMayExist = true; // first-run defaults may register before a launch reply
  const app = await _electron.launch({ executablePath, args: launchArgs(extra), cwd: root, env: environment(owned), timeout: 45000 });
  const session = { app, owned, page: null, child: app.process(), browserPids: [], browserLaunchAttempted: false };
  sessions.push(session);
  activeSession = session;
  session.exited = new Promise(resolve => {
    if (session.child.exitCode !== null || session.child.signalCode !== null) resolve();
    else session.child.once('exit', resolve);
  });
  await app.context().route(/^https?:/, route => route.abort('internetdisconnected'));
  const page = await app.firstWindow({ timeout: 30000 });
  session.page = page;
  page.setDefaultTimeout(15000);
  page.on('pageerror', () => pageErrors.push('renderer exception')); // never retain token-bearing diagnostics
  await page.waitForFunction(() => !!window.multizen?.startup && !!window.multizen?.settings);
  await page.waitForFunction(() => document.documentElement.lang === 'en');
  assert.match(page.url(), /^file:/);
  const facts = await app.evaluate(({ app }) => ({ userData: app.getPath('userData'), packaged: app.isPackaged, electron: process.versions.electron }));
  assert.equal(facts.userData.toLowerCase(), owned.data.toLowerCase());
  assert.equal(facts.packaged, packaged);
  report.electron = facts.electron;
  return session;
}
async function windowState(session) {
  return session.app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(window => !window.isDestroyed());
    return window ? { id: window.id, webContentsId: window.webContents.id, visible: window.isVisible(), destroyed: window.isDestroyed() } : null;
  });
}
async function hideByClose(session) {
  await session.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  return poll(() => windowState(session), value => value !== null && !value.visible, 'close hides main window');
}
async function activate(session) {
  await session.app.evaluate(({ app }) => app.emit('activate'));
  return poll(() => windowState(session), value => value?.visible, 'activate restores main window');
}
async function screenshot(session, filename) {
  const dataUrl = await session.app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toDataURL());
  await writeFile(join(evidence, filename), Buffer.from(dataUrl.split(',')[1], 'base64'));
  report.screenshots.push(filename);
}
function isAlive(session) { return session.child.exitCode === null && session.child.signalCode === null; }
async function waitExited(session) {
  await poll(async () => !isAlive(session), Boolean, 'owned application exits', 20000);
  await session.exited;
}
async function portOpen(port) {
  return new Promise(resolve => {
    const socket = connectSocket({ host: '127.0.0.1', port });
    const finish = value => { socket.destroy(); resolve(value); };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(1000, () => finish(false));
  });
}
async function assertPortClosed(port) {
  await poll(() => portOpen(port), value => !value, 'MCP port closes after true exit');
}
async function cleanupLoginEntry(session) {
  // Native API fallback is scoped by the exact UUID entry, even if preload or
  // service readback failed. Never clear all entries or touch the MultiZen name.
  assert.match(session.owned.acceptanceName, /^MultiZen\.Acceptance-[0-9a-f-]{36}$/);
  const removed = await session.app.evaluate(({ app }, name) => {
    const options = { path: process.execPath, args: ['--multizen-startup'] };
    app.setLoginItemSettings({ ...options, name, openAtLogin: false, enabled: false });
    return !app.getLoginItemSettings(options).launchItems.some(item => item.name === name);
  }, session.owned.acceptanceName);
  assert.equal(removed, true, 'only owned acceptance login entry is absent');
  session.owned.loginMayExist = false;
}
async function nativeQuit(session) {
  await session.app.evaluate(({ app }) => { setTimeout(() => app.quit(), 0); });
  await waitExited(session);
}
async function menuQuit(session) {
  const found = await session.app.evaluate(({ Menu, BrowserWindow }, label) => {
    function find(items) {
      for (const item of items) {
        if (item.role === 'quit' || item.label === label) return item;
        const nested = item.submenu && find(item.submenu.items);
        if (nested) return nested;
      }
      return null;
    }
    const item = find(Menu.getApplicationMenu()?.items ?? []);
    if (!item || typeof item.click !== 'function') return false;
    setTimeout(() => item.click(item, BrowserWindow.getAllWindows()[0], {}), 0);
    return true;
  }, catalog.native.menu.quit);
  assert.equal(found, true, 'native Quit menu callback exists');
  await waitExited(session);
  await assertPortClosed(session.owned.port);
}

try {
  stage = 'launch isolated main app';
  const primaryData = await workspace();
  const kernelCopied = await copyEngineCache(primaryData);
  const primary = await launch(primaryData);
  assert.equal((await primary.page.evaluate(() => window.multizen.settings.get())).closeToTray, true);
  await poll(() => primary.page.evaluate(() => window.multizen.startup.get()), status => status.supported && status.enabled && !status.errorCode, 'first-run default login enabled');
  await cleanupLoginEntry(primary);
  await poll(() => windowState(primary), value => value?.visible, 'ordinary launch is visible');
  check('isolated file:// app starts visibly with close-to-tray enabled');
  check('first-run login startup defaults on through an isolated UUID OS item; entry then removed for explicit toggle tests');

  stage = 'connect background MCP';
  const info = await primary.page.evaluate(() => window.multizen.system.info());
  assert.equal(info.mcpHttpUrl, `http://127.0.0.1:${primaryData.port}`);
  assert.equal(typeof info.mcpAuthToken, 'string');
  mcp = await connectMcp(info);
  const baseline = await mcp.callTool({ name: 'list_profiles', arguments: {} }, undefined, { timeout: 10000 });
  assert.ok(!baseline.isError);

  stage = 'preserve real onboarding draft across twenty close/restore cycles';
  await primary.page.getByRole('button', { name: catalog.onboarding.continue, exact: true }).click();
  const draft = primary.page.getByRole('textbox', { name: catalog.onboarding.nameLabel, exact: true });
  await draft.fill('后台草稿-preserved-未提交');
  const originalWindow = await windowState(primary);
  for (let cycle = 0; cycle < 20; cycle++) {
    const hidden = await hideByClose(primary);
    assert.equal(hidden.id, originalWindow.id);
    assert.equal(hidden.webContentsId, originalWindow.webContentsId);
    if (cycle === 0 || cycle === 19) {
      const response = await fetch(new URL('/healthz', info.mcpHttpUrl), { headers: { Authorization: `Bearer ${info.mcpAuthToken}` }, signal: AbortSignal.timeout(5000), redirect: 'error' });
      assert.equal(response.status, 200);
      await response.arrayBuffer();
      const current = await mcp.callTool({ name: 'list_profiles', arguments: {} }, undefined, { timeout: 10000 });
      assert.equal(createHash('sha256').update(JSON.stringify(current)).digest('hex'), createHash('sha256').update(JSON.stringify(baseline)).digest('hex'));
    }
    const restored = await activate(primary);
    assert.equal(restored.id, originalWindow.id);
    assert.equal(restored.webContentsId, originalWindow.webContentsId);
    assert.equal(await controlValue(draft), '后台草稿-preserved-未提交');
  }
  check('20 native closes hide without destroying window/webContents or losing the real form draft');
  check('authenticated HTTP health and read-only MCP calls continue while hidden');
  await mcp.close();
  mcp = null;

  stage = 'same userData second instance activates original';
  await hideByClose(primary);
  const secondaryProcess = spawn(executablePath, launchArgs(), { cwd: root, env: environment(primaryData), windowsHide: true, stdio: 'ignore' });
  const duplicateExit = new Promise((resolve, reject) => { secondaryProcess.once('exit', code => resolve(code)); secondaryProcess.once('error', reject); });
  void duplicateExit.catch(() => {});
  try {
    await poll(async () => secondaryProcess.exitCode !== null || secondaryProcess.signalCode !== null, Boolean, 'duplicate process exits without creating a window', 12000);
    assert.equal(await duplicateExit, 0);
  } finally {
    if (secondaryProcess.exitCode === null && secondaryProcess.signalCode === null) secondaryProcess.kill();
  }
  const afterDuplicate = await poll(() => windowState(primary), value => value?.visible, 'second launch wakes original');
  assert.equal(afterDuplicate.id, originalWindow.id);
  assert.equal(afterDuplicate.webContentsId, originalWindow.webContentsId);
  assert.equal(await controlValue(draft), '后台草稿-preserved-未提交');
  check('same-userData second executable exits and restores the original window');

  stage = 'independent userData does not contend with primary';
  const independentData = await workspace();
  const independent = await launch(independentData);
  assert.ok(isAlive(primary) && isAlive(independent));
  assert.notEqual(primary.child.pid, independent.child.pid);
  assert.equal(await portOpen(primaryData.port), true);
  assert.equal(await portOpen(independentData.port), true);
  await cleanupLoginEntry(independent);
  await nativeQuit(independent);
  await assertPortClosed(independentData.port);
  assert.equal(await portOpen(primaryData.port), true);
  activeSession = primary;
  check('different temporary userData instances remain isolated and cleanly release their own ports');

  stage = 'create test-owned lifecycle profile';
  await draft.fill('Lifecycle-acceptance-profile');
  await primary.page.getByRole('button', { name: catalog.onboarding.create, exact: true }).click();
  const profiles = await poll(() => primary.page.evaluate(() => window.multizen.profiles.list()), profiles => profiles.length === 1, 'test-owned profile persisted');
  if (kernelCopied) {
    stage = 'load copied cached engine and launch isolated about:blank profile';
    const engine = await primary.page.evaluate(() => window.multizen.chromium.retry());
    assert.equal(engine.kind, 'ready');
    assert.equal(resolve(engine.binaryPath).toLowerCase(), resolve(primaryData.engineBinary).toLowerCase());
    assert.ok(within(primaryData.data, engine.binaryPath));
    await primary.page.evaluate(id => window.multizen.profiles.update(id, { startUrl: 'about:blank', engine: 'cloakbrowser' }), profiles[0].id);
    primary.browserLaunchAttempted = true;
    const launched = await primary.page.evaluate(id => window.multizen.profiles.launch(id), profiles[0].id);
    assert.ok(Number.isInteger(launched.pid) && launched.pid > 0 && launched.pid !== primary.child.pid);
    primary.browserPids.push(launched.pid);
    report.kernel.browserPid = launched.pid;
    report.kernel.launched = true;
    report.boundaries = report.boundaries.filter(text => !text.startsWith('No browser engine') && !text.startsWith('Business UI receives'));
    report.boundaries.push('Real copied CloakBrowser runs only a temporary profile at about:blank; fingerprint accuracy and account workflows are not tested');
    stage = 'real browser survives hidden UI and serves MCP list_tabs';
    const beforeHide = await windowState(primary);
    await hideByClose(primary);
    assert.equal(pidAlive(launched.pid), true);
    mcp = await connectMcp(info);
    const tabs = await mcp.callTool({ name: 'list_tabs', arguments: { profile_id: profiles[0].id } }, undefined, { timeout: 10000 });
    assert.ok(!tabs.isError);
    assert.equal(pidAlive(launched.pid), true);
    report.kernel.backgroundMcpListTabs = true;
    report.kernel.backgroundTabsSha256 = createHash('sha256').update(JSON.stringify(tabs)).digest('hex');
    await mcp.close();
    mcp = null;
    const shown = await activate(primary);
    assert.equal(shown.id, beforeHide.id);
    assert.equal(shown.webContentsId, beforeHide.webContentsId);
    check('real copied CloakBrowser PID survives hidden app; authenticated MCP list_tabs responds and same window restores');
  } else {
    await primary.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('chromium:status', { kind: 'dev-system', binaryPath: 'TEST-UI-ONLY-NO-BROWSER' }));
  }
  await primary.page.getByText(catalog.onboarding.setup.missing, { exact: true }).waitFor({ state: 'hidden' });
  await primary.page.getByRole('button', { name: catalog.shell.settings, exact: true }).click();
  const trayCheckbox = primary.page.getByRole('checkbox', { name: catalog.settings.lifecycle.closeToTray, exact: true });
  const loginCheckbox = primary.page.getByRole('checkbox', { name: catalog.settings.lifecycle.startAtLogin, exact: true });
  await trayCheckbox.waitFor({ state: 'visible' });
  await loginCheckbox.waitFor({ state: 'visible' });
  assert.equal(await trayCheckbox.isChecked(), true);
  await poll(() => loginCheckbox.isEnabled(), Boolean, 'isolated native login control ready');

  stage = 'native login item enable/readback/disable';
  const initialStartup = await primary.page.evaluate(() => window.multizen.startup.get());
  assert.deepEqual(initialStartup, { supported: true, enabled: false });
  primaryData.loginMayExist = true; // set before OS mutation; a thrown reply can be uncertain
  await loginCheckbox.click();
  await poll(() => primary.page.evaluate(() => window.multizen.startup.get()), status => status.enabled === true && !status.errorCode, 'native login registration readback');
  await poll(() => loginCheckbox.isChecked(), Boolean, 'login checkbox reflects verified enable');
  await trayCheckbox.scrollIntoViewIfNeeded();
  await screenshot(primary, 'settings-tray-and-login-enabled.png');
  await loginCheckbox.click();
  await poll(() => primary.page.evaluate(() => window.multizen.startup.get()), status => status.enabled === false && !status.errorCode, 'native login removal readback');
  await cleanupLoginEntry(primary);
  await screenshot(primary, 'settings-tray-enabled-login-disabled.png');
  report.startup = { isolatedName: primaryData.acceptanceName, enableReadback: true, disableReadback: true, removed: true };
  check('Settings controls operate the exact UUID Windows login item and remove it; production entry untouched');

  stage = 'disable close-to-tray then close really exits';
  await trayCheckbox.click();
  await poll(() => primary.page.evaluate(() => window.multizen.settings.get()), settings => settings.closeToTray === false, 'close-to-tray false persisted');
  await primary.app.evaluate(({ BrowserWindow }) => { setTimeout(() => BrowserWindow.getAllWindows()[0].close(), 0); });
  await waitExited(primary);
  await assertPortClosed(primaryData.port);
  if (primary.browserPids.length) {
    await poll(async () => primary.browserPids.every(pid => !pidAlive(pid)), Boolean, 'owned browser PID exits with application', 15000);
    report.kernel.browserExitedWithApp = true;
    report.kernel.result = 'PASS';
    check('true app exit also closes the real test-owned browser process');
  }
  check('disabling close-to-tray makes window close terminate app and release MCP port');

  stage = 'startup-flag hidden launch and explicit menu Quit';
  const persisted = JSON.parse(await readFile(join(primaryData.data, 'settings.json'), 'utf8'));
  await writeFile(join(primaryData.data, 'settings.json'), JSON.stringify({ ...persisted, closeToTray: true }));
  const startup = await launch(primaryData, ['--multizen-startup']);
  assert.equal((await startup.page.evaluate(() => window.multizen.startup.get())).enabled, false, 'later launch does not re-enable an externally removed login item');
  const hiddenStartup = await windowState(startup);
  assert.ok(hiddenStartup && !hiddenStartup.visible, 'startup argument loads a ready hidden window');
  assert.equal(await portOpen(primaryData.port), true);
  await activate(startup);
  assert.equal((await windowState(startup)).id, hiddenStartup.id);
  await cleanupLoginEntry(startup);
  await menuQuit(startup);
  check('startup argument starts hidden; activate restores it and native Quit exits despite close-to-tray');
  assert.deepEqual(pageErrors, []);
  report.result = 'PASS';
} catch {
  // Do not serialize native/SDK errors that could carry auth headers or paths.
  report.result = 'FAIL';
  report.failure = `Lifecycle acceptance failed at: ${stage}`;
  if (report.kernel.result === 'PENDING') report.kernel.result = 'FAIL';
  process.exitCode = 1;
  console.error(report.failure);
  if (activeSession && isAlive(activeSession)) await screenshot(activeSession, 'failure.png').catch(() => {});
} finally {
  if (mcp) await mcp.close().catch(() => {});
  for (const registrationWorkspace of workspaces.filter(owned => owned.loginMayExist)) {
    let cleanupSession = sessions.find(session => session.owned === registrationWorkspace && isAlive(session));
    try {
      if (!cleanupSession) cleanupSession = await launch(registrationWorkspace);
      await cleanupLoginEntry(cleanupSession);
      report.loginCleanup = 'owned UUID entry verified absent';
    } catch {
      report.result = 'FAIL';
      report.loginCleanup = 'FAILED: manual removal of the reported acceptance entry is required';
      (report.acceptanceEntriesNeedingCleanup ??= []).push(registrationWorkspace.acceptanceName);
      process.exitCode = 1;
    }
  }
  for (const session of [...sessions].reverse()) {
    if (!isAlive(session)) continue;
    try { await nativeQuit(session); }
    catch {
      if (session.browserLaunchAttempted && (!session.browserPids.length || session.browserPids.some(pidAlive))) {
        (report.browserCleanupFailures ??= []).push({ appPid: session.child.pid, browserPids: session.browserPids.filter(pidAlive), reason: 'Normal application quit did not reclaim owned browser; parent left alive for safe recovery' });
        report.result = 'FAIL';
        process.exitCode = 1;
        continue;
      }
      // Last resort only targets the exact child process created by this script.
      // Do not terminate any browser/Electron process by image name or wildcard.
      session.child.kill();
      await poll(async () => !isAlive(session), Boolean, 'owned test process stops', 5000).catch(() => {});
      report.forcedOwnedCleanup = true;
      report.result = 'FAIL';
      process.exitCode = 1;
    }
  }
  for (const session of sessions.filter(session => session.browserPids.length)) {
    const gone = await poll(async () => session.browserPids.every(pid => !pidAlive(pid)), Boolean, 'owned browser cleanup', 10000).then(() => true, () => false);
    if (!gone) {
      (report.browserCleanupFailures ??= []).push({ appPid: session.child.pid, browserPids: session.browserPids.filter(pidAlive), reason: 'Owned browser still alive after application cleanup; no process-name kill was attempted' });
      report.result = 'FAIL';
      process.exitCode = 1;
    }
  }
  report.finishedAt = new Date().toISOString();
  report.pageErrors = pageErrors;
  for (const owned of workspaces) {
    const target = resolve(owned.data);
    const allowedParent = resolve(tmpdir()) + sep;
    if (!target.startsWith(allowedParent) || !target.split(sep).at(-1).startsWith('multizen-lifecycle-')) throw new Error('Unsafe temporary cleanup target');
    if (sessions.some(session => session.owned === owned && (isAlive(session) || session.browserPids.some(pidAlive))) || owned.loginMayExist) {
      report.preservedFailedCleanup = true;
      continue;
    }
    await rm(target, { recursive: true, force: true }).catch(() => { report.temporaryCleanupDeferred = true; });
  }
  await writeFile(join(evidence, 'result.json'), JSON.stringify(report, null, 2));
  // Stop the runner after recording an incomplete cleanup instead of hanging on
  // an owned app that still needs graceful recovery. Do not kill its browsers.
  if (report.browserCleanupFailures?.length) process.exit(1);
}
