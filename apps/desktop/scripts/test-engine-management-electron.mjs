/** Real built Electron shell/IPC. Uses a new userData directory and a local
 * rejecting proxy; never changes the user's running app or downloads a kernel.
 * Build first with electron-vite. Run from the desktop workspace with Node.
 */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { _electron } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const executableIndex = process.argv.indexOf('--executable');
if (executableIndex >= 0 && !process.argv[executableIndex + 1]) throw new Error('Missing --executable');
const packaged = executableIndex >= 0;
const executablePath = packaged ? resolve(process.argv[executableIndex + 1]) : require('electron');
const data = await mkdtemp(join(tmpdir(), 'multizen-engine-management-'));
const owned = relative(tmpdir(), data);
assert.ok(!isAbsolute(owned) && owned.startsWith('multizen-engine-management-') && !owned.includes('..'));
const evidence = resolve(root, '../../docs/audit/evidence', packaged ? 'engine-management-packaged' : 'engine-management');
await mkdir(evidence, { recursive: true });
let connections = 0;
const requests = [];
const engineRequests = () => requests.filter(request => /(?:api\.)?github\.com|githubusercontent\.com/.test(request));
const proxy = createServer(socket => {
  connections++;
  socket.on('error', () => {});
  socket.once('data', bytes => {
    requests.push(bytes.toString('utf8').split('\r\n')[0]);
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  socket.setTimeout(2000, () => socket.destroy());
});
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
const port = proxy.address().port;
const checks = [];
const pageErrors = [];
let running;
let page;
let runtimeVersion;
const check = text => { checks.push(text); console.log(`PASS ${text}`); };
async function launch() {
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_NO_TELEMETRY: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  delete env.MULTIZEN_SKIP_ENGINE_BOOTSTRAP; // Exercise normal production startup behavior.
  running = await _electron.launch({ executablePath, args: packaged ? [] : [root], cwd: root, env, timeout: 120000 });
  const runtime = await running.evaluate(({ app }) => ({ version: app.getVersion(), packaged: app.isPackaged }));
  assert.equal(runtime.packaged, packaged);
  runtimeVersion = runtime.version;
  console.log('Runtime', runtime);
  page = await running.firstWindow({ timeout: 90000 });
  page.setDefaultTimeout(20000);
  page.on('pageerror', error => pageErrors.push(error.message));
  await running.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1100, 900));
  return page;
}
async function profiles() { return page.evaluate(() => window.multizen.profiles.list()); }
async function status(engine) { return page.evaluate(engine => window.multizen.engine.status(engine), engine); }
async function close() { if (running) { await running.close(); running = null; } }

