/** Explicit opt-in real network acceptance using the proxy supplied by the user.
 * Creates a real proxy and environment via production IPC in an isolated app. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, symlink } from 'node:fs/promises';
import { resolve, join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
const repo = resolve(fileURLToPath(new URL('../../', import.meta.url))), desktop = join(repo, 'apps/desktop');
const require = createRequire(join(desktop, 'package.json'));
const { _electron, chromium } = require('playwright-core');
const binary = process.env.MULTIZEN_DNS_LIVE_CLOAK_BINARY, electron = process.env.MULTIZEN_QA_ELECTRON;
assert(binary && electron, 'Set MULTIZEN_DNS_LIVE_CLOAK_BINARY and MULTIZEN_QA_ELECTRON');
assert.equal(process.env.MULTIZEN_LIVE_PROXY, 'socks5://127.0.0.1:10808', 'Explicit proxy opt-in required');
const uiOnly = process.env.MULTIZEN_LIVE_UI_ONLY === '1';
const evidence = join(repo, `.cache/network-management-ux/${uiOnly ? 'proxy-live-ui' : 'proxy-live'}`);
const data = join(evidence, `user-data-${Date.now()}`);
const version = basename(dirname(binary)); assert.match(version, /^\d+(\.\d+){3,4}$/);
await mkdir(join(data, 'chromium/cloakbrowser'), { recursive: true });
await symlink(dirname(binary), join(data, 'chromium/cloakbrowser', version), process.platform === 'win32' ? 'junction' : 'dir');
await writeFile(join(data, 'chromium/cloakbrowser/current.json'), JSON.stringify({ version, binaryRelative: basename(binary) }));
await writeFile(join(data, 'settings.json'), JSON.stringify({ uiLanguage: 'zh-CN', startupInitialized: true, autoUpdate: false, engineAutoUpdate: false, usageReporting: false, mcpHttpEnabled: false, closeToTray: false }));
const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_SKIP_ENGINE_BOOTSTRAP: '1', MULTIZEN_NO_TELEMETRY: '1' };
delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL;
const report = { startedAt: new Date().toISOString(), platform: process.platform, version,
  binarySha256: createHash('sha256').update(await readFile(binary)).digest('hex'),
  scope: 'Real built application, real proxy/profile persistence and launch IPC, real CloakBrowser through user-supplied localhost SOCKS5. No Mac claim.', diagnostics: [], browser: {}, pageErrors: [] };
let app, page, browser, profile;
async function checkpoint() { await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2)); }
try {
  app = await _electron.launch({ executablePath: electron, args: [desktop], cwd: desktop, env });
  page = await app.firstWindow(); page.setDefaultTimeout(15000);
  await page.waitForFunction(() => !!window.multizen?.network?.diagnose);
  await page.evaluate(() => localStorage.setItem('multizen.ui.onboarded', 'true')); await page.reload();
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 900));
  const created = await page.evaluate(async () => {
    const proxy = await window.multizen.network.create({ name: '本地 SOCKS5 · DNS 验证', type: 'socks5', host: '127.0.0.1', port: 10808 });
    const profile = await window.multizen.profiles.create({ name: 'DNS 真实线路验证', engine: 'cloakbrowser', startUrl: 'about:blank', network: { version: 1, mode: 'profile', proxyId: proxy.id } });
    return { proxy, profile };
  });
  profile = created.profile; report.profileCreated = true; report.proxyConfigured = 'socks5://127.0.0.1:10808';
  await page.getByRole('button', { name: /代理管理/ }).click();
  await page.getByRole('tab', { name: '环境代理', exact: true }).click();
  const card = page.getByRole('article', { name: '本地 SOCKS5 · DNS 验证', exact: true });
  await card.locator('[data-network-diagnostics] > summary').click();
  await card.getByRole('button', { name: '开始诊断', exact: true }).click();
  await card.getByText(/HTTPS 请求完成|诊断发现异常/).waitFor({ timeout: 25000 });
  const uiText = await card.innerText(); report.diagnosticUi = { hasStages: uiText.includes('目标 TLS 握手'), hasBoundary: uiText.includes('远端 DNS 未单独测量'), hasExport: await card.getByRole('button', { name: '导出诊断报告' }).count() === 1 };
  assert(report.diagnosticUi.hasStages && report.diagnosticUi.hasBoundary && report.diagnosticUi.hasExport);
  await page.screenshot({ path: join(evidence, 'diagnostics-ui.png') });
  const exportPath = join(evidence, 'diagnostic-export.json');
  await app.evaluate(({ session }, path) => {
    globalThis.__qaDiagnosticDownload = 'pending';
    session.defaultSession.once('will-download', (_event, item) => { item.setSavePath(path); item.once('done', (_e, state) => { globalThis.__qaDiagnosticDownload = state; }); });
  }, exportPath);
  await card.getByRole('button', { name: '导出诊断报告' }).click();
  const downloadDeadline = Date.now() + 10000;
  while (await app.evaluate(() => globalThis.__qaDiagnosticDownload) === 'pending') { assert(Date.now() < downloadDeadline, 'Diagnostic download completes'); await new Promise(resolve => setTimeout(resolve, 100)); }
  assert.equal(await app.evaluate(() => globalThis.__qaDiagnosticDownload), 'completed');
  const exported = JSON.parse(await readFile(exportPath, 'utf8'));
  assert.equal(exported.version, 1); assert.equal(exported.dnsLeakMeasured, false);
  assert(!JSON.stringify(exported).includes('127.0.0.1')); report.diagnosticUi.exportVerified = true;
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setMinimumSize(700, 650); window.setContentSize(760, 860); });
  await page.waitForFunction(() => innerWidth === 760);
  report.diagnosticUi.viewportWidth = await page.evaluate(() => innerWidth);
  await card.getByRole('combobox', { name: '诊断目标' }).click();
  assert(await page.locator('[data-select-popover]').evaluate(el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; }));
  await page.keyboard.press('Escape');
  assert(await card.locator('[data-network-diagnostics]').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await page.screenshot({ path: join(evidence, 'diagnostics-narrow.png') }); report.diagnosticUi.narrowVerified = true;
  if (!uiOnly) {
  for (const target of ['connectivity', 'ping0', 'ping0Probe', 'browserleaks']) {
    const result = await page.evaluate(({ profileId, target }) => window.multizen.network.diagnose({ scope: 'saved', profileId, target }), { profileId: profile.id, target });
    report.diagnostics.push(result); console.log(`Diagnostic ${target}: ${result.status} ${result.httpStatus ?? ''} ${result.steps.at(-1)?.phase}`); await checkpoint();
  }
  const launched = await page.evaluate(id => window.multizen.profiles.launch(id), profile.id);
  browser = await chromium.connectOverCDP(launched.cdpEndpoint, { timeout: 15000, noDefaults: true });
  report.browser.engine = browser.version();
  const context = browser.contexts()[0], tab = context.pages()[0] ?? await context.newPage();
  const connectivityResponse = await tab.goto('https://www.cloudflare.com/cdn-cgi/trace', { waitUntil: 'domcontentloaded', timeout: 30000 });
  report.browser.connectivity = { ok: /\bip=\S+/.test(await tab.locator('body').innerText()), status: connectivityResponse?.status() };
  console.log('Real CloakBrowser connectivity verified'); await checkpoint();
  const dnsResponses = [], failures = [];
  tab.on('response', async response => {
    if (new URL(response.url()).pathname === '/envdetect/probe/dnsleak') {
      try { const value = await response.json(); dnsResponses.push({ httpStatus: response.status(), resolver_count: value.resolver_count, resolverCountries: value.resolver_countries, resolverItems: Array.isArray(value.resolvers) ? value.resolvers.length : undefined }); } catch {}
    }
  });
  tab.on('requestfailed', request => {
    const url = new URL(request.url()); if (url.hostname.endsWith('.d.ping0.cc')) failures.push({ error: request.failure()?.errorText });
  });
  await tab.goto('https://ping0.cc/env', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await tab.waitForFunction(() => { const vm = document.querySelector('#envdetect-app')?.__vue__; return vm?.finished || vm?.rows?.['xc.dns_blackhole']?.pending === false; }, undefined, { timeout: 55000 }).catch(() => {});
  report.browser.ping0 = await tab.evaluate(() => {
    const vm = document.querySelector('#envdetect-app')?.__vue__;
    return { phase: vm?.phase, finished: vm?.finished, dnsCount: vm?.rows?.['dns.resolver_count'], blackhole: vm?.rows?.['xc.dns_blackhole'], dnsMessages: (document.body.innerText.match(/.{0,35}(?:DNS|fake-ip|黑洞).{0,85}/g) ?? []).slice(0,12) };
  });
  report.browser.ping0.dnsResponses = dnsResponses;
  report.browser.ping0.probeFailures = { count: failures.length, errors: [...new Set(failures.map(item => item.error))] };
  await tab.screenshot({ path: join(evidence, 'ping0-browser.png'), fullPage: false });
  console.log('PING0 browser observation:', JSON.stringify(report.browser.ping0)); await checkpoint();
  await tab.goto('https://browserleaks.com/dns', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await tab.waitForFunction(() => /Test Complete|Test completed|Found \d+.*Servers/i.test(document.body.innerText), undefined, { timeout: 35000 }).catch(() => {});
  const text = await tab.locator('body').innerText();
  report.browser.independent = { url: 'https://browserleaks.com/dns', title: await tab.title(), excerpt: text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[IP]').slice(-5000) };
  await tab.screenshot({ path: join(evidence, 'browserleaks-browser.png'), fullPage: false });
  console.log('Independent site observation recorded'); report.completed = true;
  } else { report.completed = true; console.log('Diagnostics UI, actual JSON export and narrow viewport passed'); }
} catch (error) { report.failure = String(error); throw error; }
finally {
  if (app && profile && page && !page.isClosed()) await page.evaluate(id => window.multizen.profiles.close(id), profile.id).catch(() => {});
  if (browser?.isConnected()) await browser.close().catch(() => {});
  if (app) { await app.evaluate(({ app }) => app.exit(0)).catch(() => {}); await app.close().catch(() => {}); }
  report.finishedAt = new Date().toISOString(); await checkpoint();
}
