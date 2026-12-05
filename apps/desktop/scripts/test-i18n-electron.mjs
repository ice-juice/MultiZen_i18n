import { chooseSelect, controlValue } from "./select-control.mjs";
/** Real Electron/file:// acceptance. No real user data or browser launch.
 * Run after electron-vite build and electron-builder install-app-deps.
 * Optional --executable <unpacked MultiZen.exe> tests the ASAR distribution.
 * Business UI screenshots use an explicitly injected engine-status EVENT;
 * the actual engine stays missing. This is not a browser-kernel acceptance.
 * The only product language selector is on Settings. Language changes during
 * onboarding/bootstrap/open modal tests use explicit test IPC, not UI controls.
 */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { _electron } from 'playwright-core';
import { probeMcpLanguage } from './i18n-mcp-probe.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const executableArg = process.argv.indexOf('--executable');
const executablePath = executableArg < 0 ? require('electron') : resolve(process.argv[executableArg + 1]);
const packaged = executableArg >= 0;
const evidence = resolve(root, '../../docs/audit/evidence', packaged ? 'i18n-packaged' : 'i18n-electron');
await mkdir(evidence, { recursive: true });
const data = await mkdtemp(join(tmpdir(), 'multizen-i18n-'));
const settingsPath = join(data, 'settings.json');
const portProbe = createServer();
await new Promise((resolve, reject) => { portProbe.once('error', reject); portProbe.listen(0, '127.0.0.1', resolve); });
const mcpPort = portProbe.address().port;
await new Promise(resolve => portProbe.close(resolve));
const initialSettings = { uiLanguage: 'en', autoUpdate: false, engineAutoUpdate: false, mcpHttpEnabled: true, mcpHttpPort: mcpPort };
await writeFile(settingsPath, JSON.stringify(initialSettings));
const catalogs = {};
for (const language of ['en', 'zh-CN', 'zh-TW']) {
  catalogs[language] = {};
  for (const ns of ['common', 'onboarding', 'profiles', 'shell', 'native', 'app']) {
    catalogs[language][ns] = JSON.parse(await readFile(join(root, 'src/shared/i18n/locales', language, `${ns}.json`), 'utf8'));
  }
}
const report = { schemaVersion: 2, languageSelectorPlacement: 'settings-only', uiLanguageSelectorEntries: ['settings'], testLanguageEvents: [], packaged, startedAt: new Date().toISOString(), checks: [], screenshots: [], boundaries: ['Windows only', 'No browser engine downloaded/launched', 'Native dialog options intercepted; OS-controlled dialog chrome not asserted', 'Business UI uses engine-status event fixture; persisted profiles/settings and language IPC are real', 'Onboarding/bootstrap/open-modal language changes are explicit test IPC events; those surfaces have no product language selector', '125%/150% are Electron content zoom, not Windows display DPI changes'] };
const errors = [];
const requests = [];
let app;
let page;
let logs = '';
let currentLanguage = 'en';
function check(name) { report.checks.push(name); console.log(`PASS ${name}`); }
async function launch() {
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_SKIP_ENGINE_BOOTSTRAP: '1', MULTIZEN_NO_TELEMETRY: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  app = await _electron.launch({ executablePath, args: packaged ? [] : [root], cwd: root, env, timeout: 60000 });
  // The existing app references web fonts/flag CSS. Block renderer HTTP so
  // translation and usability are exercised without those optional assets.
  await app.context().route(/^https?:/, route => route.abort('internetdisconnected'));
  app.process().stdout?.on('data', chunk => { logs += chunk.toString(); });
  app.process().stderr?.on('data', chunk => { logs += chunk.toString(); });
  page = await app.firstWindow({ timeout: 30000 });
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
  page.on('console', message => { if (message.text().includes('[i18n] Missing message:')) errors.push(message.text()); });
  await page.waitForFunction(() => !!window.multizen?.language && !document.querySelector('[role="status"][aria-label="MultiZen"]') && !!document.documentElement.lang);
  assert.match(page.url(), /^file:/);
  const facts = await app.evaluate(({ app }) => ({ version: process.versions.electron, packaged: app.isPackaged, userData: app.getPath('userData') }));
  assert.equal(facts.userData.toLowerCase(), data.toLowerCase());
  assert.equal(facts.packaged, packaged);
  report.runtime = { electron: facts.version, packaged: facts.packaged, protocol: 'file:' };
}
async function waitLanguage(language) {
  await page.waitForFunction(lng => document.documentElement.lang === lng, language);
  currentLanguage = language;
}
async function select(language) {
  const controls = page.getByRole('combobox', { name: catalogs[currentLanguage].common.language.label, exact: true });
  await controls.waitFor({ state: 'visible' });
  assert.equal(await controls.count(), 1, 'Settings exposes exactly one language selector');
  assert.equal(await page.locator('.drag-region select, .drag-region [role=combobox]').count(), 0, 'TopBar has no language selector');
  await chooseSelect(controls, language);
  const snapshot = await page.evaluate(() => window.multizen.language.get());
  await waitLanguage(snapshot.resolvedLanguage);
  assert.equal(snapshot.preference, language);
}
async function setLanguageForTest(language, context) {
  // Exercise a real main-process broadcast while preserving the current screen
  // and focus. This is deliberate test instrumentation, not a second UI entry.
  const next = await page.evaluate(lng => window.multizen.language.set(lng), language);
  await waitLanguage(next.resolvedLanguage);
  assert.equal(next.preference, language);
  report.testLanguageEvents.push({ context, language, source: 'explicit-test-ipc' });
}
async function assertNoLanguageSelector(surface) {
  assert.equal(await page.getByRole('combobox', { name: catalogs[currentLanguage].common.language.label, exact: true }).count(), 0, `${surface} has no language selector`);
}
async function openSettings() {
  await page.getByRole('button', { name: catalogs[currentLanguage].shell.settings, exact: true }).click();
  const control = page.getByRole('combobox', { name: catalogs[currentLanguage].common.language.label, exact: true });
  await control.waitFor({ state: 'visible' });
  assert.equal(await control.count(), 1, 'only Settings contains the language selector');
  assert.equal(await page.locator('.drag-region select, .drag-region [role=combobox]').count(), 0, 'TopBar has no language selector');
}
async function openProfiles() {
  await page.getByTitle(`${catalogs[currentLanguage].shell.profiles} · ⌘1`, { exact: true }).click();
  await assertNoLanguageSelector('Profiles and TopBar');
}
async function snapshot(name) {
  const filename = `${name}.png`;
  await page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.all(document.getAnimations().filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation => animation.finished.catch(() => {})));
  });
  // Electron capturePage uses the native framebuffer. Playwright screenshots
  // can crop to CSS viewport pixels when Electron content zoom is non-1.
  const dataUrl = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toDataURL());
  await writeFile(join(evidence, filename), Buffer.from(dataUrl.split(',')[1], 'base64'));
  report.screenshots.push(filename);
}
async function fixtureReady() {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('chromium:status', { kind: 'dev-system', binaryPath: 'TEST-UI-ONLY-NO-BROWSER' }));
  await page.getByText(catalogs[currentLanguage].onboarding.setup.missing, { exact: true }).waitFor({ state: 'hidden' });
}
async function lockedSettings() {
  if (process.platform !== 'win32') return;
  // Real Windows share-mode lock: permits reads, denies delete/rename/write.
  // Pass the exact temporary filename as environment data, never shell code.
  const lock = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "$f=[System.IO.File]::Open($env:MULTIZEN_LOCK_TEST_FILE,[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::Read); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); [Console]::ReadLine() | Out-Null; $f.Dispose()"], {
    env: { ...process.env, MULTIZEN_LOCK_TEST_FILE: settingsPath }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Windows lock helper timeout')), 10000);
      lock.once('error', error => { clearTimeout(timeout); reject(error); });
      lock.once('exit', code => { clearTimeout(timeout); reject(new Error(`Windows lock helper exited early: ${code}`)); });
      lock.stdout.on('data', chunk => { if (chunk.toString().includes('LOCKED')) { clearTimeout(timeout); resolve(); } });
    });
    const before = await page.evaluate(() => window.multizen.language.get());
    const stored = await readFile(settingsPath, 'utf8');
    const target = before.preference === 'en' ? 'zh-CN' : 'en';
    await chooseSelect(page.getByRole('combobox', { name: catalogs[currentLanguage].common.language.label, exact: true }), target);
    await page.getByRole('alert').filter({ hasText: catalogs[currentLanguage].common.language.saveFailed }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.multizen.language.get()), before);
    assert.equal(await readFile(settingsPath, 'utf8'), stored);
    assert.equal(await page.locator('html').getAttribute('lang'), currentLanguage);
    assert.equal(await page.getByText(catalogs[currentLanguage].common.language.saved, { exact: true }).count(), 0);
    check('real Windows file lock rejects persistence; disk/main/renderer unchanged, no false success');
  } finally {
    if (lock.exitCode === null && lock.signalCode === null) {
      const stopped = once(lock, 'exit');
      const shutdownTimeout = setTimeout(() => lock.kill(), 3000);
      lock.stdin.end('\n');
      await stopped.finally(() => clearTimeout(shutdownTimeout));
    }
  }
}
try {
  await launch();
  check('real contextBridge + file:// renderer, isolated userData');
  await assertNoLanguageSelector('first-run onboarding');
  for (const language of ['zh-CN', 'zh-TW', 'en']) {
    await setLanguageForTest(language, 'onboarding');
    await page.getByText(catalogs[language].onboarding.welcome, { exact: true }).waitFor();
    await assertNoLanguageSelector('first-run onboarding');
    await snapshot(`onboarding-${language}`);
    const menu = await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.map(item => item.label));
    assert.ok(menu.includes(catalogs[language].native.menu.file));
  }
  check('first-run has no selector; explicit test IPC retranslates onboarding and actual native application menu in three languages');
  await page.getByRole('button', { name: catalogs.en.onboarding.continue, exact: true }).click();
  await page.getByText(catalogs.en.onboarding.nameTitle, { exact: true }).waitFor();
  await snapshot('onboarding-name-en');
  const onboardingName = page.locator('input');
  await onboardingName.fill('验收-profile-UNCHANGED');
  await setLanguageForTest('zh-TW', 'onboarding-name-draft');
  assert.equal(await controlValue(onboardingName), '验收-profile-UNCHANGED');
  await page.getByRole('button', { name: catalogs['zh-TW'].onboarding.create, exact: true }).click();
  await page.getByText(catalogs['zh-TW'].onboarding.setup.missing, { exact: true }).waitFor();
  await assertNoLanguageSelector('missing-engine bootstrap');
  await setLanguageForTest('zh-CN', 'missing-engine-bootstrap');
  await page.getByText(catalogs['zh-CN'].onboarding.setup.missing, { exact: true }).waitFor();
  await snapshot('bootstrap-zh-CN');
  assert.equal((await page.evaluate(() => window.multizen.chromium.status())).kind, 'missing');
  await assertNoLanguageSelector('missing-engine bootstrap');
  check('first-run draft retained; missing-engine overlay has no selector and retranslates on explicit test IPC');
  await fixtureReady();
  await assertNoLanguageSelector('main Profiles screen and TopBar');
  await openSettings();
  check('Settings is the sole product language selector; TopBar, onboarding and bootstrap contain none');
  await lockedSettings();
  await select('en');
  check('language save recovers after real file lock released');
  const keyboardSelect = page.getByRole('combobox', { name: catalogs.en.common.language.label, exact: true });
  await keyboardSelect.focus();
  await keyboardSelect.press('End');
  await page.keyboard.press('Enter');
  await waitLanguage('zh-TW');
  const changedSelect = page.getByRole('combobox', { name: catalogs['zh-TW'].common.language.label, exact: true });
  assert.equal(await controlValue(changedSelect), 'zh-TW');
  await changedSelect.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('role') !== 'combobox'), true);
  check('language select supports keyboard selection, commit and Tab traversal');
  const profiles = await page.evaluate(() => window.multizen.profiles.list());
  assert.equal(profiles.length, 1);
  const profileBefore = await page.evaluate(id => window.multizen.profiles.get(id), profiles[0].id);
  assert.equal(profileBefore.name, '验收-profile-UNCHANGED');
  await select('en');
  await openProfiles();
  await page.getByRole('button', { name: /^New profile/ }).click();
  const draft = page.getByPlaceholder(catalogs.en.profiles.placeholder.name, { exact: true });
  await draft.fill('Draft 未保存 <script>literal</script>');
  await draft.focus();
  await page.evaluate(() => { window.__languageDraftNode = document.activeElement; });
  await assertNoLanguageSelector('new-profile dialog');
  await setLanguageForTest('zh-TW', 'open-new-profile-draft');
  assert.equal(await controlValue(page.getByPlaceholder(catalogs['zh-TW'].profiles.placeholder.name)), 'Draft 未保存 <script>literal</script>');
  assert.equal(await page.evaluate(() => window.__languageDraftNode === document.activeElement && window.__languageDraftNode.isConnected), true);
  await snapshot('draft-zh-TW');
  check('explicit test language IPC event preserves new-profile input node, focus and unsaved draft; dialog has no language selector');
  for (const language of ['en', 'zh-CN', 'zh-TW']) {
    await setLanguageForTest(language, 'open-profile-section-coverage');
    for (const section of ['browser', 'fingerprint', 'extensions']) {
      await page.getByRole('dialog').getByRole('button', { name: catalogs[language].profiles.section[section], exact: true }).click();
      await snapshot(`profile-${section}-${language}`);
    }
    await page.getByRole('dialog').getByRole('button', { name: catalogs[language].profiles.field.proxy, exact: true }).click();
    await snapshot(`profile-proxy-${language}`);
  }
  check('business form sections render locally in all three languages');
  await page.getByRole('button', { name: catalogs['zh-TW'].profiles.action.cancel, exact: true }).click();
  // Exercise bridge failure serialization without network/launching a browser.
  const failure = await page.evaluate(async () => {
    try { await window.multizen.profiles.update('i18n-nonexistent', { name: 'x' }); return null; }
    catch (error) { return error.message; }
  });
  assert.match(failure, /MULTIZEN_UI_ERROR:/);
  assert.match(failure, /PROFILE_UPDATE_FAILED/);
  check('real contextBridge rejection retains machine-readable UI error code');
  await app.evaluate(({ dialog }) => {
    globalThis.__i18nDialog = null;
    dialog.showOpenDialog = async (...args) => {
      globalThis.__i18nDialog = args.at(-1);
      return { canceled: true, filePaths: [] };
    };
  });
  await openSettings();
  for (const language of ['en', 'zh-CN', 'zh-TW']) {
    await select(language);
    const result = await page.evaluate(() => window.multizen.profiles.importArchive('test-passphrase'));
    assert.equal(result.reason, 'cancelled');
    const options = await app.evaluate(() => globalThis.__i18nDialog);
    assert.equal(options.title, catalogs[language].native.archive.import);
    assert.equal(options.buttonLabel, catalogs[language].native.open);
    assert.equal(options.filters[0].name, catalogs[language].native.archive.filter);
  }
  check('native import-dialog application strings follow current language; cancellation protocol stable');
  report.mcp = await probeMcpLanguage(page, language => select(language));
  check('real authenticated local MCP tools/list, schemas and read-only/error responses unchanged across languages');
  for (const [width, height, zoom] of [[1280, 800, 1], [900, 600, 1], [1280, 800, 1.25], [1280, 800, 1.5]]) {
    await app.evaluate(({ BrowserWindow }, size) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setSize(size.width, size.height);
      window.webContents.setZoomFactor(size.zoom);
    }, { width, height, zoom });
    for (const language of ['en', 'zh-CN', 'zh-TW']) {
      await select(language);
      // Every user-driven language change goes through the sole Settings entry.
      await select(language === 'en' ? 'zh-CN' : 'en');
      await select(language);
      const control = page.getByRole('combobox', { name: catalogs[language].common.language.label, exact: true });
      await control.scrollIntoViewIfNeeded();
      const bounds = await control.boundingBox();
      const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= viewport.width + 1 && bounds.y + bounds.height <= viewport.height + 1, 'language settings selector stays reachable');
      await snapshot(`settings-${language}-${width}x${height}-${zoom}`);
    }
  }
  check('three languages at 900x600/1280x800 and content zoom 125%/150%; settings language control reachable');
  const profileAfter = await page.evaluate(id => window.multizen.profiles.get(id), profiles[0].id);
  assert.deepEqual(profileAfter, profileBefore);
  check('persisted profile including fingerprint/locale/timezone untouched by all language changes');
  await select('system');
  const systemSnapshot = await page.evaluate(() => window.multizen.language.get());
  assert.equal(systemSnapshot.preference, 'system');
  assert.ok(['en', 'zh-CN', 'zh-TW'].includes(systemSnapshot.resolvedLanguage));
  await select('zh-TW');
  const saved = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(saved.uiLanguage, 'zh-TW');
  for (const field of ['autoUpdate', 'engineAutoUpdate', 'mcpHttpEnabled', 'mcpHttpPort']) assert.equal(saved[field], initialSettings[field]);
  check('system preference resolves; language-only writes preserve unrelated settings');
  await app.close();
  app = null;
  await launch();
  await waitLanguage('zh-TW');
  const restarted = await page.evaluate(() => window.multizen.language.get());
  assert.equal(restarted.preference, 'zh-TW');
  // The persisted navigation section may still be Settings underneath the
  // blocking bootstrap overlay. Its sole selector is legitimate; the overlay
  // and TopBar themselves must not expose another language entry.
  const restartedBootstrap = page.locator('.fixed').filter({ has: page.getByText(catalogs['zh-TW'].onboarding.setup.missing, { exact: true }) });
  await restartedBootstrap.waitFor({ state: 'visible' });
  assert.equal(await restartedBootstrap.getByRole('combobox', { name: catalogs['zh-TW'].common.language.label, exact: true }).count(), 0, 'restarted bootstrap overlay has no language selector');
  assert.equal(await page.locator('.drag-region select, .drag-region [role=combobox]').count(), 0, 'restarted TopBar has no language selector');
  assert.ok(await page.getByRole('combobox', { name: catalogs['zh-TW'].common.language.label, exact: true }).count() <= 1, 'at most the Settings selector exists beneath bootstrap');
  assert.deepEqual(await page.evaluate(id => window.multizen.profiles.get(id), profiles[0].id), profileBefore);
  check('actual application restart retains language and identical profile data');
  assert.deepEqual(errors, []);
  assert.deepEqual(requests.filter(url => /locales|translations|\.json(?:\?|$)/i.test(url)), []);
  check('renderer HTTP blocked; no translation-resource request, missing-message diagnostics or page exceptions');
  report.result = 'PASS';
} catch (error) {
  report.result = 'FAIL';
  report.failure = error.stack || String(error);
  if (page && !page.isClosed()) {
    await snapshot('failure').catch(() => {});
    await writeFile(join(evidence, 'failure-dom.txt'), await page.locator('body').innerText().catch(() => '')).catch(() => {});
  }
  process.exitCode = 1;
  console.error(error);
} finally {
  if (app) await app.close().catch(() => {});
  report.finishedAt = new Date().toISOString();
  report.pageErrors = errors;
  report.rendererHttpRequests = requests;
  await writeFile(join(evidence, 'result.json'), JSON.stringify(report, null, 2));
  await writeFile(join(evidence, 'runtime.log'), logs);
  const allowedParent = resolve(tmpdir()) + sep;
  if (!resolve(data).startsWith(allowedParent) || !data.split(sep).at(-1).startsWith('multizen-i18n-')) throw new Error('Unsafe temp cleanup target');
  await rm(data, { recursive: true, force: true });
}
