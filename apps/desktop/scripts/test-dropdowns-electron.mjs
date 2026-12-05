import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { _electron } from 'playwright-core';
import { chooseSelect, controlValue } from './select-control.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const packagedExecutable = process.env.MULTIZEN_DROPDOWN_TEST_EXECUTABLE;
const evidence = resolve(root, '../../docs/audit/evidence', packagedExecutable ? 'dropdown-redraw-packaged' : 'dropdown-redraw');
const data = await mkdtemp(join(tmpdir(), 'multizen-dropdowns-'));
const checks = [], errors = [], captures = [];
let app, page, requests = 0;
const trap = createServer((request, response) => { requests++; request.resume(); response.end('ok'); });
await new Promise(resolve => trap.listen(0, '127.0.0.1', resolve));
await mkdir(evidence, { recursive: true });
const pass = text => { checks.push(text); console.log('PASS ' + text); };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const mainBefore = await readFile(join(root, 'out/main/index.js'), 'utf8');
assert.doesNotMatch(mainBefore, /ping\.getmultizen\.com|MULTIZEN_TELEMETRY_ENDPOINT|MULTIZEN_NO_TELEMETRY|class UsageReporting/);

async function inspect(control, name) {
  await control.click();
  const popup = page.locator('[data-select-popup]');
  await popup.waitFor({ state: 'visible' });
  const geometry = await popup.evaluate(element => {
    const box = element.getBoundingClientRect();
    return { topLayer: element.matches(':popover-open'), left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: innerWidth, height: innerHeight };
  });
  assert.equal(geometry.topLayer, true);
  assert.ok(geometry.left >= 0 && geometry.right <= geometry.width + 1 && geometry.top >= 0 && geometry.bottom <= geometry.height + 1, JSON.stringify(geometry));
  assert.equal(await page.locator('select').count(), 0);
  await page.screenshot({ path: join(evidence, name + '.png'), animations: 'disabled' });
  captures.push({ name, geometry });
  return popup;
}
const nav = title => page.getByTitle(new RegExp('^' + title + ' ·'));
async function escapeMenu() { await page.keyboard.press('Escape'); assert.equal(await page.locator('[data-select-popup]').count(), 0); }
try {
  await writeFile(join(data, 'settings.json'), JSON.stringify({ uiLanguage: 'zh-CN', autoUpdate: false, engineAutoUpdate: false,
    usageReporting: true, mcpHttpEnabled: false, closeToTray: false, startupInitialized: true,
    appProxyMode: 'manual', appProxyUrl: 'http://127.0.0.1:1' }));
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_TELEMETRY_ENDPOINT: `http://127.0.0.1:${trap.address().port}/ping` };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL; delete env.MULTIZEN_NO_TELEMETRY;
  const started = Date.now();
  app = await _electron.launch({ executablePath: packagedExecutable ?? require('electron'), args: packagedExecutable ? [] : [root], cwd: root, env, timeout: 120000 });
  page = await app.firstWindow({ timeout: 90000 }); page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1240, 860));
  await page.getByRole('button', { name: '跳过教学，进入主界面', exact: true }).click();
  const fixtures = await page.evaluate(async () => {
    const front = await window.multizen.network.create({ name: '前置代理 · 测试', type: 'http', host: '192.0.2.10', port: 8080 });
    const exit = await window.multizen.network.create({ name: '出口代理 · 测试', type: 'socks5', host: '192.0.2.11', port: 1080 });
    const profiles = [];
    for (const input of [
      { name: '内容运营 · 北京', tags: ['运营', '华北'], engine: 'cloakbrowser' },
      { name: '海外业务 · 多语言', tags: ['海外', '销售'], engine: 'camoufox' },
      { name: '项目归档', tags: Array.from({ length: 20 }, (_, i) => `项目-${i + 1}`), engine: 'cloakbrowser' },
    ]) profiles.push(await window.multizen.profiles.create(input));
    return { front: front.id, exit: exit.id, profiles: profiles.map(p => p.id) };
  });
  await page.reload();
  await page.getByLabel('环境编号 1', { exact: true }).waitFor();
  const status = page.getByRole('button', { name: '环境状态', exact: true });
  await inspect(status, 'status-multiple');
  await page.getByRole('checkbox', { name: '空闲', exact: true }).click();
  await page.getByRole('checkbox', { name: '运行中', exact: true }).click();
  assert.equal(await page.getByRole('checkbox', { name: '空闲', exact: true }).isChecked(), true);
  assert.equal(await page.getByRole('checkbox', { name: '运行中', exact: true }).isChecked(), true);
  await page.screenshot({ path: join(evidence, 'status-selected.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '全部状态', exact: true }).click(); await escapeMenu();
  await inspect(page.getByRole('combobox', { name: '浏览器内核', exact: true }), 'engine-single');
  assert.equal(await page.locator('[data-select-popup]').getByRole('checkbox').count(), 0);
  await page.getByRole('option', { name: 'Camoufox', exact: true }).click();
  assert.equal(await page.getByLabel(/^环境编号 \d+$/).count(), 1);
  await page.getByRole('button', { name: '清空筛选', exact: true }).click();
  await inspect(page.getByRole('button', { name: '标签分组', exact: true }), 'tags-search');
  await page.getByRole('searchbox', { name: '搜索标签', exact: true }).fill('项目-20');
  await page.getByRole('checkbox', { name: '项目-20', exact: true }).click();
  assert.equal(await page.getByLabel('环境编号 3', { exact: true }).count(), 1); await escapeMenu();
  await page.getByRole('button', { name: '清空筛选', exact: true }).click();
  pass('Status/tag multi-selection, searchable long lists and exclusive engine filtering');

  await nav('设置').click();
  assert.equal(await page.getByText('匿名使用统计', { exact: true }).count(), 0);
  assert.equal(await page.evaluate(async () => Object.hasOwn(await window.multizen.settings.get(), 'usageReporting')), false);
  const language = page.getByRole('combobox', { name: '界面语言', exact: true });
  await inspect(language, 'language-single'); await escapeMenu();
  await chooseSelect(language, 'zh-TW');
  await page.getByRole('combobox', { name: '介面語言', exact: true }).waitFor();
  await chooseSelect(page.getByRole('combobox', { name: '介面語言', exact: true }), 'zh-CN');
  const defaultSearch = page.getByRole('combobox', { name: '新环境默认搜索引擎', exact: true });
  await inspect(defaultSearch, 'settings-search'); await page.getByRole('option', { name: 'Bing', exact: true }).click();
  await page.waitForFunction(async () => (await window.multizen.settings.get()).defaultSearchProvider === 'bing');
  pass('Language and default search save through real IPC; retired setting is absent');

  await nav('浏览器配置').click(); await page.getByLabel('环境编号 1', { exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '指纹', exact: true }).click();
  for (const [label, file] of [['设备', 'fingerprint-device'], ['语言区域', 'fingerprint-locale'], ['时区', 'fingerprint-timezone'], ['屏幕尺寸', 'fingerprint-screen']]) {
    await inspect(dialog.getByRole('combobox', { name: label, exact: true }), file); await escapeMenu();
    assert.equal(await dialog.count(), 1);
  }
  const device = dialog.getByRole('combobox', { name: '设备', exact: true });
  await device.focus(); await page.keyboard.press('ArrowDown');
  await page.keyboard.press('End'); await page.keyboard.press('Home'); await page.keyboard.press('Escape');
  assert.equal(await device.evaluate(element => element === document.activeElement), true);
  await dialog.getByRole('button', { name: '浏览器', exact: true }).click();
  const search = dialog.getByRole('combobox', { name: '默认搜索引擎', exact: true });
  await inspect(search, 'profile-search'); await escapeMenu();
  await dialog.getByRole('button', { name: '代理', exact: true }).click();
  await chooseSelect(dialog.getByRole('combobox', { name: '联网方式', exact: true }), 'chain');
  await chooseSelect(dialog.getByRole('combobox', { name: '前置来源', exact: true }), 'catalog');
  await chooseSelect(dialog.getByRole('combobox', { name: '前置代理 A', exact: true }), fixtures.front);
  await inspect(dialog.getByRole('combobox', { name: '出口代理 B', exact: true }), 'profile-proxy');
  await chooseSelect(dialog.getByRole('combobox', { name: '出口代理 B', exact: true }), fixtures.exit);
  await page.waitForFunction(async id => (await window.multizen.profiles.get(id)).network?.exitProxyId, fixtures.profiles[0]);
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  pass('Fingerprint/browser/proxy editors share menus; keyboard Escape preserves the editor; route selection persists');

  await nav('代理管理').click();
  for (const [label, file] of [['全部类型', 'proxy-type-filter'], ['全部检测状态', 'proxy-status-filter'], ['全部使用状态', 'proxy-usage-filter']]) {
    await inspect(page.getByRole('combobox', { name: label, exact: true }), file); await escapeMenu();
  }
  await page.getByRole('button', { name: '新增代理', exact: true }).click();
  await inspect(page.getByRole('dialog').getByRole('combobox', { name: '类型', exact: true }), 'proxy-editor');
  await escapeMenu(); await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('tab', { name: '程序代理', exact: true }).click();
  await inspect(page.getByRole('combobox', { name: '联网方式', exact: true }), 'application-network'); await escapeMenu();
  await page.getByRole('tab', { name: 'Xray 实例', exact: true }).click();
  await page.getByRole('button', { name: '新建 Xray 实例', exact: true }).click();
  for (let i = 0; i < 3; i++) {
    await inspect(page.getByRole('dialog').getByRole('combobox').nth(i), `vless-${i}`); await escapeMenu();
  }
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();
  pass('Proxy filters, proxy editor, application routing and VLESS/Xray selectors use the shared surface');

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 680));
  await nav('浏览器配置').click();
  await inspect(status, 'narrow-status'); await escapeMenu();
  await page.getByLabel('环境编号 1', { exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '指纹', exact: true }).click();
  await inspect(page.getByRole('combobox', { name: '语言区域', exact: true }), 'narrow-locale');
  await page.keyboard.press('ArrowUp');
  assert.equal(await page.getByRole('option').last().evaluate(element => element === document.activeElement), true);
  await page.getByRole('searchbox', { name: '搜索选项', exact: true }).fill('zzzz-no-match');
  await page.getByText('没有匹配的选项', { exact: true }).waitFor();
  await escapeMenu(); await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog').count(), 0);
  pass('Narrow-window menus remain in the viewport and top layer, with searchable empty state');

  assert.ok(Date.now() - started > 12000, 'acceptance includes the former reporting launch delay');
  assert.equal(requests, 0); assert.deepEqual(errors, []);
  assert.equal(hash(await readFile(join(root, 'out/main/index.js'))), hash(mainBefore));
  pass('Legacy opt-in and endpoint environment variable produce zero requests; no renderer errors');
  const rendererHtml = await readFile(join(root, 'out/renderer/index.html'), 'utf8');
  const rendererFiles = ['index.html', ...[...rendererHtml.matchAll(/(?:src|href)="\.\/([^"?]+\.(?:js|css))"/g)].map(match => match[1])];
  const rendererSha256 = Object.fromEntries(await Promise.all(rendererFiles.map(async name => [name, hash(await readFile(join(root, 'out/renderer', name)))])));
  await writeFile(join(evidence, 'report.json'), JSON.stringify({ result: 'PASS', checks, captures, errors, anonymousRequests: requests,
    runtime: await app.evaluate(({ app }) => ({ packaged: app.isPackaged, version: app.getVersion(), electron: process.versions.electron })),
    mainBundleSha256: hash(mainBefore), rendererSha256, boundaries: [packagedExecutable ? 'Packaged Windows application with isolated SQLite and settings' : 'Windows development Electron, isolated SQLite and settings', 'No browser kernels or external proxy connections started', 'Installer upgrade not exercised'] }, null, 2));
} catch (error) {
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
    console.error((await page.locator('body').innerText()).slice(-3500));
  }
  await writeFile(join(evidence, 'report.json'), JSON.stringify({ result: 'FAIL', checks, captures, errors, error: String(error) }, null, 2));
  throw error;
} finally {
  if (app) await app.close();
  await new Promise(resolve => trap.close(resolve));
  if (dirname(resolve(data)) !== resolve(tmpdir()) || !basename(data).startsWith('multizen-dropdowns-')) throw new Error('Unexpected fixture path');
  await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
