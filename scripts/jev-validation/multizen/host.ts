import { app } from 'electron';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { randomUUID, createHash } from 'node:crypto';
import { chromium } from 'playwright-core';
import { ChromiumBrowserDriver } from '@probe/chromium-driver';
import { FirefoxBrowserDriver } from '@probe/firefox-driver';
import { defaultFingerprint } from '@probe/fingerprint';
import { camoufoxConfigForProfile } from '@probe/firefox-fingerprint';

const config = JSON.parse(await readFile(process.env.MULTIZEN_JEV_PROBE_CONFIG!, 'utf8'));
app.setPath('userData', join(config.data, 'electron'));
app.setPath('sessionData', join(config.data, 'session'));
const report: any = { startedAt: new Date().toISOString(), result: 'RUNNING', runtime: process.versions,
  checks: [], failures: [], observations: {}, boundaries: [
    'Actual MultiZen driver source from the validation worktree; in-memory test profile catalog and already-cached engine bootstrap.',
    'Temporary profiles and loopback fixture only; no existing user profiles or external model traffic.',
    'A successful surface comparison is not proof of anti-bot invisibility or broad site compatibility.',
    'Camoufox Page is borrowed through a test-only private-field access; no production API is added.'
  ] };
const check = (name: string, details: unknown = true) => { report.checks.push({ name, details }); console.log(`PASS ${name}`); };
const profiles = new Map();
const profileManager: any = { get: (id: string) => profiles.get(id), markOpened: () => {} };
const bootstrap: any = { get: () => ({ ensure: async () => ({ kind: 'ready' }), resolveBinaryPath: () => config.cloakBinary }) };
let cd: any, ff: any, server: any, attached: any;
let submitted = 0;
const makeProfile = async (engine: string) => {
  const id = randomUUID(), dataDir = join(config.data, 'profiles', id);
  await mkdir(dataDir, { recursive: true });
  const p = { id, name: `Jev validation ${engine}`, tags: ['owned-validation'], dataDir, engine,
    fingerprint: defaultFingerprint(id), startUrl: 'about:blank', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  profiles.set(id, p); return p;
};
const surface = () => ({ ua: navigator.userAgent, platform: navigator.platform, language: navigator.language,
  languages: [...navigator.languages], timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  screen: [screen.width, screen.height], viewport: [innerWidth, innerHeight], dpr: devicePixelRatio,
  hardware: navigator.hardwareConcurrency, webdriver: navigator.webdriver,
  storage: localStorage.getItem('jev-probe-marker'), cookie: document.cookie });
const rawValue = (r: any) => r?.result?.value ?? r;
async function ordinary(page: any, base: string, engine: string) {
  page.setDefaultTimeout(5000);
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  const snapshot = await page.locator('body').ariaSnapshot();
  assert.match(snapshot, /订单号/); check(`${engine}: semantic snapshot without a model`);
  await page.getByLabel('订单号', { exact: true }).fill('中文订单-001');
  await page.getByLabel('类型', { exact: true }).selectOption('express');
  await page.getByLabel('仅有效', { exact: true }).check();
  const prior = submitted;
  await page.getByRole('button', { name: '查询', exact: true }).click();
  await page.locator('#result').filter({ hasText: '中文订单-001:express:true' }).waitFor();
  assert.equal(submitted, prior + 1); check(`${engine}: Chinese fill/select/check/click has one effect`);
  await page.frameLocator('iframe').getByLabel('备注').fill('frame-ok');
  assert.equal(await page.frameLocator('iframe').getByLabel('备注').inputValue(), 'frame-ok');
  await page.getByRole('button', { name: 'Shadow 保存' }).click();
  assert.equal(await page.locator('#shadow-result').textContent(), 'saved');
  check(`${engine}: ordinary iframe and open-shadow controls`);
  await page.locator('#draft').fill('preserve-draft');
  const other = await page.context().newPage();
  await other.goto(`${base}/other`);
  assert.equal(await page.locator('#draft').inputValue(), 'preserve-draft');
  assert.match(page.url(), /\/$/); await other.close();
  check(`${engine}: explicitly bound page survives unrelated tab`);
}

app.whenReady().then(async () => {
  console.log('STAGE isolated Electron host ready');
  const fixture = `<!doctype html><meta charset="utf-8"><title>MultiZen Jev fixture</title>
  <label for="order">订单号</label><input id="order"><label for="kind">类型</label><select id="kind"><option>regular</option><option>express</option></select>
  <label><input id="active" type="checkbox">仅有效</label><button id="query">查询</button><p id="result"></p>
  <label>草稿<input id="draft"></label><iframe src="/frame"></iframe><div id="shadow"></div><span id="shadow-result"></span>
  <script>document.querySelector('#query').onclick=async()=>{await fetch('/effect',{method:'POST'});document.querySelector('#result').textContent=document.querySelector('#order').value+':'+document.querySelector('#kind').value+':'+document.querySelector('#active').checked};
  const root=document.querySelector('#shadow').attachShadow({mode:'open'});root.innerHTML='<button>Shadow 保存</button>';root.querySelector('button').onclick=()=>document.querySelector('#shadow-result').textContent='saved';</script>`;
  server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url === '/effect') { submitted++; res.end('ok'); }
    else if (req.url === '/frame') res.end('<meta charset="utf-8"><label>备注<input></label>');
    else res.end(fixture);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  cd = new ChromiumBrowserDriver({ profileManager, engineRegistry: bootstrap, getDefaultEngine: () => 'cloakbrowser', extensionStoreRoot: join(config.data, 'extensions') });
  // Choose a free port for this owned driver rather than competing with user environments.
  const portProbe = tcpServer(); await new Promise<void>(r => portProbe.listen(0, '127.0.0.1', r));
  cd.nextPort = (portProbe.address() as any).port; await new Promise<void>(r => portProbe.close(() => r()));
  const cp = await makeProfile('cloakbrowser');
  try {
    console.log('STAGE launch MultiZen CloakBrowser');
    const launched = await cd.launch(cp.id); check('cloakbrowser: actual MultiZen driver launches isolated profile');
    await cd.navigate(cp.id, base);
    await cd.evaluateJs(cp.id, "localStorage.setItem('jev-probe-marker','owner');document.cookie='probe=owner; SameSite=Lax';document.querySelector('#draft').value='before-attach';true");
    const before = JSON.parse(rawValue(await cd.evaluateJs(cp.id, `JSON.stringify((${surface.toString()})())`)));
    attached = await chromium.connectOverCDP(launched.cdpEndpoint, { timeout: 15000 });
    const context = attached.contexts()[0], page = context.pages().find((p: any) => p.url().startsWith(base));
    assert.ok(page, 'Borrow the existing target');
    const after = await page.evaluate(surface);
    report.observations.cloakFingerprintBefore = before; report.observations.cloakFingerprintAfter = after;
    assert.deepEqual(after, before); assert.equal(await page.locator('#draft').inputValue(), 'before-attach');
    check('cloakbrowser: Playwright CDP attach preserves measured surfaces, storage and draft');
    report.observations.cloakVersion = attached.version();
    await ordinary(page, base, 'cloakbrowser');
    await attached.close(); attached = null;
    assert.equal(cd.isRunning(cp.id), true);
    assert.equal(rawValue(await cd.evaluateJs(cp.id, "document.querySelector('#draft').value")), 'preserve-draft');
    check('cloakbrowser: Playwright disconnect leaves MultiZen profile and original CDP usable');
  } catch (e: any) { report.failures.push({ area: 'cloakbrowser', error: String(e?.message ?? e) }); }
  finally { if (attached) { await attached.close().catch(() => {}); attached = null; } await cd.close(cp.id).catch((e: any) => report.failures.push({ area: 'cloak-cleanup', error: String(e.message) })); }

  const fp = await makeProfile('camoufox');
  ff = new FirefoxBrowserDriver({ profileManager, browserDataDir: (p: any) => join(p.dataDir, 'camoufox'), buildFingerprintConfig: camoufoxConfigForProfile });
  try {
    console.log('STAGE launch MultiZen Camoufox');
    await ff.launch(fp.id); check('camoufox: actual MultiZen driver launches isolated profile');
    const record = ff.running.get(fp.id), context = record.context;
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(base);
    await page.evaluate(() => { localStorage.setItem('jev-probe-marker', 'owner'); document.cookie = 'probe=owner; SameSite=Lax'; });
    const before = await page.evaluate(surface);
    await ordinary(page, base, 'camoufox');
    const after = await page.evaluate(surface);
    assert.deepEqual(after, before);
    report.observations.camoufoxSurfaces = before;
    report.observations.camoufoxVersion = context.browser()?.version() ?? 'persistent-context';
    assert.ok(ff.isRunning(fp.id)); assert.equal(await page.locator('#draft').inputValue(), 'preserve-draft');
    check('camoufox: borrowed Page keeps context, fingerprint surfaces and draft');
    const listing = await ff.listTabs(fp.id); assert.ok(listing);
    check('camoufox: original driver remains usable after ordinary Playwright actions');
  } catch (e: any) { report.failures.push({ area: 'camoufox', error: String(e?.message ?? e) }); }
  finally { await ff.close(fp.id).catch((e: any) => report.failures.push({ area: 'camoufox-cleanup', error: String(e.message) })); }
}).catch((e: any) => report.failures.push({ area: 'host', error: String(e?.stack ?? e) })).finally(async () => {
  if (server) await new Promise<void>(r => server.close(() => r()));
  report.finishedAt = new Date().toISOString(); report.result = report.failures.length ? 'FAIL' : 'PASS';
  report.observations.effectCount = submitted;
  await writeFile(join(config.data, 'report.json'), JSON.stringify(report, null, 2));
  app.exit(report.failures.length ? 1 : 0);
});
