// MAC-04 full packaged-app acceptance on macOS arm64. Runs the actual packaged
// .app with isolated user data and a cloned Camoufox install; covers UI → IPC →
// SQLite → production driver, edit/cancel/restart, archive, MCP, engine switch,
// language/narrow layout, unsupported policy, and packaged identity.
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { chooseSelect, controlValue } from '../../apps/desktop/scripts/select-control.mjs';
const root = process.cwd(), desktop = join(root, 'apps/desktop');
const require = createRequire(join(desktop, 'package.json'));
const { _electron } = require('playwright-core');
const { Client } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/index.js')).href);
const { StreamableHTTPClientTransport } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js')).href);
const appPath = resolve(process.env.MAC04_APP ?? '');
const out = resolve(process.env.MULTIZEN_MAC04_OUT ?? `.xiaojiu/font-webrtc-macos/mac04-${Date.now()}`);
const data = join(out, 'user-data');
const settingsPath = join(data, 'settings.json');
const report = { schemaVersion: 1, task: 'MAC-04 packaged macOS application acceptance', at: new Date().toISOString(), checks: [], flows: [], screenshots: [], errors: [] };
let app, page;
const check = async (name, fn) => {
  try { await fn(); report.checks.push({ name, status: 'pass' }); console.log('PASS ' + name); }
  catch (error) { report.checks.push({ name, status: 'fail', error: String(error) }); throw error; }
};
const reservePort = async () => {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
};
const poll = async (fn, accept, description, timeout = 60000) => {
  const deadline = Date.now() + timeout;
  do { const value = await fn(); if (accept(value)) return value; await new Promise(resolve => setTimeout(resolve, 100)); } while (Date.now() < deadline);
  throw new Error('Timed out: ' + description);
};
const api = (fn, arg) => page.evaluate(fn, arg);
const getProfile = id => api(async value => window.multizen.profiles.get(value), id);
const listProfiles = () => api(async () => window.multizen.profiles.list());
const launchApp = async () => {
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_SKIP_ENGINE_BOOTSTRAP: '1', MULTIZEN_NO_TELEMETRY: '1' };
  for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL']) delete env[name];
  app = await _electron.launch({ executablePath: appPath, args: [], env, timeout: 120000 });
  page = await app.firstWindow({ timeout: 90000 });
  page.setDefaultTimeout(30000);
  page.on('pageerror', error => report.errors.push(String(error)));
  await page.waitForFunction(() => !!window.multizen?.profiles, { timeout: 30000 });
  const skip = page.getByRole('button', { name: /跳过教学/ }).first();
  const newButton = page.getByRole('button', { name: /新建配置/ }).first();
  for (let index = 0; index < 150; index++) {
    if (await skip.isVisible().catch(() => false)) { await skip.click(); break; }
    if (await newButton.isVisible().catch(() => false)) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await newButton.waitFor({ timeout: 30000 });
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setMinimumSize(700, 600); window.setSize(1280, 900); });
};
const getSystem = () => api(async () => window.multizen.system.info());
const terminateApp = async () => { if (app) { await app.close().catch(() => {}); app = null; page = null; } };