try {
  await writeFile(join(data, 'settings.json'), JSON.stringify({
    uiLanguage: 'zh-CN', autoUpdate: false, engineAutoUpdate: true,
    usageReporting: false, mcpHttpEnabled: false, closeToTray: false, startupInitialized: true,
    appProxyMode: 'manual', appProxyUrl: `http://127.0.0.1:${port}`,
  }));
  await launch();
  await page.getByRole('button', { name: '跳过教学，进入主界面', exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, 'onboarding-skip.png') });
  await page.getByRole('button', { name: '跳过教学，进入主界面', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).waitFor();
  assert.deepEqual(await profiles(), []);
  assert.equal(await page.evaluate(() => localStorage.getItem('multizen.ui.onboarded')), 'true');
  check('Offline first run skips directly to the shell without creating a profile');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByText('内核管理', { exact: true }).waitFor();
  const cloak = () => page.getByRole('region', { name: 'CloakBrowser', exact: true });
  const camoufox = () => page.getByRole('region', { name: 'Camoufox', exact: true });
  assert.equal(await page.getByText('尚未下载内核', { exact: true }).count(), 2);
  assert.equal(await page.getByRole('button', { name: '下载内核', exact: true }).count(), 2);
  assert.equal(await page.locator('.bg-emerald-400').count(), 0);
  await camoufox().getByRole('button', { name: '设为默认内核', exact: true }).click();
  await camoufox().getByText('新配置默认', { exact: true }).waitFor();
  await page.waitForTimeout(11000); // Cover the normal delayed auto-update check.
  assert.equal((await status('cloakbrowser')).kind, 'missing');
  assert.equal((await status('camoufox')).kind, 'missing');
  assert.deepEqual(engineRequests(), []);
  await assert.rejects(access(join(data, 'chromium')));
  await assert.rejects(access(join(data, 'camoufox')));
  await page.getByText('内核管理', { exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(evidence, 'missing-engines.png') });
  check('Both engines remain missing without engine requests, including default selection and the delayed auto-update check');
  await page.getByRole('button', { name: '打开代理管理', exact: true }).click();
  await page.getByRole('tab', { name: '程序网络', exact: true }).click();
  await page.getByLabel('联网方式', { exact: true }).waitFor();
  check('Proxy management is accessible with no kernels or profiles');
  await close();
  await launch();
  await page.getByRole('button', { name: '设置', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '跳过教学，进入主界面', exact: true }).count(), 0);
  assert.deepEqual(await profiles(), []);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await camoufox().getByText('新配置默认', { exact: true }).waitFor();
  check('Restart preserves the skipped tutorial and default engine without creating a profile');
  // Invalid runtime IPC values must not create arbitrary registry entries.
  const invalid = await page.evaluate(async () => {
    try { await window.multizen.engine.download('untrusted-engine'); return false; }
    catch { return true; }
  });
  assert.equal(invalid, true);
  assert.deepEqual(engineRequests(), []);
  check('Manual download IPC rejects an unknown engine before network access');
  await cloak().getByRole('button', { name: '下载内核', exact: true }).click();
  await cloak().getByRole('button', { name: '重试下载', exact: true }).waitFor();
  assert.equal((await status('cloakbrowser')).kind, 'error');
  assert.equal((await status('camoufox')).kind, 'missing');
  assert.ok(connections > 0);
  check('CloakBrowser download is explicit and failure leaves Camoufox untouched');
  const beforeRetry = connections;
  await cloak().getByRole('button', { name: '重试下载', exact: true }).click();
  await cloak().getByRole('button', { name: '重试下载', exact: true }).waitFor();
  assert.ok(connections > beforeRetry);
  await camoufox().getByRole('button', { name: '下载内核', exact: true }).click();
  await camoufox().getByRole('button', { name: '重试下载', exact: true }).waitFor({ timeout: 45000 });
  assert.equal((await status('camoufox')).kind, 'error');
  await page.getByText('内核管理', { exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(evidence, 'download-retry.png') });
  check('Both download failures have retry controls and the shell remains usable');
  await cloak().getByRole('button', { name: '打开代理管理', exact: true }).click();
  await page.getByRole('tab', { name: '程序网络', exact: true }).waitFor();
  check('Download failure links directly to proxy management');

  // Reopen onboarding only in this owned test profile, exercise the other step
  // and the existing successful-create flow with the same unavailable proxy.
  await page.evaluate(() => localStorage.removeItem('multizen.ui.onboarded'));
  await page.reload();
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await page.getByRole('button', { name: '跳过教学，进入主界面', exact: true }).click();
  assert.deepEqual(await profiles(), []);
  await page.evaluate(() => localStorage.removeItem('multizen.ui.onboarded'));
  await page.reload();
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await page.getByRole('textbox').fill('Offline onboarding test');
  await page.getByRole('button', { name: '创建配置', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).waitFor();
  assert.equal((await profiles()).length, 1);
  check('Step two also skips; users can still choose to create their first profile offline');
  assert.deepEqual(pageErrors, []);
  const report = { result: 'PASS', packaged, version: runtimeVersion, checks, pageErrors, requests, boundaries: [
    'Windows Electron build with isolated userData; not an installer acceptance',
    'Local rejecting proxy; actual successful large-file downloads and browser launches are not exercised',
    'Installed-version discovery is covered separately by temporary disk fixtures in unit tests',
  ] };
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
    console.error((await page.locator('body').innerText()).slice(0, 6000));
  }
  await writeFile(join(evidence, 'report.json'), JSON.stringify({ result: 'FAIL', checks, pageErrors, requests, error: String(error) }, null, 2));
  throw error;
} finally {
  await close();
  await new Promise(resolve => proxy.close(resolve));
  await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
