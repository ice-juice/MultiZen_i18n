import { chooseSelect } from "./select-control.mjs";
/** Built Electron renderer + real IPC, using disposable data and no browser/model task. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { _electron } from 'playwright-core';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const require = createRequire(import.meta.url);
const data = await mkdtemp(join(tmpdir(), 'multizen-ui-clarity-'));
const owned = relative(tmpdir(), data);
assert.ok(!isAbsolute(owned) && !owned.startsWith(`..${sep}`) && owned.startsWith('multizen-ui-clarity-'));
const evidence = resolve(root, '../../.cache/ui-clarity-electron');
await mkdir(evidence, { recursive: true });
const listener = createServer();
await new Promise(done => listener.listen(0, '127.0.0.1', done));
const port = listener.address().port;
await new Promise(done => listener.close(done));
await writeFile(join(data, 'settings.json'), JSON.stringify({
  uiLanguage: 'zh-CN', autoUpdate: false, engineAutoUpdate: false, usageReporting: false,
  mcpHttpEnabled: true, mcpHttpPort: port, closeToTray: false, startupInitialized: true,
}));
const catalogs = {};
for (const language of ['zh-CN', 'zh-TW', 'en']) {
  catalogs[language] = {};
  for (const ns of ['settings', 'profiles', 'app', 'mcp', 'common', 'shell']) {
    catalogs[language][ns] = JSON.parse(await readFile(join(root, 'src/shared/i18n/locales', language, `${ns}.json`), 'utf8'));
  }
}
const checks = [];
const errors = [];
let application;
let page;
async function snapshot(name) {
  await page.evaluate(async () => {
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
  // Playwright can crop Electron screenshots at non-1 content zoom. Capture
  // the actual framebuffer so the narrow-window evidence includes the footer.
  const png = await application.evaluate(async ({ BrowserWindow }) =>
    (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));
  await writeFile(join(evidence, `${name}.png`), Buffer.from(png, 'base64'));
}
async function assertBubbleFits() {
  const tip = page.getByRole('tooltip');
  await tip.waitFor();
  const box = await tip.boundingBox();
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width + 1 && box.y + box.height <= viewport.height + 1, 'help fits the actual viewport');
  assert.equal(await tip.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
}
try {
  console.log('Launching isolated Electron');
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_SKIP_ENGINE_BOOTSTRAP: '1', MULTIZEN_NO_TELEMETRY: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  application = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env });
  await application.context().route(/^https?:/, route => route.abort());
  page = await application.firstWindow({ timeout: 30000 });
  await application.evaluate(({ clipboard }) => {
    globalThis.__uiClarityClipboard = { text: clipboard.readText(), html: clipboard.readHTML(), rtf: clipboard.readRTF(), image: clipboard.readImage() };
  });

  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.text().includes('[i18n] Missing message:')) errors.push(message.text());
  });
  await page.waitForFunction(() => !!window.multizen?.language);
  // Only bypass the already-covered welcome wizard, never the preload or IPC.
  await page.evaluate(() => localStorage.setItem('multizen.ui.onboarded', 'true'));
  console.log('Reloading shell after welcome bypass');
  await page.reload();
  await page.waitForFunction(() => document.documentElement.lang === 'zh-CN' && !!window.multizen?.language);
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('chromium:status', { kind: 'dev-system', binaryPath: 'UI-ONLY-NO-ENGINE' }));
  await page.getByRole('button', { name: '设置', exact: true }).click();

  let previousLanguage = 'zh-CN';
  for (const language of ['zh-CN', 'zh-TW', 'en']) {
    await chooseSelect(page.getByRole('combobox', { name: catalogs[previousLanguage].common.language.label, exact: true }), language);
    await page.waitForFunction(lng => document.documentElement.lang === lng, language);
    previousLanguage = language;
    console.log('Checking help in', language);
    const c = catalogs[language];
    await page.mouse.move(5, 5);
    assert.equal(await page.getByRole('tooltip').count(), 0);
    assert.equal(await page.getByText(c.settings.description, { exact: true }).count(), 0);
    assert.equal(await page.getByText(c.settings.lifecycle.description, { exact: true }).count(), 0);
    assert.equal(await page.getByRole('contentinfo').count(), 1);
    const footer = page.getByRole('contentinfo');
    assert.ok((await footer.innerText()).includes(c.settings.updates.lastChecked.split('{{time}}')[0]));
    const helpName = c.common.helpFor.replace('{{label}}', c.settings.network.title);
    const help = page.getByRole('button', { name: helpName, exact: true });
    await help.hover();
    await assertBubbleFits();
    assert.equal(await page.getByRole('tooltip').innerText(), c.settings.network.description);
    await snapshot(`network-help-${language}`);
    await page.mouse.move(5, 5);
    await page.getByRole('tooltip').waitFor({ state: 'hidden' });
    await help.focus();
    await assertBubbleFits();
    await page.keyboard.press('Escape');
    assert.equal(await page.getByRole('tooltip').count(), 0);
    await help.click();
    await page.mouse.move(5, 5);
    await assertBubbleFits();
    await help.click();
    assert.equal(await page.getByRole('tooltip').count(), 0);
    await page.getByRole('heading', { name: c.settings.title, exact: true }).click();
    await snapshot(`settings-${language}`);
    checks.push(`${language}: default help hidden, hover/focus/click/Escape, no repeated introductions, single footer`);
  }

  await chooseSelect(page.getByRole('combobox', { name: catalogs.en.common.language.label, exact: true }), 'zh-CN');
  await page.waitForFunction(() => document.documentElement.lang === 'zh-CN');
  await application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.setSize(900, 680);
    window.webContents.setZoomFactor(1.25);
  });
  const usageHelp = page.getByRole('button', { name: '匿名使用统计说明', exact: true });
  await usageHelp.click();
  await assertBubbleFits();
  await snapshot('settings-narrow-help');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  checks.push('900px window at 125% zoom: help remains readable and within viewport');
  await application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.webContents.setZoomFactor(1);
    window.setSize(1280, 800);
  });
  await page.keyboard.press('Control+1');
  await page.keyboard.press('Control+n');
  const dialog = page.getByRole('dialog');
  const draft = dialog.getByPlaceholder(catalogs['zh-CN'].profiles.placeholder.name);
  await draft.fill('UI clarity draft');
  await dialog.getByRole('button', { name: '新建浏览器配置说明', exact: true }).click();
  await assertBubbleFits();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('tooltip').count(), 0);
  assert.equal(await dialog.count(), 1);
  assert.equal(await draft.inputValue(), 'UI clarity draft');
  await dialog.getByRole('button', { name: '浏览器', exact: true }).click();
  await dialog.getByRole('button', { name: '启动页说明', exact: true }).click();
  await assertBubbleFits();
  await snapshot('profile-browser-help');
  await page.keyboard.press('Escape');
  await dialog.getByRole('button', { name: '创建', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  const profile = (await page.evaluate(() => window.multizen.profiles.list())).find(p => p.name === 'UI clarity draft');
  assert.ok(profile?.id && profile.profileNumber !== undefined);
  checks.push('help never submits or closes the new-profile form; unsaved draft and persisted environment number survive');

  await page.keyboard.press('Control+2');
  await page.getByRole('button', { name: '复制地址', exact: true }).click();
  const copiedAddress = await application.evaluate(({ clipboard }) => clipboard.readText());
  assert.equal(copiedAddress, `http://127.0.0.1:${port}/mcp`);
  await page.getByRole('button', { name: '复制配置', exact: true }).nth(1).click();
  const copiedConfig = JSON.parse(await application.evaluate(({ clipboard }) => clipboard.readText()));
  assert.equal(copiedConfig.mcpServers.multizen.url, copiedAddress);
  assert.ok(copiedConfig.mcpServers.multizen.headers.Authorization.startsWith('Bearer '));
  await page.getByRole('button', { name: '连接智能体说明', exact: true }).click();
  await assertBubbleFits();
  await snapshot('mcp-connection-help');
  await page.keyboard.press('Escape');
  checks.push('MCP address and authenticated client configuration copy the original payload through the real clipboard');
  assert.deepEqual(errors, []);
  const report = { result: 'PASS', checks, errors, boundaries: ['Windows development Electron build with production bundles', 'Isolated temporary user data and MCP port', 'Engine status is a UI fixture: no profile browser launched, no model or real proxy requested', '125% is Electron content zoom, not Windows system DPI'] };
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (page && !page.isClosed()) {
    await snapshot('failure').catch(() => {});
    console.error((await page.locator('body').innerText()).slice(0, 4000));
  }
  throw error;
} finally {
  if (application) {
    await application.evaluate(({ clipboard }) => {
      if (globalThis.__uiClarityClipboard) clipboard.write(globalThis.__uiClarityClipboard);
      delete globalThis.__uiClarityClipboard;
    }).catch(() => {});
    await application.close();
  }
  await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