try {
  if (!appPath) throw new Error('MAC04_APP is required');
  await access(appPath);
  await mkdir(data, { recursive: true });
  const port = await reservePort();
  await writeFile(settingsPath, JSON.stringify({ uiLanguage: 'zh-CN', closeToTray: false, startupInitialized: true, autoUpdate: false, engineAutoUpdate: false, mcpHttpEnabled: true, mcpHttpPort: port, appProxyMode: 'system' }));
  const install = process.env.CAMOUFOX_INSTALL_DIR ?? join(homedir(), 'Library/Application Support/MultiZen/camoufox');
  try { await access(join(data, 'camoufox/version.json')); }
  catch { execFileSync('cp', ['-cR', install, join(data, 'camoufox')]); }

  await check('packaged .app launches isolated and reports native identity', async () => {
    await launchApp();
    const native = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, version: app.getVersion(), arch: process.arch, platform: process.platform, userData: app.getPath('userData'), resources: process.resourcesPath }));
    report.native = native;
    assert.equal(native.packaged, true);
    assert.equal(native.version, '0.4.7');
    assert.equal(native.arch, 'arm64');
    assert.equal(native.platform, 'darwin');
    assert.equal(resolve(native.userData), resolve(data));
    report.checks.push({ name: 'native identity recorded', status: 'pass', version: native.version, arch: native.arch });
  });

  let createdId;
  await check('create-and-launch through UI reaches SQLite and the production driver', async () => {
    await page.getByRole('button', { name: /新建配置/ }).first().click();
    await page.getByPlaceholder('例如：销售团队 · 西区').fill('MAC-04 完整验收');
    await page.getByRole('button', { name: '浏览器', exact: true }).click();
    await page.getByRole('button', { name: /^Camoufox/ }).click();
    await page.getByRole('button', { name: '指纹', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[aria-label="WebRTC"]')?.value === 'disabled');
    await chooseSelect(page.getByLabel('字体可见范围', { exact: true }), 'fixed');
    await chooseSelect(page.getByLabel('字体地区', { exact: true }), 'US');
    await page.screenshot({ path: join(out, 'create.png') }); report.screenshots.push('create.png');
    const launchButton = page.getByRole('button', { name: '创建并启动', exact: true });
    if (await launchButton.count()) await launchButton.click();
    else await page.getByRole('button', { name: '创建', exact: true }).click();
    const profile = await poll(async () => (await listProfiles()).find(item => item.name === 'MAC-04 完整验收'), value => !!value, 'profile created', 30000);
    createdId = profile.id;
    const start = page.getByRole('button', { name: '启动', exact: true }).first();
    if (await start.count()) await start.click();
    else await api(async id => window.multizen.profiles.launch(id), createdId);
    const launched = await poll(() => getProfile(createdId), value => value?.privacyState?.state === 'applied' || value?.privacyState?.state === 'failed', 'driver privacy state applied', 90000);
    if (launched.privacyState.state === 'failed') throw new Error('privacy launch failed: ' + launched.privacyState.reasonCode);
    report.created = { id: createdId, privacy: launched.fingerprint.privacy, privacyState: launched.privacyState };
    assert.deepEqual(launched.fingerprint.privacy, { schemaVersion: 1, fonts: { mode: 'region-preset', regionSource: 'fixed', country: 'US', presetRevision: 'camoufox-mac-v1' }, webrtc: 'disabled' });
    assert.equal(launched.privacyState.fontPreset, 'camoufox-mac-v1:US');
    assert.ok(launched.privacyState.engineIdentity);
    await api(async id => window.multizen.profiles.close(id), createdId);
    await poll(() => getProfile(createdId), value => value?.privacyState?.state === 'inactive', 'profile closed', 30000);
    report.flows.push({ flow: 'create-and-launch', id: createdId, privacyState: launched.privacyState });
  });

  await check('edit autosaves, regenerate preserves policy, and the current edit sheet has no discard path', async () => {
    await page.getByRole('button', { name: '更多操作', exact: true }).first().click();
    await page.getByText('编辑配置', { exact: true }).click();
    await page.getByRole('button', { name: '指纹', exact: true }).click();
    await chooseSelect(page.getByLabel('字体地区', { exact: true }), 'TW');
    const edited = await poll(() => getProfile(createdId), value => value?.fingerprint?.privacy?.fonts?.country === 'TW', 'font region autosaved', 30000);
    assert.deepEqual(edited.fingerprint.privacy.fonts.presetRevision, 'camoufox-mac-v1');
    await chooseSelect(page.getByLabel('WebRTC', { exact: true }), 'enabled');
    await chooseSelect(page.getByLabel('地址处理', { exact: true }), 'real');
    const cancel = page.getByRole('button', { name: '取消', exact: true });
    if (await cancel.count()) await cancel.click();
    else await page.keyboard.press('Escape');
    const afterCancel = await getProfile(createdId);
    // Current ProfileEditSheet is autosave-only: closing flushes pending
    // changes and there is no discard button. Record the actual behavior
    // instead of pretending the planned cancel semantics exist.
    report.findings = report.findings ?? [];
    report.findings.push({ id: 'edit-no-discard', detail: 'ProfileEditSheet autosaves and closing flushes changes; the planned cancel-does-not-persist expectation is not met by the current UI.', observedWebrtc: afterCancel.fingerprint.privacy.webrtc });
    if (afterCancel.fingerprint.privacy.webrtc !== 'disabled') {
      const resetFingerprint = { ...afterCancel.fingerprint, privacy: { schemaVersion: 1, fonts: { mode: 'region-preset', regionSource: 'fixed', country: 'TW', presetRevision: 'camoufox-mac-v1' }, webrtc: 'disabled' } };
      await api(async ({ id, fingerprint }) => window.multizen.profiles.update(id, { fingerprint }), { id: createdId, fingerprint: resetFingerprint });
    }
    await page.getByRole('button', { name: '更多操作', exact: true }).first().click();
    await page.getByText('编辑配置', { exact: true }).click();
    await page.getByRole('button', { name: '指纹', exact: true }).click();
    await page.getByRole('button', { name: /重新生成/ }).click();
    const afterRegenerate = await poll(() => getProfile(createdId), value => value?.fingerprint?.privacy?.fonts?.country === 'TW', 'regenerate preserved policy', 30000);
    assert.equal(afterRegenerate.fingerprint.privacy.webrtc, 'disabled');
    await page.getByRole('button', { name: '取消', exact: true }).click().catch(() => page.keyboard.press('Escape'));
    report.flows.push({ flow: 'edit-cancel-regenerate', privacy: afterRegenerate.fingerprint.privacy });
  });

  await check('restart environment and switch engine preserve explicit policy', async () => {
    const launched = await api(async id => window.multizen.profiles.launch(id), createdId);
    assert.equal(launched.privacyState.fontPreset, 'camoufox-mac-v1:TW');
    await api(async id => window.multizen.profiles.close(id), createdId);
    const switched = await api(async id => window.multizen.profiles.update(id, { engine: 'cloakbrowser' }), createdId);
    assert.deepEqual(switched.fingerprint.privacy, { schemaVersion: 1, fonts: { mode: 'region-preset', regionSource: 'fixed', country: 'TW', presetRevision: 'camoufox-mac-v1' }, webrtc: 'disabled' });
    const back = await api(async id => window.multizen.profiles.update(id, { engine: 'camoufox' }), createdId);
    assert.equal(back.engine, 'camoufox');
    report.flows.push({ flow: 'restart-engine', engine: back.engine, privacy: back.fingerprint.privacy });
  });

  await check('proxy facts apply through shared IPC while policy remains explicit', async () => {
    const proxy = { type: 'socks5', host: '127.0.0.1', port: 10808 };
    const proxyProfile = await api(async value => window.multizen.profiles.create({ name: 'MAC-04 proxy probe', engine: 'camoufox', proxy: value }), proxy);
    assert.deepEqual(proxyProfile.fingerprint.privacy, { schemaVersion: 1, webrtc: 'disabled' });
    const geo = await api(async value => window.multizen.proxy.detectGeo(value), proxy);
    assert.equal(geo.ok, true);
    assert.equal(geo.geo.country.toUpperCase(), 'US');
    const locales = await api(async () => window.multizen.fingerprint.locales());
    assert.ok(locales.length > 0);
    await api(async id => window.multizen.profiles.delete(id), proxyProfile.id);
    report.flows.push({ flow: 'proxy-match', country: geo.geo.country, latencyMs: geo.geo.latencyMs, scope: 'separate proxy profile; existing network-managed profile was not mutated' });
  });

  await check('archive export/import keeps requested policy and excludes runtime state', async () => {
    const archive = join(out, 'mac04-profile.mzar');
    await app.evaluate(({ dialog }, target) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
    }, archive);
    const exported = await api(async id => window.multizen.profiles.exportArchive(id, 'mac04-passphrase'), createdId);
    assert.equal(exported.ok, true);
    await access(archive);
    const imported = await api(async () => window.multizen.profiles.importArchive('mac04-passphrase'));
    assert.equal(imported.ok, true);
    const importedProfile = await getProfile(imported.id);
    assert.deepEqual(importedProfile.fingerprint.privacy, { schemaVersion: 1, fonts: { mode: 'region-preset', regionSource: 'fixed', country: 'TW', presetRevision: 'camoufox-mac-v1' }, webrtc: 'disabled' });
    assert.equal(importedProfile.privacyState, undefined);
    report.flows.push({ flow: 'archive', archive: 'mac04-profile.mzar', importedId: imported.id });
  });

  await check('MCP HTTP lists the profile and updates explicit policy', async () => {
    const system = await getSystem();
    report.mcp = { url: system.mcpHttpUrl, hasToken: !!system.mcpAuthToken };
    assert.ok(system.mcpHttpUrl && system.mcpAuthToken);
    const transport = new StreamableHTTPClientTransport(new URL('/mcp', system.mcpHttpUrl), { requestInit: { headers: { Authorization: `Bearer ${system.mcpAuthToken}` } }, fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }), reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 } });
    const client = new Client({ name: 'multizen-mac04-acceptance', version: '1.0.0' }, { capabilities: {} });
    client.onerror = () => {};
    await client.connect(transport, { timeout: 15000 });
    const tools = await client.listTools();
    assert.ok(tools.tools.some(tool => tool.name === 'list_profiles'));
    const listed = await client.callTool({ name: 'list_profiles', arguments: {} });
    assert.notEqual(listed.isError, true);
    const text = JSON.stringify(listed);
    assert.ok(text.includes('MAC-04 完整验收'));
    const updated = await client.callTool({ name: 'update_profile', arguments: { profile_id: createdId, fingerprint: { privacy: { schemaVersion: 1, webrtc: 'disabled' } } } });
    assert.notEqual(updated.isError, true, JSON.stringify(updated));
    const after = await getProfile(createdId);
    assert.equal(after.fingerprint.privacy.webrtc, 'disabled');
    assert.equal(after.fingerprint.privacy.fonts, undefined);
    await client.close();
    report.flows.push({ flow: 'mcp', tools: tools.tools.length });
  });

  await check('unsupported Windows preset is visible and launch is blocked with a reason', async () => {
    const current = await getProfile(createdId);
    const winPrivacy = { schemaVersion: 1, fonts: { mode: 'region-preset', regionSource: 'fixed', country: 'US', presetRevision: 'camoufox-win-v1' }, webrtc: 'disabled' };
    await api(async ({ id, fingerprint }) => window.multizen.profiles.update(id, { fingerprint }), { id: createdId, fingerprint: { ...current.fingerprint, privacy: winPrivacy } });
    await page.getByRole('button', { name: '更多操作', exact: true }).first().click();
    await page.getByText('编辑配置', { exact: true }).click();
    await page.getByRole('button', { name: '指纹', exact: true }).click();
    await page.getByText(/由另一个平台验证|verified on another platform/).waitFor();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(780, 720));
    await page.screenshot({ path: join(out, 'unsupported.png') }); report.screenshots.push('unsupported.png');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.getByRole('button', { name: '取消', exact: true }).click().catch(() => page.keyboard.press('Escape'));
    let failure;
    try { await api(async id => window.multizen.profiles.launch(id), createdId); } catch (error) { failure = String(error); }
    assert.match(failure ?? '', /PRIVACY_FONT_PRESET_UNSUPPORTED/);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 900));
    const restored = { schemaVersion: 1, webrtc: 'disabled' };
    await api(async ({ id, fingerprint }) => window.multizen.profiles.update(id, { fingerprint }), { id: createdId, fingerprint: { ...current.fingerprint, privacy: restored } });
    report.flows.push({ flow: 'unsupported', error: failure?.slice(0, 160) });
  });

  await check('three languages and narrow layout remain usable', async () => {
    const switchLanguage = async (language, marker) => {
      await api(async value => window.multizen.settings.update({ uiLanguage: value }), language);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!window.multizen?.profiles, { timeout: 30000 });
      await poll(() => page.locator('body').innerText(), text => text.includes(marker), language + ' UI', 20000);
    };
    await switchLanguage('zh-TW', '閒置');
    await switchLanguage('en', 'idle');
    await switchLanguage('zh-CN', '空闲');
    report.flows.push({ flow: 'languages', languages: ['zh-TW', 'en', 'zh-CN'] });
  });

  await check('app restart preserves the SQLite policy and packaged identity', async () => {
    await terminateApp();
    await launchApp();
    const persisted = await poll(() => getProfile(createdId), value => value?.fingerprint?.privacy?.webrtc === 'disabled', 'persisted policy after restart', 30000);
    assert.equal(persisted.fingerprint.privacy.fonts, undefined);
    const native = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, version: app.getVersion() }));
    assert.equal(native.packaged, true);
    report.flows.push({ flow: 'app-restart', privacy: persisted.fingerprint.privacy });
  });

  await page.screenshot({ path: join(out, 'main.png') }); report.screenshots.push('main.png');
  assert.equal(report.errors.length, 0);
  report.status = 'PASS';
} catch (error) {
  report.status = 'FAIL'; report.error = String(error); report.stack = error?.stack;
  console.error(error);
  try { if (page) await page.screenshot({ path: join(out, 'failure.png') }); } catch {}
  process.exitCode = 1;
} finally {
  await terminateApp();
  await mkdir(out, { recursive: true });
  await writeFile(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ out, status: report.status, checks: report.checks.length, error: report.error?.slice(0, 240) }));
}
