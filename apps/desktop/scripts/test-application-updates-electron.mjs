/** Built application UI/IPC acceptance. Isolated data only; no release upload,
 * installer download, app replacement, browser launch or fabricated ready state. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { _electron } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const data = await mkdtemp(join(tmpdir(), 'multizen-application-update-'));
const owned = relative(tmpdir(), data);
assert.ok(!isAbsolute(owned) && owned.startsWith('multizen-application-update-') && !owned.includes('..'));
const evidence = resolve(root, '../../docs/audit/evidence/application-updates');
await mkdir(evidence, { recursive: true });
const messages = {};
for (const locale of ['zh-CN', 'zh-TW', 'en']) messages[locale] = JSON.parse(await readFile(join(root, 'src/shared/i18n/locales', locale, 'settings.json'), 'utf8'));
const checks = [];
const pageErrors = [];
const check = text => { checks.push(text); console.log(`PASS ${text}`); };
let app;
let page;
try {
  await writeFile(join(data, 'settings.json'), JSON.stringify({ uiLanguage: 'zh-CN', autoUpdate: false, engineAutoUpdate: false, usageReporting: false, mcpHttpEnabled: false, closeToTray: false, startupInitialized: true }));
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_NO_TELEMETRY: '1' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL; delete env.MULTIZEN_SKIP_ENGINE_BOOTSTRAP;
  app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env, timeout: 120000 });
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), false);
  page = await app.firstWindow({ timeout: 90000 }); page.setDefaultTimeout(20000);
  page.on('pageerror', error => pageErrors.push(error.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1100, 900));
  await page.getByRole('button', { name: '跳过教学，进入主界面', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const source = page.getByRole('link', { name: 'ice-juice/MultiZen_i18n', exact: true });
  assert.equal(await source.getAttribute('href'), 'https://github.com/ice-juice/MultiZen_i18n/releases');
  assert.equal(await page.getByRole('link', { name: messages['zh-CN'].updates.releases, exact: true }).getAttribute('href'), 'https://github.com/ice-juice/MultiZen_i18n/releases');
  check('Settings exposes only this repository as its application update and release-page destination');
  await page.getByRole('button', { name: messages['zh-CN'].updates.check, exact: true }).click();
  await page.getByText(messages['zh-CN'].updates.development, { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.multizen.update.status()), { kind: 'unavailable', reason: 'development' });
  assert.equal(await page.getByText(messages['zh-CN'].updates.latest, { exact: true }).count(), 0);
  await source.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(evidence, 'update-source.png') });
  check('The real manual-check IPC reports development mode without claiming this build is the latest release');
  for (const locale of ['en', 'zh-TW', 'zh-CN']) {
    await page.evaluate(locale => window.multizen.language.set(locale), locale);
    await page.getByText(messages[locale].updates.development, { exact: true }).waitFor();
    await page.getByRole('button', { name: messages[locale].updates.check, exact: true }).click();
    await page.getByText(messages[locale].updates.development, { exact: true }).waitFor();
    assert.equal(await source.getAttribute('href'), 'https://github.com/ice-juice/MultiZen_i18n/releases');
    check(`${locale} preserves update state and repository identity across a live language change`);
  }
  const invalidVersion = await page.evaluate(async () => {
    try { await window.multizen.update.download('../foreign-repository'); return 'unexpected success'; }
    catch (error) { return error.message; }
  });
  assert.match(invalidVersion, /Invalid stable release version/);
  check('The real external-download IPC rejects invalid versions before opening a website');
  assert.deepEqual(await page.evaluate(() => window.multizen.profiles.list()), []);
  assert.deepEqual(pageErrors, []);
  const report = { result: 'PASS', packaged: false, checks, pageErrors,
    mainBundleSha256: createHash('sha256').update(await readFile(join(root, 'out/main/index.js'))).digest('hex'),
    boundaries: ['Built development Electron with isolated data', 'No live release creation, installer staging, installation or differential download', 'Packaged provider and platform-channel behavior covered by automated tests; final release acceptance remains with Xray'] };
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (page && !page.isClosed()) await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  await writeFile(join(evidence, 'report.json'), JSON.stringify({ result: 'FAIL', checks, pageErrors, error: String(error) }, null, 2));
  throw error;
} finally {
  if (app) await app.close();
  await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
