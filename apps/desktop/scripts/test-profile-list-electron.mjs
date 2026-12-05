import { chooseSelect } from "./select-control.mjs";
/** Real settings-free profile list acceptance in an isolated Electron userData.
 * Does not launch browser kernels or modify the user's profiles. Build first.
 */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { _electron } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const data = await mkdtemp(join(tmpdir(), 'multizen-profile-list-'));
const evidence = resolve(root, '../../docs/audit/evidence/profile-list');
await mkdir(evidence, { recursive: true });
const checks = [], pageErrors = [];
let application, page;
const pass = text => { checks.push(text); console.log(`PASS ${text}`); };
const numbers = () => page.getByLabel(/^环境编号 \d+$/).allTextContents();
const list = () => page.evaluate(() => window.multizen.profiles.list());
async function expectNumbers(expected) {
  await page.waitForFunction(expected => JSON.stringify([...document.querySelectorAll('[aria-label]')]
    .filter(element => /^环境编号 \d+$/.test(element.getAttribute('aria-label'))).map(element => element.textContent)) === JSON.stringify(expected), expected);
  assert.deepEqual(await numbers(), expected);
}
async function launch() {
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_NO_TELEMETRY: '1' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL;
  application = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env, timeout: 120000 });
  page = await application.firstWindow({ timeout: 90000 }); page.setDefaultTimeout(15000);
  page.on('pageerror', error => pageErrors.push(error.message));
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 820));
}
async function close() { if (application) { await application.close(); application = null; } }
try {
  await writeFile(join(data, 'settings.json'), JSON.stringify({ uiLanguage: 'zh-CN', autoUpdate: false, engineAutoUpdate: false,
    mcpHttpEnabled: false, closeToTray: false, startupInitialized: true,
    appProxyMode: 'manual', appProxyUrl: 'http://127.0.0.1:1' }));
  await launch();
  await page.getByRole('button', { name: '跳过教学，进入主界面', exact: true }).click();
  const seeded = await page.evaluate(async () => {
    const endpoint = await window.multizen.network.create({ name: 'Offline test endpoint', type: 'socks5', host: '192.0.2.25', port: 1080 });
    const inputs = [
      { name: '销售 · 北京', tags: ['销售', '华北'], engine: 'cloakbrowser' },
      { name: 'Sales · 海外', tags: ['销售', '海外'], engine: 'camoufox', network: { version: 1, mode: 'profile', proxyId: endpoint.id } },
      { name: '运营 · 内容', tags: ['运营'], engine: 'cloakbrowser' },
      { name: '研发 · 验证', tags: [], engine: 'camoufox' },
      { name: '归档 · 项目', tags: Array.from({ length: 16 }, (_, i) => `项目-${i + 1}`), engine: 'cloakbrowser' },
    ];
    const created = [];
    for (const input of inputs) created.push(await window.multizen.profiles.create(input));
    return created;
  });
  await page.reload(); await expectNumbers(['#1', '#2', '#3', '#4', '#5']);
  assert.deepEqual((await list()).map(p => p.profileNumber), [1, 2, 3, 4, 5]);
  pass('Database list and grid use numeric creation order');

  // Exercise real mouse targets, not just the old native checkbox's center.
  await page.getByRole('button', { name: '环境状态', exact: true }).click();
  const statusPanel = page.getByRole('group', { name: '环境状态', exact: true });
  const runningOption = statusPanel.getByRole('checkbox', { name: '运行中', exact: true });
  for (const target of ['label', 'padding', 'count', 'indicator']) {
    async function clickTarget() {
      if (target === 'label') await runningOption.getByText('运行中', { exact: true }).click();
      else if (target === 'padding') {
        const box = await runningOption.boundingBox();
        await page.mouse.click(box.x + 4, box.y + box.height / 2);
      } else await runningOption.locator(target === 'count' ? '.mz-select-count' : '.mz-select-checkbox').click();
    }
    await clickTarget();
    assert.equal(await runningOption.isChecked(), true, `${target} selects once`);
    assert.equal(await statusPanel.isVisible(), true);
    await expectNumbers([]);
    await clickTarget();
    assert.equal(await runningOption.isChecked(), false, `${target} deselects once`);
    await expectNumbers(['#1', '#2', '#3', '#4', '#5']);
  }
  const panelBox = await statusPanel.boundingBox();
  await page.mouse.click(panelBox.x + 3, panelBox.y + 3);
  assert.equal(await statusPanel.isVisible(), true);
  await page.keyboard.press('Escape');
  pass('Status text, row padding, count and selection indicator toggle once; panel padding does not dismiss');

  await page.getByLabel('环境编号 3', { exact: true }).click();
  const dialog = page.getByRole('dialog');
  // Let the modal's delayed initial focus settle before fast automation types.
  await page.waitForFunction(() => document.activeElement?.hasAttribute('data-autofocus'));
  // Existing edit form has visual field labels without input associations.
  await dialog.getByRole('textbox').nth(0).fill('运营 · 修改后位置不变');
  await dialog.getByRole('textbox').nth(1).fill('运营, 已编辑');
  await page.waitForFunction(async id => {
    const profile = await window.multizen.profiles.get(id);
    return profile?.name === '运营 · 修改后位置不变' && profile.tags.includes('已编辑');
  }, seeded[2].id);
  await dialog.getByText('所有更改已保存', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expectNumbers(['#1', '#2', '#3', '#4', '#5']);
  assert.equal((await list())[2].name, '运营 · 修改后位置不变');
  assert.deepEqual((await list()).map(p => p.profileNumber), [1, 2, 3, 4, 5]);
  pass('Real edit autosave changes name/tags without moving the environment');

  await page.getByRole('searchbox', { name: '名称 / #ID', exact: true }).fill(' sales ');
  await chooseSelect(page.getByRole('combobox', { name: '浏览器内核' }), 'camoufox');
  await page.getByRole('button', { name: '环境状态', exact: true }).click();
  await page.getByRole('checkbox', { name: '空闲', exact: true }).check();
  await page.getByRole('checkbox', { name: '运行中', exact: true }).check();
  await page.getByRole('button', { name: '环境状态', exact: true }).click();
  await page.getByRole('button', { name: '标签分组', exact: true }).click();
  await page.getByRole('checkbox', { name: '销售', exact: true }).check();
  await page.getByRole('button', { name: '标签分组', exact: true }).click();
  await page.getByRole('searchbox', { name: '代理 IP / 域名', exact: true }).fill('192.0.2.');
  await expectNumbers(['#2']);
  await page.getByTitle('列表视图', { exact: true }).click(); await expectNumbers(['#2']);
  await page.screenshot({ path: join(evidence, 'combined-filters.png') });
  pass('Five filter dimensions compose across grid/list views through real UI and IPC data');

  await page.getByRole('button', { name: '清空筛选', exact: true }).click();
  await expectNumbers(['#1', '#2', '#3', '#4', '#5']);
  await page.getByRole('button', { name: '标签分组', exact: true }).click();
  await page.getByRole('searchbox', { name: '搜索标签', exact: true }).fill('项目-16');
  await page.getByRole('checkbox', { name: '项目-16', exact: true }).getByText('项目-16', { exact: true }).click();
  await expectNumbers(['#5']);
  assert.equal(await page.getByRole('group', { name: '标签分组' }).isVisible(), true);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '清空筛选', exact: true }).click();
  pass('Tag search reaches tags beyond twelve and reset restores creation order');

  await page.getByRole('searchbox', { name: '名称 / #ID', exact: true }).fill('#4'); await expectNumbers(['#4']);
  await page.getByRole('searchbox', { name: '名称 / #ID', exact: true }).fill('no-such-profile'); await expectNumbers([]);
  await page.getByRole('search').getByRole('button', { name: '清空筛选', exact: true }).click();
  await expectNumbers(['#1', '#2', '#3', '#4', '#5']);
  pass('Exact #ID lookup and empty-results recovery work');

  await page.getByTitle('网格视图', { exact: true }).click();
  await page.getByRole('button', { name: '环境状态', exact: true }).click();
  await page.screenshot({ path: join(evidence, 'status-dropdown.png') });
  await page.getByRole('checkbox', { name: '运行中', exact: true }).click();
  await page.getByRole('checkbox', { name: '空闲', exact: true }).click();
  await page.screenshot({ path: join(evidence, 'status-dropdown-selected.png') });
  await statusPanel.screenshot({ path: join(evidence, 'status-dropdown-detail.png') });
  await statusPanel.getByRole('button', { name: '全部状态', exact: true }).click();
  await page.keyboard.press('Escape');
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 760));
  await page.getByRole('button', { name: '标签分组', exact: true }).click();
  const withinViewport = await page.getByRole('search').evaluate(element => {
    const boxes = [...element.querySelectorAll('input, select, button')].map(control => control.getBoundingClientRect());
    return boxes.every(box => box.left >= 0 && box.right <= innerWidth);
  });
  assert.equal(withinViewport, true);
  await page.screenshot({ path: join(evidence, 'narrow-filters.png') });
  await page.getByRole('checkbox', { name: '销售', exact: true }).getByText('销售', { exact: true }).click();
  await page.getByRole('checkbox', { name: '运营', exact: true }).getByText('运营', { exact: true }).click();
  await expectNumbers(['#1', '#2', '#3']);
  await page.screenshot({ path: join(evidence, 'tag-dropdown-selected.png') });
  await page.getByRole('group', { name: '标签分组' }).getByRole('button', { name: '全部标签', exact: true }).click();
  await page.keyboard.press('Escape');
  pass('Filters wrap within the narrow window and dropdowns remain accessible');

  await close(); await launch(); await expectNumbers(['#1', '#2', '#3', '#4', '#5']);
  assert.deepEqual((await list()).map(p => p.profileNumber), [1, 2, 3, 4, 5]);
  await page.evaluate(id => window.multizen.profiles.delete(id), seeded[1].id);
  const next = await page.evaluate(() => window.multizen.profiles.create({ name: '新建 · 追加在末尾', tags: [] }));
  assert.equal(next.profileNumber, 6);
  await page.reload(); await expectNumbers(['#1', '#3', '#4', '#5', '#6']);
  pass('Restart preserves order; deletion leaves gaps and a new environment appends by its new ID');
  assert.deepEqual(pageErrors, []);
  const rendererHtml = await readFile(join(root, 'out/renderer/index.html'), 'utf8');
  const rendererFiles = ['index.html', ...[...rendererHtml.matchAll(/(?:src|href)="\.\/([^"?]+\.(?:js|css))"/g)].map(match => match[1])];
  const rendererSha256 = Object.fromEntries(await Promise.all(rendererFiles.map(async name => [name, createHash('sha256').update(await readFile(join(root, 'out/renderer', name))).digest('hex')])));
  const report = { result: 'PASS', checks, pageErrors, rendererSha256, mainBundleSha256: createHash('sha256').update(await readFile(join(root, 'out/main/index.js'))).digest('hex'),
    boundaries: ['Windows development Electron with isolated userData', 'Real SQLite, IPC and renderer; no browser kernel launched', 'Running/AI/error combinations and proxy route variants covered by component tests'] };
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (page && !page.isClosed()) { await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {}); console.error((await page.locator('body').innerText()).slice(0, 3000)); }
  await writeFile(join(evidence, 'report.json'), JSON.stringify({ result: 'FAIL', checks, pageErrors, error: String(error) }, null, 2));
  throw error;
} finally {
  await close();
  if (dirname(resolve(data)) !== resolve(tmpdir()) || !basename(data).startsWith('multizen-profile-list-')) throw new Error('Unexpected fixture path');
  await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
