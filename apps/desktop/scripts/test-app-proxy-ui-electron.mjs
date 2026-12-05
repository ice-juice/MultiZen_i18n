import { chooseSelect, controlValue } from "./select-control.mjs";
/** Real built shell + IPC, with isolated user data and no installed kernels. */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm, readFile, rename, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { _electron } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const executableIndex = process.argv.indexOf('--executable');
if (executableIndex >= 0 && !process.argv[executableIndex + 1]) throw new Error('Missing --executable value');
const packaged = executableIndex >= 0;
const executablePath = packaged ? resolve(process.argv[executableIndex + 1]) : require('electron');
const data = await mkdtemp(join(tmpdir(), 'multizen-app-proxy-ui-'));
const evidence = resolve(root, '../../docs/audit/evidence', packaged ? 'app-proxy-packaged' : 'app-proxy');
const ownedRelative = relative(tmpdir(), data);
assert.ok(!isAbsolute(ownedRelative) && !ownedRelative.startsWith(`..${sep}`) && ownedRelative.startsWith('multizen-app-proxy-ui-'));
let running;
const checks = [];
const errors = [];
const settingsPath = join(data, 'settings.json');
async function launch() {
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_NO_TELEMETRY: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  running = await _electron.launch({ executablePath, args: packaged ? [] : [root], cwd: root, env, timeout: 30000 });
  assert.equal(await running.evaluate(({ app }) => app.isPackaged), packaged);
  await running.context().route(/^https?:/, route => route.abort());
  const page = await running.firstWindow();
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(15000);
  await page.getByRole('button', { name: '设置', exact: true }).or(page.getByRole('button', { name: '跳过教学，进入主界面', exact: true })).waitFor();
  if (await page.getByRole('button', { name: '跳过教学，进入主界面', exact: true }).isVisible()) {
    await page.getByRole('button', { name: '跳过教学，进入主界面', exact: true }).click();
  }
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '打开代理管理', exact: true }).click();
  return page;
}
try {
  await mkdir(evidence, { recursive: true });
  await writeFile(settingsPath, JSON.stringify({ uiLanguage: 'zh-CN', autoUpdate: false, engineAutoUpdate: false, mcpHttpEnabled: false, closeToTray: false, startupInitialized: true }));
  let page = await launch();
  await page.getByRole('tab', { name: '代理列表', exact: true }).click();
  await page.getByRole('button', { name: '新增代理', exact: true }).click();
  const editor = page.getByRole('dialog').last();
  await editor.getByLabel('代理名称').fill('Bootstrap proxy');
  await chooseSelect(editor.getByLabel('类型', { exact: true }), 'http');
  await editor.getByLabel('主机', { exact: true }).fill('127.0.0.1');
  await editor.getByLabel('端口', { exact: true }).fill('7890');
  await editor.getByRole('button', { name: '保存代理', exact: true }).click();
  await page.getByRole('article', { name: 'Bootstrap proxy' }).waitFor();
  const proxy = (await page.evaluate(() => window.multizen.network.list()))[0];
  await page.getByRole('tab', { name: '程序网络', exact: true }).click();
  await chooseSelect(page.getByLabel('联网方式', { exact: true }), 'catalog');
  await chooseSelect(page.getByLabel('请选择代理', { exact: true }), proxy.id);
  await page.getByRole('button', { name: '保存代理', exact: true }).click();
  await page.getByText('代理已保存', { exact: true }).waitFor();
  assert.equal((await page.evaluate(() => window.multizen.settings.get())).appProxyMode, 'catalog');
  const route = await running.evaluate(({ session }) => session.fromPartition('electron-updater').resolveProxy('https://api.github.com'));
  assert.equal(route, 'PROXY 127.0.0.1:7890');
  await page.screenshot({ path: join(evidence, 'bootstrap-proxy.png') });
  checks.push('skipped first run exposes proxy management without kernels and real IPC applies the saved proxy');
  await running.close(); running = null;
  page = await launch();
  assert.equal(await running.evaluate(({ session }) => session.fromPartition('electron-updater').resolveProxy('https://api.github.com')), 'PROXY 127.0.0.1:7890');
  checks.push('application restart restores the saved proxy');

  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '打开代理管理', exact: true }).click();
  await page.getByRole('tab', { name: '程序网络', exact: true }).click();
  await page.getByLabel('联网方式', { exact: true }).waitFor();
  assert.equal(await controlValue(page.getByLabel('联网方式', { exact: true })), 'catalog');
  assert.equal(await controlValue(page.getByLabel('请选择代理', { exact: true })), proxy.id);
  await chooseSelect(page.getByLabel('联网方式', { exact: true }), 'direct');
  // Force an atomic-replacement failure only within this test's owned data.
  await rename(settingsPath, `${settingsPath}.backup`);
  await mkdir(settingsPath);
  try {
    await page.getByRole('button', { name: '保存代理', exact: true }).click();
    await page.getByRole('alert').waitFor();
    assert.equal(await running.evaluate(({ session }) => session.fromPartition('electron-updater').resolveProxy('https://api.github.com')), 'PROXY 127.0.0.1:7890');
    assert.equal((await page.evaluate(() => window.multizen.settings.get())).appProxyMode, 'catalog');
    checks.push('failed durable save rolls back the live proxy and preserves cached settings');
  } finally {
    await rmdir(settingsPath);
    await rename(`${settingsPath}.backup`, settingsPath);
  }
  await page.getByRole('button', { name: '保存代理', exact: true }).click();
  await page.getByText('代理已保存', { exact: true }).waitFor();
  assert.equal(await running.evaluate(({ session }) => session.fromPartition('electron-updater').resolveProxy('https://api.github.com')), 'DIRECT');
  await page.screenshot({ path: join(evidence, 'settings-proxy.png') });
  checks.push('settings restores proxy values and switches to direct without restarting');
  const saved = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(saved.autoUpdate, false);
  assert.equal(saved.mcpHttpEnabled, false);
  await page.keyboard.press('Control+1');
  await page.keyboard.press('Control+n');
  const profileDialog = page.getByRole('dialog').filter({ hasText: '新建浏览器配置' });
  await profileDialog.getByPlaceholder('例如：销售团队 · 西区').fill('UI chain draft');
  await profileDialog.getByRole('button', { name: '代理', exact: true }).click();
  await chooseSelect(profileDialog.getByLabel('联网方式', { exact: true }), 'chain');
  await chooseSelect(profileDialog.getByLabel('前置来源', { exact: true }), 'catalog');
  await chooseSelect(profileDialog.getByLabel('前置代理 A', { exact: true }), proxy.id);
  await profileDialog.getByRole('button', { name: '新增代理', exact: true }).last().click();
  const nested = page.getByRole('dialog').filter({ hasText: '代理名称' });
  await nested.getByLabel('代理名称').fill('Inline exit');
  await nested.getByLabel('主机', { exact: true }).fill('exit.invalid');
  await nested.getByRole('button', { name: '保存代理', exact: true }).click();
  await profileDialog.getByText(/此环境.*Bootstrap proxy.*Inline exit.*目标网站/).waitFor();
  await profileDialog.getByRole('button', { name: '常规', exact: true }).click();
  assert.equal(await controlValue(profileDialog.getByPlaceholder('例如：销售团队 · 西区')), 'UI chain draft');
  await profileDialog.getByRole('button', { name: '代理', exact: true }).click();
  await page.screenshot({ path: join(evidence, 'profile-chain.png') });
  await profileDialog.getByRole('button', { name: '创建', exact: true }).click();
  await profileDialog.waitFor({ state: 'hidden' });
  const created = (await page.evaluate(() => window.multizen.profiles.list())).find(p => p.name === 'UI chain draft');
  assert.equal(created.network.mode, 'chain'); assert.equal(created.network.upstream.proxyId, proxy.id);
  const deletion = await page.evaluate(async ({ id, revision }) => { try { await window.multizen.network.delete(id, revision); return 'deleted'; } catch (error) { return error.message; } }, proxy);
  assert.match(deletion, /PROXY_IN_USE/);
  checks.push('new environment chain selector, inline proxy creation and draft preservation work; referenced deletion is blocked');
  assert.deepEqual(errors, []);
  await writeFile(join(evidence, 'ui-report.json'), JSON.stringify({ result: 'PASS', packaged, checks, boundaries: [packaged ? 'packaged executable with isolated user data; no installation performed' : 'isolated development Electron build', 'settings UI and IPC only; connection not tested against a real user proxy', 'no engine status fixtures or engine installation'] }, null, 2));
  console.log(JSON.stringify({ result: 'PASS', checks }, null, 2));
} catch (error) {
  if (running) {
    const page = await running.firstWindow();
    console.error('Failure surface:', (await page.locator('body').innerText()).slice(0, 4000));
    console.error('Saved network mode:', await page.evaluate(async () => (await window.multizen.settings.get()).appProxyMode));
    await page.screenshot({ path: join(evidence, 'failure.png') });
  }
  throw error;
} finally {
  if (running) await running.close();
  await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
