/** Built application + actual preload/IPC, disposable data, no external connections.
 * Stopped Xray fixtures are never presented as real successful network tests. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const repo = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const desktop = join(repo, 'apps/desktop');
const require = createRequire(join(desktop, 'package.json'));
const { _electron } = require('playwright-core');
const executablePath = process.env.MULTIZEN_QA_ELECTRON;
assert(executablePath, 'Set MULTIZEN_QA_ELECTRON to the verified Electron 33.4.11 executable');
const evidence = join(repo, '.cache/network-management-ux/electron');
const data = join(evidence, `user-data-${Date.now()}`);
await mkdir(data, { recursive: true });
await writeFile(join(data, 'settings.json'), JSON.stringify({ uiLanguage: 'zh-CN', startupInitialized: true, autoUpdate: false, engineAutoUpdate: false, usageReporting: false, mcpHttpEnabled: false, closeToTray: false }));
const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_SKIP_ENGINE_BOOTSTRAP: '1', MULTIZEN_NO_TELEMETRY: '1' };
delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL;
const checks = [], errors = [];
let app, page;
async function snapshot(name) {
  const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));
  await writeFile(join(evidence, `${name}.png`), Buffer.from(png, 'base64'));
}
async function select(label, text) {
  await page.getByRole('combobox', { name: label, exact: true }).click();
  await page.getByRole('option', { name: text, exact: true }).click();
}
async function fits(selector) {
  assert.equal(await page.locator(selector).evaluate(el => { const r = el.getBoundingClientRect(); return r.x >= 0 && r.y >= 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1; }), true, `${selector} fits`);
}
try {
  app = await _electron.launch({ executablePath, args: [desktop], cwd: desktop, env });
  await app.context().route(/^https?:/, route => route.abort());
  page = await app.firstWindow(); page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  await page.waitForFunction(() => !!window.multizen?.xray?.createConfigured);
  await page.evaluate(() => localStorage.setItem('multizen.ui.onboarded', 'true'));
  await page.reload();
  await page.waitForFunction(() => document.documentElement.lang === 'zh-CN' && !!window.multizen?.xray);
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setSize(1280, 860); });
  const fixture = { type: 'vless', name: '西雅图 C1', host: 'seattle.example', port: 443, uuid: 'a6e30136-b46b-486f-b650-59f3c3bb9b0e', vless: { version: 1, transport: 'tcp', security: 'tls', serverName: 'edge.example', fingerprint: 'chrome', flow: '', alpn: [] } };
  const state = await page.evaluate(async input => {
    const first = await window.multizen.xray.createConfigured(input);
    const again = await window.multizen.xray.createConfigured({ ...input, name: '重复配置' });
    const independent = await window.multizen.xray.createConfigured({ ...input, name: '西雅图 · 独立入口' }, true);
    await window.multizen.network.create({ name: '美国环境代理', type: 'socks5', host: 'exit.example', port: 1080, username: 'fixture', password: 'not-a-real-secret' });
    await window.multizen.profiles.create({ name: '验收环境', engine: 'cloakbrowser' });
    return { first, again, independent, count: (await window.multizen.xray.nodes()).length };
  }, fixture);
  assert.equal(state.first.instance.id, state.again.instance.id); assert.equal(state.again.instanceReused, true);
  assert.notEqual(state.independent.instance.id, state.first.instance.id); assert.equal(state.count, 1);
  checks.push('Actual IPC: atomic save, duplicate reuse, explicit independent instance, one shared node');

  await page.reload();
  console.log('Shell ready:', (await page.locator('body').innerText()).slice(0, 1600));
  console.log('Buttons:', await page.getByRole('button').allTextContents());
  await page.getByRole('button', { name: /代理管理/ }).click();
  await page.getByRole('tab', { name: '环境代理', exact: true }).click();
  assert.equal(await page.getByText('VLESS 节点', { exact: true }).count(), 0);
  await snapshot('environment-proxies');
  await page.getByRole('tab', { name: 'Xray 实例', exact: true }).click();
  await page.getByRole('article', { name: '西雅图 C1', exact: true }).waitFor();
  await snapshot('xray-instances');
  await page.getByRole('button', { name: '新建 Xray 实例', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('实例名称', { exact: true }).fill('Draft preserved');
  await page.getByRole('combobox', { name: '传输与安全', exact: true }).click();
  await fits('[data-select-popover]');
  await page.keyboard.press('End'); await page.keyboard.press('Enter');
  assert.match(await page.getByRole('combobox', { name: '传输与安全', exact: true }).innerText(), /WebSocket/);
  await page.getByRole('combobox', { name: '传输与安全', exact: true }).click(); await page.keyboard.press('Escape');
  assert.equal(await editor.count(), 1); assert.equal(await editor.getByLabel('实例名称', { exact: true }).inputValue(), 'Draft preserved');
  await snapshot('create-xray');
  await editor.getByRole('button', { name: '取消', exact: true }).click();
  checks.push('One Xray create dialog; keyboard selection and Escape preserve the dialog/draft');

  await page.keyboard.press('Control+1'); await page.keyboard.press('Control+n');
  await page.getByRole('dialog').getByRole('button', { name: '代理', exact: true }).click();
  await select('联网方式', '通过前置代理连接环境代理');
  await select('前置来源', '使用已启用 Xray 实例');
  const labels = await page.getByRole('dialog').getByRole('combobox').evaluateAll(items => items.map(el => el.getAttribute('aria-label')));
  assert.deepEqual(labels, ['联网方式', '前置来源', '选择已启用的 Xray 实例', '出口代理 B']);
  assert.equal(await page.getByRole('dialog').getByRole('alert').count(), 0);
  await page.getByRole('combobox', { name: '选择已启用的 Xray 实例', exact: true }).click();
  const search = page.getByRole('searchbox', { name: '搜索名称或地址', exact: true });
  await search.fill('独立');
  assert.equal(await page.locator('[data-select-popover]').getByRole('option').count(), 1);
  assert.equal(await page.locator('[data-select-popover]').getByRole('option').getAttribute('aria-disabled'), 'true');
  await fits('[data-select-popover]'); await snapshot('route-selector');
  await page.keyboard.press('Escape');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 680));
  await page.getByRole('combobox', { name: '出口代理 B', exact: true }).click();
  await fits('[data-select-popover]'); await snapshot('route-selector-narrow');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
  const discard = page.getByRole('button', { name: '放弃', exact: true });
  await discard.click();
  checks.push('Route dependency order; incomplete draft has no route error; searchable disabled instances; narrow popup stays in viewport');

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 860));
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const icon = page.getByRole('button', { name: '导入离线包', exact: true }).first();
  await icon.scrollIntoViewIfNeeded(); await icon.focus();
  await page.getByRole('tooltip').waitFor(); await fits('[role="tooltip"]');
  assert.equal(await icon.innerText(), '');
  await snapshot('kernel-icon-actions'); await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /导入.*归档/ }).waitFor();
  checks.push('Kernel import/export and archive import are named icon actions; focused tooltip fits');
  assert.deepEqual(errors, []);
  await writeFile(join(evidence, 'report.json'), JSON.stringify({ passed: true, checks, pageErrors: errors, boundary: 'Windows Electron 33.4.11 built renderer and real IPC; controlled stopped nodes; no remote proxy or Mac claim.' }, null, 2));
  console.log(JSON.stringify({ passed: true, checks }));
} catch (error) {
  if (page && !page.isClosed()) { console.log('Failure body:', (await page.locator('body').innerText()).slice(0, 2000)); await page.screenshot({ path: join(evidence, 'failure.png'), timeout: 5000 }).catch(() => {}); }
  await writeFile(join(evidence, 'report.json'), JSON.stringify({ passed: false, checks, pageErrors: errors, failure: String(error) }, null, 2));
  throw error;
} finally { if (app) { await app.evaluate(({ app }) => app.exit(0)).catch(() => {}); await app.close().catch(() => {}); } }
