import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { chooseSelect, controlValue } from '../../apps/desktop/scripts/select-control.mjs';
const root = process.cwd(), require = createRequire(join(root, 'apps/desktop/package.json'));
const { _electron } = require('playwright-core');
const out = resolve(process.env.MULTIZEN_MAC02_UI_OUT ?? `.xiaojiu/font-webrtc-macos/mac02-ui-${Date.now()}`);
const data = join(out, 'data');
await mkdir(data, { recursive: true });
await writeFile(join(data, 'settings.json'), JSON.stringify({ uiLanguage: 'zh-CN', closeToTray: false, startupInitialized: true, autoUpdate: false, engineAutoUpdate: false, mcpHttpEnabled: false, appProxyMode: 'manual', appProxyUrl: 'http://127.0.0.1:1' }));
const { execFileSync } = await import('node:child_process');
const git = (...args) => { try { return execFileSync('git', args, { encoding: 'utf8' }).trim(); } catch { return null; } };
const report = { checks: [], pageErrors: [], screenshots: [], platform: process.platform, arch: process.arch, candidate: { commit: git('rev-parse', 'HEAD'), branch: git('branch', '--show-current'), worktreeStatus: git('status', '--porcelain') } };
let app, page;
const pass = text => { report.checks.push(text); console.log('PASS ' + text); };
const save = () => writeFile(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
try {
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_SKIP_ENGINE_BOOTSTRAP: '1' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL;
  app = await _electron.launch({ executablePath: process.env.MULTIZEN_PRIVACY_ELECTRON_PATH || require('electron'), args: [resolve('apps/desktop/.privacy-build/main/index.js')], cwd: resolve('apps/desktop'), env, timeout: 90000 });
  page = await app.firstWindow({ timeout: 60000 }); page.setDefaultTimeout(20000);
  page.on('pageerror', error => report.pageErrors.push(String(error)));
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setMinimumSize(700, 600); window.setSize(1180, 900); });
  await page.getByRole('button', { name: '跳过教学，进入主界面', exact: true }).click();
  await page.getByRole('button', { name: /新建配置/ }).first().click();
  await page.getByPlaceholder('例如：销售团队 · 西区').fill('MAC-02 WebRTC 验收');
  await page.getByRole('button', { name: '浏览器', exact: true }).click();
  await page.getByRole('button', { name: /^Camoufox/ }).click();
  await page.getByRole('button', { name: '指纹', exact: true }).click();
  // The host capability arrives asynchronously; wait for the measured macOS default.
  await page.waitForFunction(() => {
    const select = document.querySelector('[aria-label="WebRTC"]');
    return select?.value === 'disabled';
  });
  assert.equal(await controlValue(page.getByLabel('字体可见范围', { exact: true })), 'engine-default');
  await page.getByLabel('字体可见范围', { exact: true }).click();
  assert.equal(await page.getByRole('option', { name: '固定地区预设', exact: true }).isDisabled(), true);
  await page.keyboard.press('Escape');
  pass('macOS host exposes WebRTC controls while font presets stay unavailable');
  await chooseSelect(page.getByLabel('WebRTC', { exact: true }), 'enabled');
  await page.getByLabel('地址处理', { exact: true }).click();
  assert.equal(await page.getByRole('option', { name: '伪装 · 待公网验证', exact: true }).isDisabled(), true);
  await page.keyboard.press('Escape');
  await chooseSelect(page.getByLabel('地址处理', { exact: true }), 'real');
  await page.getByText('可能暴露系统实际公网 IP，即使网页访问已使用代理。', { exact: true }).waitFor();
  await page.screenshot({ path: join(out, 'mac02-wide.png') }); report.screenshots.push('mac02-wide.png');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(780, 720));
  await page.getByText('可能暴露系统实际公网 IP，即使网页访问已使用代理。', { exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(out, 'mac02-narrow.png') }); report.screenshots.push('mac02-narrow.png');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  pass('780px layout has no document horizontal overflow');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 900));
  await page.getByRole('button', { name: '创建', exact: true }).click();
  const saved = await page.evaluate(async () => {
    for (let i = 0; i < 60; i++) {
      const all = await window.multizen.profiles.list();
      const profile = all.find(item => item.name === 'MAC-02 WebRTC 验收');
      if (profile) return await window.multizen.profiles.get(profile.id);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('not saved');
  });
  assert.deepEqual(saved.fingerprint.privacy, { schemaVersion: 1, webrtc: 'real' });
  pass('actual UI, IPC and SQLite persist macOS real WebRTC without font policy');
  await page.getByRole('button', { name: '更多操作', exact: true }).first().click();
  await page.getByText('编辑配置', { exact: true }).click();
  await page.getByRole('button', { name: '指纹', exact: true }).click();
  assert.equal(await controlValue(page.getByLabel('地址处理', { exact: true })), 'real');
  await chooseSelect(page.getByLabel('WebRTC', { exact: true }), 'disabled');
  await page.waitForFunction(async id => {
    const profile = await window.multizen.profiles.get(id);
    return profile.fingerprint.privacy?.webrtc === 'disabled' && profile.fingerprint.privacy?.fonts === undefined;
  }, saved.id);
  pass('edit autosave switches the same macOS profile from real to disabled');
  assert.equal(report.pageErrors.length, 0);
  pass('no renderer page errors');
} catch (error) {
  report.error = String(error);
  if (page) await page.screenshot({ path: join(out, 'failure.png') }).catch(() => {});
  console.error(error);
  process.exitCode = 1;
} finally {
  await app?.close().catch(() => {});
  await save();
  console.log(JSON.stringify({ out, checks: report.checks.length, error: report.error }));
}
