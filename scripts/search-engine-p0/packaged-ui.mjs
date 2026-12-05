import { controlValue, chooseSelect, readSelectOptions } from "../../apps/desktop/scripts/select-control.mjs";
import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Real packaged application, IPC, HTTP MCP and browser. No engine-ready fixture,
// renderer API replacement, simulated launch or existing profile data is used.
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const desktop = join(repo, 'apps/desktop');
const require = createRequire(join(desktop, 'package.json'));
const { _electron } = require('playwright-core');
function argument(name, required = false) {
  const index = process.argv.indexOf(name), value = index < 0 ? undefined : process.argv[index + 1];
  if (required && (!value || !isAbsolute(value))) throw Error(`${name} requires an absolute path`);
  return value;
}
const manifestPath = argument('--manifest', true);
const previousArgument = argument('--previous-executable');
if (previousArgument && !isAbsolute(previousArgument)) throw Error('--previous-executable requires an absolute path');
const previousExecutable = previousArgument ? resolve(previousArgument) : undefined;
const skipBrowserLaunch = process.argv.includes('--skip-browser-launch');
const runtimeReportPath = argument('--runtime-report');
const runtimeReport = runtimeReportPath ? JSON.parse(await readFile(runtimeReportPath, 'utf8')) : undefined;
if (runtimeReport) {
  assert.ok(!skipBrowserLaunch && !previousExecutable, 'Runtime-only mode cannot skip launch or run the previous package');
  assert.match(runtimeReport.runtime ?? '', /^scripts\/search-engine-p0\/\.runtime\/ui-[0-9A-Za-z-]+$/);
  assert.ok(runtimeReport.finishedAt && !runtimeReport.cleanupFailure && runtimeReport.originalEngineUnchanged, 'Prior owned run must have completed and cleaned up');
}
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
assert.ok(isAbsolute(manifest.executable), 'Manifest must identify an absolute executable');
const sourceCache = resolve(argument('--engine-cache') ?? join(process.env.APPDATA, 'MultiZen/chromium/cloakbrowser'));
const runId = `ui-${new Date().toISOString().replaceAll(/[^0-9TZ]/g, '')}-${randomUUID().slice(0, 8)}`;
const runtime = runtimeReport ? resolve(repo, runtimeReport.runtime) : join(repo, 'scripts/search-engine-p0/.runtime', runId);
const data = join(runtime, 'user-data');
const evidence = join(repo, 'docs/audit/evidence/search-engine-p4', runId);
await mkdir(data, { recursive: true }); await mkdir(evidence, { recursive: true });
const portable = path => relative(repo, path).replaceAll('\\', '/');
async function hash(path) {
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(path)) digest.update(bytes);
  return digest.digest('hex');
}
const report = {
  startedAt: new Date().toISOString(), checks: [], screenshots: [], pageErrors: [],
  mode: runtimeReport ? 'runtime-only' : skipBrowserLaunch ? 'ui-without-browser-launch' : 'full',
  ...(runtimeReport ? { priorUIEvidence: relative(repo, resolve(runtimeReportPath)).replaceAll('\\', '/') } : {}),
  manifest: portable(manifestPath), runtime: portable(runtime), packaged: false,
  boundaries: [
    'Independent userData and copied CloakBrowser cache; original installed files and all existing profiles are untouched.',
    'Application update traffic uses a deliberately unavailable loopback proxy; profile uses its independent direct network setting.',
    'UI actions use the packaged renderer; state assertions and setup use real preload IPC; external edits use actual authenticated HTTP MCP.',
    'CloakBrowser running-state checks launch the real packaged driver. No mocked readiness or launch results are injected.',
    'This test does not enter search keywords in a native browser address bar, claim Internet search-result reachability, test Camoufox UI launch, or install the NSIS artifact.',
  ],
};
let app, page, locale = 'en', token, mcpUrl, rpcId = 0;
let processOutput = '', processOutputTruncated = false;
function captureAppOutput(label) {
  const child = app.process();
  for (const stream of ['stdout', 'stderr']) child[stream]?.on('data', chunk => {
    const line = `[${new Date().toISOString()} ${label} ${stream}] ${chunk.toString()}`;
    const remaining = 10_000_000 - processOutput.length;
    if (line.length > remaining) processOutputTruncated = true;
    if (remaining > 0) processOutput += line.slice(0, remaining);
  });
}
const ownedProfiles = new Set();
const messages = {};
for (const language of ['en', 'zh-CN', 'zh-TW']) {
  messages[language] = {};
  for (const ns of ['profiles', 'settings', 'common', 'shell']) messages[language][ns] = JSON.parse(await readFile(join(desktop, 'src/shared/i18n/locales', language, `${ns}.json`), 'utf8'));
}
const current = () => messages[locale];
const check = (name, detail) => { report.checks.push({ name, ...(detail ? { detail } : {}) }); console.log(`PASS ${name}`); };
const stage = name => console.log(`STAGE ${new Date().toISOString()} ${name}`);
async function snapshot(name, target = page) {
  const path = join(evidence, `${name}.png`);
  await target.screenshot({ path }); report.screenshots.push(portable(path));
}
async function safeClose() {
  if (!app) return;
  if (page && !page.isClosed()) for (const id of ownedProfiles) {
    await page.evaluate(id => window.multizen.profiles.close(id), id).catch(() => {});
  }
  await app.close(); app = undefined; page = undefined;
}
async function launch() {
  stage('launch current packaged app');
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_NO_TELEMETRY: '1' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL; delete env.MULTIZEN_SKIP_ENGINE_BOOTSTRAP;
  app = await _electron.launch({ executablePath: manifest.executable, cwd: dirname(manifest.executable), args: [], env, timeout: 60000 });
  captureAppOutput('current-package');
  report.packaged = await app.evaluate(({ app }) => app.isPackaged);
  assert.equal(report.packaged, true);
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), data);
  page = await app.firstWindow(); page.setDefaultTimeout(25000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 1000));
  await page.waitForFunction(() => !!window.multizen?.profiles?.searchState);
  const info = await page.evaluate(() => window.multizen.system.info());
  report.version = info.appVersion; token = info.mcpAuthToken; mcpUrl = info.mcpHttpUrl;
  assert.ok(token && mcpUrl, 'The real HTTP MCP server must be running');
  await page.waitForFunction(async () => (await window.multizen.chromium.status()).kind === 'ready', null, { timeout: 60000 });
  const engine = await page.evaluate(() => window.multizen.chromium.status());
  assert.ok(engine.binaryPath.startsWith(data), 'Engine must run from the independent copied cache');
  report.engine = { kind: engine.kind, version: engine.version, binary: portable(engine.binaryPath) };
}
async function launchPrevious() {
  stage('launch previous packaged app');
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_NO_TELEMETRY: '1' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL; delete env.MULTIZEN_SKIP_ENGINE_BOOTSTRAP;
  app = await _electron.launch({ executablePath: previousExecutable, cwd: dirname(previousExecutable), args: [], env, timeout: 60000 });
  captureAppOutput('previous-package');
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), true);
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), data);
  page = await app.firstWindow(); page.setDefaultTimeout(25000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.waitForFunction(() => !!window.multizen?.profiles);
  stage('previous packaged app IPC ready');
  report.previous.version = (await page.evaluate(() => window.multizen.system.info())).appVersion;
}
async function section(name) {
  await page.getByTitle(`${current().shell[name]} · ⌘${name === 'settings' ? ',' : '1'}`, { exact: true }).click();
}
const dialog = () => page.getByRole('dialog');
const searchSelect = () => dialog().getByRole('combobox', { name: current().profiles.search.label, exact: true });
const globalSelect = () => page.getByRole('combobox', { name: current().settings.search.label, exact: true });
async function expectChoice(locator, value) {
  await locator.waitFor();
  await page.waitForFunction(({ label, value }) => [...document.querySelectorAll('select, [role="combobox"]')].some(select => {
    const labelNode = select.id ? document.querySelector(`label[for="${CSS.escape(select.id)}"]`) : select.closest('label');
    return (select.getAttribute('aria-label') === label || labelNode?.textContent.includes(label)) && select.value === value && !select.matches(':disabled');
  }), { label: await locator.evaluate(select => select.getAttribute('aria-label') ?? (select.labels?.[0]?.textContent.trim() ?? '')), value });
  assert.equal(await controlValue(locator), value);
}
async function expectRoster(locator, unmanaged = false) {
  const options = await readSelectOptions(locator);
  assert.deepEqual(options.map(option => option.value), [...(unmanaged ? ['unmanaged'] : []), 'google', 'bing', 'duckduckgo']);
  assert.ok(!options.some(option => /baidu|百度/i.test(option.text)));
}
async function saveGlobal(provider) {
  await chooseSelect(globalSelect(), provider); await expectChoice(globalSelect(), provider);
  assert.equal((await page.evaluate(() => window.multizen.settings.get())).defaultSearchProvider, provider);
}
async function openEditor(name) {
  await section('profiles'); await page.getByText(name, { exact: true }).first().click();
  await dialog().getByRole('button', { name: current().profiles.section.browser, exact: true }).click();
  await searchSelect().waitFor();
}
async function closeEditor() { await dialog().getByRole('button', { name: current().shell.close, exact: true }).click(); await dialog().waitFor({ state: 'hidden' }); }
async function saveChoice(id, provider) {
  await chooseSelect(searchSelect(), provider ?? 'unmanaged'); await expectChoice(searchSelect(), provider ?? 'unmanaged');
  await page.waitForFunction(async ({ id, provider }) => {
    const value = await window.multizen.profiles.searchState(id);
    return value.managed === (provider !== null) && (provider === null || value.savedProvider === provider);
  }, { id, provider });
}
async function rpc(method, params) {
  const response = await fetch(`${mcpUrl}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }), signal: AbortSignal.timeout(60000) });
  assert.equal(response.status, 200, `HTTP MCP ${method} response status`);
  const body = await response.json(); assert.ok(!body.error, JSON.stringify(body.error)); return body.result;
}
async function tool(name, args) {
  const result = await rpc('tools/call', { name, arguments: args });
  const data = JSON.parse(result.content.find(value => value.type === 'text').text);
  assert.ok(!result.isError, `MCP ${name} failed: ${JSON.stringify(data)}`); return data;
}
async function browserStateChecks(profile) {
  stage('launch a real browser profile');
  const launched = await page.evaluate(id => window.multizen.profiles.launch(id), profile.id);
  assert.equal(launched.id, profile.id);
  let state = await page.evaluate(id => window.multizen.profiles.searchState(id), profile.id);
  report.realLaunch = { engine: 'cloakbrowser', profileId: profile.id, application: state.application };
  assert.equal(state.isRunning, true);
  assert.equal(state.application.state, 'applied', `Actual packaged search result: ${JSON.stringify(state.application)}`);
  assert.equal(state.application.actualProvider, 'google');
  await dialog().getByText(current().profiles.search.state.applied.replace('{{provider}}', 'Google'), { exact: true }).waitFor();
  assert.equal(await dialog().getByRole('button', { name: /CloakBrowser/ }).isDisabled(), true);
  check('actual packaged Chromium driver launches the isolated browser, reads back Google and locks engine changes');
  await saveChoice(profile.id, 'bing');
  await dialog().getByText(current().profiles.search.nextLaunch, { exact: true }).waitFor();
  state = await page.evaluate(id => window.multizen.profiles.searchState(id), profile.id);
  assert.equal(state.savedProvider, 'bing'); assert.equal(state.application.actualProvider, 'google'); assert.equal(state.appliesOnNextLaunch, true);
  await snapshot('running-next-launch-en', dialog());
  check('saving Bing during a real Google browser session preserves the actual launch snapshot and shows next-launch timing');
  await saveChoice(profile.id, null);
  await dialog().getByText(current().profiles.search.nextUnmanaged, { exact: true }).waitFor();
  state = await page.evaluate(id => window.multizen.profiles.searchState(id), profile.id);
  assert.equal(state.managed, false); assert.equal(state.application.actualProvider, 'google');
  await snapshot('running-cancelled-en', dialog());
  await page.evaluate(id => window.multizen.profiles.close(id), profile.id);
  await dialog().getByText(current().profiles.search.unmanagedHint, { exact: true }).waitFor();
  state = await page.evaluate(id => window.multizen.profiles.searchState(id), profile.id);
  assert.equal(state.isRunning, false); assert.equal(state.application.state, 'unmanaged'); assert.equal(state.lastAttempt, undefined);
  check('cancelling search management keeps this real launch snapshot until close, then displays unmanaged without a stale applied claim');
}
let originalHashes, cache, legacy;
try {
  stage('verify package and original engine identity');
  report.executableSha256 = await hash(manifest.executable);
  assert.equal(report.executableSha256, manifest.executableSha256);
  const asarPath = join(dirname(manifest.executable), 'resources/app.asar');
  report.asarSha256 = await hash(asarPath);
  const asar = require('@electron/asar');
  const mainPath = asar.listPackage(asarPath).find(path => path.replaceAll('\\', '/').endsWith('/out/main/index.js'))?.replace(/^[/\\]/, '');
  assert.ok(mainPath, 'Packaged main entry must exist');
  report.sourceSha256 = createHash('sha256').update(asar.extractFile(asarPath, mainPath)).digest('hex');
  assert.equal(report.sourceSha256, manifest.sourceSha256);
  cache = JSON.parse(await readFile(join(sourceCache, 'current.json'), 'utf8'));
  assert.match(cache.version, /^[0-9A-Za-z.+_-]+$/);
  assert.equal(cache.binaryRelative, 'chrome.exe');
  originalHashes = {};
  for (const name of ['chrome.exe', 'chrome.dll', 'resources.pak']) originalHashes[name] = await hash(join(sourceCache, cache.version, name));
  if (runtimeReport) {
    for (const [name, value] of Object.entries(originalHashes)) assert.equal(await hash(join(data, 'chromium/cloakbrowser', cache.version, name)), value);
    await launch();
    const profile = await page.evaluate(name => window.multizen.profiles.create({ name, engine: 'cloakbrowser', startUrl: 'about:blank', searchProvider: 'google' }), `P4 runtime ${runId}`);
    ownedProfiles.add(profile.id); report.runtimeProfileId = profile.id;
    await page.reload(); await page.waitForFunction(() => !!window.multizen?.profiles?.searchState);
    for (const language of ['en', 'zh-CN', 'zh-TW']) {
      await section('settings');
      await chooseSelect(page.getByRole('combobox', { name: current().common.language.label, exact: true }), language);
      locale = language; await expectChoice(globalSelect(), 'duckduckgo'); await expectRoster(globalSelect());
      const searchRow = page.getByText(current().settings.search.title, { exact: true }).locator('../..');
      await searchRow.scrollIntoViewIfNeeded(); await snapshot(`settings-${language}`, searchRow);
      await openEditor(profile.name); await expectChoice(searchSelect(), 'google'); await expectRoster(searchSelect(), true);
      await dialog().getByText(current().profiles.search.nextLaunch, { exact: true }).waitFor();
      await snapshot(`editor-${language}`, dialog()); await closeEditor();
    }
    check('current package independently rechecks three-language settings and pending-profile controls with exact provider roster');
    await section('settings'); await chooseSelect(page.getByRole('combobox', { name: current().common.language.label, exact: true }), 'en'); locale = 'en';
    await openEditor(profile.name); await expectChoice(searchSelect(), 'google');
    await browserStateChecks(profile);
    assert.deepEqual(report.pageErrors, []); check('packaged renderer has no uncaught page errors');
    report.result = 'PASS';
  } else {
  const ownedCache = join(data, 'chromium/cloakbrowser'); await mkdir(ownedCache, { recursive: true });
  stage('copy engine into independent userData');
  await cp(join(sourceCache, cache.version), join(ownedCache, cache.version), { recursive: true, force: false, errorOnExist: true });
  stage('independent engine copy ready');
  await writeFile(join(ownedCache, 'current.json'), JSON.stringify(cache));
  const reservation = createServer(); await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  await writeFile(join(data, 'settings.json'), JSON.stringify({ uiLanguage: 'en', autoUpdate: false, engineAutoUpdate: false, mcpHttpEnabled: true, mcpHttpPort: port, closeToTray: false, startupInitialized: true, appProxyMode: 'manual', appProxyUrl: 'http://127.0.0.1:1' }));
  if (previousExecutable) {
    const oldAsar = join(dirname(previousExecutable), 'resources/app.asar');
    const oldMainPath = asar.listPackage(oldAsar).find(path => path.replaceAll('\\', '/').endsWith('/out/main/index.js'))?.replace(/^[/\\]/, '');
    assert.ok(oldMainPath);
    const oldMain = asar.extractFile(oldAsar, oldMainPath).toString('utf8');
    assert.ok(oldMain.includes('MULTIZEN_USER_DATA_DIR'), 'Previous package must support isolated data');
    report.previous = { executable: portable(previousExecutable), executableSha256: await hash(previousExecutable), asarSha256: await hash(oldAsar),
      sourceSha256: createHash('sha256').update(oldMain).digest('hex') };
    await launchPrevious();
    legacy = await page.evaluate(() => window.multizen.profiles.create({ name: 'P4 legacy', startUrl: 'about:blank', searchProvider: 'historical-reserved' }));
    ownedProfiles.add(legacy.id); assert.equal(legacy.searchProvider, 'historical-reserved');
    assert.equal(legacy.searchProviderManaged, undefined);
    await safeClose();
    check('actual previous package creates a legacy reserved search value in independent userData');
    report.boundaries.push('Previous-package compatibility checks catalog metadata only. No browser profile-format rollback or old Camoufox launch is claimed.');
  }
  await launch();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('textbox', { name: 'Profile name', exact: true }).fill('P4 onboarding');
  await page.getByRole('button', { name: 'Create profile', exact: true }).click();
  await section('settings'); await expectChoice(globalSelect(), 'google'); await expectRoster(globalSelect());
  const initial = await page.evaluate(() => window.multizen.profiles.list());
  assert.equal(initial.length, legacy ? 2 : 1);
  const onboarded = initial.find(profile => profile.name === 'P4 onboarding'); assert.ok(onboarded); ownedProfiles.add(onboarded.id);
  assert.equal((await page.evaluate(id => window.multizen.profiles.get(id), onboarded.id)).searchProvider, 'google');
  check('packaged first run loads missing global preference as Google and onboarding snapshots Google through actual IPC');

  if (legacy) {
    const migrated = await page.evaluate(id => window.multizen.profiles.get(id), legacy.id);
    assert.equal(migrated.searchProviderManaged, false); assert.equal(migrated.searchProvider, 'historical-reserved');
    await openEditor(legacy.name); await expectChoice(searchSelect(), 'unmanaged');
    await dialog().getByRole('button', { name: current().profiles.section.general, exact: true }).click();
    await dialog().locator('input[data-autofocus]').fill('P4 legacy renamed');
    await page.waitForFunction(async id => (await window.multizen.profiles.get(id)).name === 'P4 legacy renamed', legacy.id);
    const edited = await page.evaluate(id => window.multizen.profiles.get(id), legacy.id);
    assert.equal(edited.searchProviderManaged, false); assert.equal(edited.searchProvider, 'historical-reserved');
    await closeEditor(); await section('settings');
    check('new package migrates a real old profile to unmanaged and an ordinary UI name edit preserves its unknown reserved search string');
  }

  await saveGlobal('bing'); await section('profiles');
  await page.getByRole('button', { name: current().profiles.action.new }).click();
  await dialog().getByPlaceholder(current().profiles.placeholder.name, { exact: true }).fill('P4 UI Bing');
  await dialog().getByRole('button', { name: current().profiles.section.browser, exact: true }).click();
  await expectChoice(searchSelect(), 'bing'); await expectRoster(searchSelect());
  await dialog().getByPlaceholder('https://duckduckgo.com/', { exact: true }).fill('about:blank');
  await snapshot('new-profile-en', dialog());
  await dialog().getByRole('button', { name: current().profiles.action.create, exact: true }).click(); await dialog().waitFor({ state: 'hidden' });
  const profiles = await page.evaluate(() => window.multizen.profiles.list());
  const created = profiles.find(profile => profile.name === 'P4 UI Bing'); assert.ok(created); ownedProfiles.add(created.id);
  let stored = await page.evaluate(id => window.multizen.profiles.get(id), created.id);
  assert.equal(stored.searchProvider, 'bing'); assert.equal(stored.searchProviderManaged, true); assert.equal(stored.startUrl, 'about:blank');
  check('settings UI saves Bing and new-profile UI snapshots it with only three options while preserving independent about:blank start page');
  await section('settings'); await saveGlobal('duckduckgo');
  assert.equal((await page.evaluate(id => window.multizen.profiles.get(id), created.id)).searchProvider, 'bing');
  check('changing the global default does not change an existing profile');

  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'multizen-packaged-search-ui', version: '1' } });
  const schema = await rpc('tools/list', {});
  assert.deepEqual(schema.tools.find(entry => entry.name === 'create_profile').inputSchema.properties.search_provider.enum, ['google', 'bing', 'duckduckgo']);
  await openEditor(created.name); await expectChoice(searchSelect(), 'bing'); await expectRoster(searchSelect(), true);
  await tool('update_profile', { profile_id: created.id, search_provider: 'google' });
  await expectChoice(searchSelect(), 'google');
  assert.equal((await tool('get_profile_search', { profile_id: created.id })).search.savedProvider, 'google');
  check('real HTTP MCP search update refreshes an already-open editor through the production notification');

  let state;
  if (!skipBrowserLaunch) {
    await browserStateChecks(created);
  } else {
    report.unexecuted = ['Real Chromium launch/application, running-state changes and cancellation snapshot are deferred until the packaged adapter issue is resolved.'];
    await saveChoice(created.id, null);
    await dialog().getByText(current().profiles.search.unmanagedHint, { exact: true }).waitFor();
    check('stopped profile cancellation uses actual IPC and displays unmanaged');
  }
  await dialog().getByRole('button', { name: current().profiles.section.general, exact: true }).click();
  const renamed = 'P4 UI unmanaged';
  await dialog().locator('input[data-autofocus]').fill(renamed);
  await page.waitForFunction(async ({ id, name }) => (await window.multizen.profiles.get(id)).name === name, { id: created.id, name: renamed });
  stored = await page.evaluate(id => window.multizen.profiles.get(id), created.id);
  assert.equal(stored.searchProviderManaged, false); assert.equal(stored.searchProvider, undefined); assert.equal(stored.startUrl, 'about:blank');
  await closeEditor();
  check('ordinary metadata autosave preserves cancelled management and the independent start page');

  for (const language of ['en', 'zh-CN', 'zh-TW']) {
    await section('settings');
    await chooseSelect(page.getByRole('combobox', { name: current().common.language.label, exact: true }), language);
    locale = language; await expectChoice(globalSelect(), 'duckduckgo'); await expectRoster(globalSelect());
    const searchRow = page.getByText(current().settings.search.title, { exact: true }).locator('../..');
    await searchRow.scrollIntoViewIfNeeded(); await snapshot(`settings-${language}`, searchRow);
    await openEditor(renamed); await expectChoice(searchSelect(), 'unmanaged'); await expectRoster(searchSelect(), true);
    await dialog().getByText(current().profiles.search.unmanagedHint, { exact: true }).waitFor();
    await snapshot(`editor-${language}`, dialog()); await closeEditor();
  }
  check('actual language selector renders English, Simplified Chinese and Traditional Chinese settings/editor with unchanged choices and no Baidu option');
  await section('settings'); await chooseSelect(page.getByRole('combobox', { name: current().common.language.label, exact: true }), 'en'); locale = 'en';
  await openEditor(renamed); await saveChoice(created.id, 'bing'); await closeEditor();
  await safeClose();
  if (previousExecutable) {
    await launchPrevious();
    assert.equal((await page.evaluate(id => window.multizen.profiles.get(id), created.id)).searchProvider, 'bing');
    await page.evaluate(id => window.multizen.profiles.update(id, { notes: 'Edited through previous package' }), created.id);
    await safeClose();
  }
  await launch();
  await section('settings'); await expectChoice(globalSelect(), 'duckduckgo');
  await openEditor(renamed); await expectChoice(searchSelect(), 'bing');
  state = await page.evaluate(id => window.multizen.profiles.searchState(id), created.id);
  assert.equal(state.managed, true); assert.equal(state.application.state, 'pending'); assert.equal(state.isRunning, false);
  stored = await page.evaluate(id => window.multizen.profiles.get(id), created.id); assert.equal(stored.startUrl, 'about:blank');
  check('actual packaged restart retains the global DuckDuckGo default and independent saved Bing profile without claiming it has launched');
  if (previousExecutable) {
    assert.equal(stored.notes, 'Edited through previous package'); assert.equal(stored.searchProviderManaged, true); assert.equal(stored.searchProvider, 'bing');
    const retainedLegacy = await page.evaluate(id => window.multizen.profiles.get(id), legacy.id);
    assert.equal(retainedLegacy.searchProviderManaged, false); assert.equal(retainedLegacy.searchProvider, 'historical-reserved');
    check('actual previous-package metadata edit and re-upgrade retain the managed Bing choice, global preference and unmanaged legacy marker');
  }
  assert.deepEqual(report.pageErrors, []); check('packaged renderer has no uncaught page errors');
  report.result = skipBrowserLaunch ? 'PARTIAL' : 'PASS';
  if (skipBrowserLaunch) process.exitCode = 2;
  }
} catch (error) {
  report.result = 'FAIL'; report.failure = error instanceof Error ? error.message : String(error);
  if (page && !page.isClosed()) await snapshot('failure').catch(() => {});
  process.exitCode = 1;
} finally {
  try { await safeClose(); } catch (error) { report.cleanupFailure = String(error); report.result = 'FAIL'; process.exitCode = 1; }
  if (originalHashes) {
    report.originalEngineHashes = originalHashes;
    const after = {};
    for (const name of Object.keys(originalHashes)) after[name] = await hash(join(sourceCache, cache.version, name));
    report.originalEngineUnchanged = JSON.stringify(originalHashes) === JSON.stringify(after);
    if (!report.originalEngineUnchanged) { report.result = 'FAIL'; process.exitCode = 1; }
  }
  report.scriptSha256 = await hash(fileURLToPath(import.meta.url));
  if (processOutput) {
    const logPath = join(evidence, 'electron-process.log');
    await writeFile(logPath, token ? processOutput.replaceAll(token, '[REDACTED_MCP_TOKEN]') : processOutput);
    report.processLog = portable(logPath); report.processLogTruncated = processOutputTruncated;
  }
  report.finishedAt = new Date().toISOString();
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  await writeFile(join(repo, 'scripts/search-engine-p0/packaged-ui-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ result: report.result, checks: report.checks.length, failure: report.failure, report: portable(join(evidence, 'report.json')) }));
}
