/** Real desktop IPC/UI + both owned browser engines; all proxy servers are local. */
import assert from 'node:assert/strict';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { createServer as tcpServer } from 'node:net';
import { readFile, writeFile, mkdir, cp, lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import { _electron } from 'playwright-core';
import { WebSocketServer } from 'ws';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const require = createRequire(import.meta.url);
const packageArg = process.argv.indexOf('--executable');
const packaged = packageArg >= 0;
if (packaged && !process.argv[packageArg + 1]) throw new Error('Missing --executable');
const executablePath = packaged ? resolve(process.argv[packageArg + 1]) : require('electron');
const run = resolve(root, 'release/network-acceptance/runs', randomUUID());
const data = join(run, 'userData');
const caDir = await mkdtemp(join(tmpdir(), 'multizen-network-ca-'));
const caPath = join(caDir, 'test-ca.pem');
await cp(resolve(root, 'tests/fixtures/network-test-cert.pem'), caPath);
const evidence = resolve(root, '../../docs/audit/evidence', packaged ? 'network-packaged' : 'network-desktop');
await mkdir(data, { recursive: true }); await mkdir(evidence, { recursive: true });
const fixtureSource = resolve(root, 'tests/fixtures/networkServers.ts');
const fixtureBundle = join(run, 'servers.mjs');
await build({ entryPoints: [fixtureSource], outfile: fixtureBundle, bundle: true, platform: 'node', format: 'esm', define: { 'import.meta.url': JSON.stringify(pathToFileURL(fixtureSource).href) }, logLevel: 'warning' });
const { proxyFixture } = await import(pathToFileURL(fixtureBundle).href);
const managed = [];
let app;
let page;
let stage = 'prepare';
const errors = [];
let logs = '';
const report = { packaged, startedAt: new Date().toISOString(), result: 'RUNNING', checks: [], boundaries: ['Isolated user data, copied verified engine caches and local test proxies', 'Controlled geo responses; not public internet exit-IP or provider validation', 'Test CA only in Node test process and copied Firefox engine policy; Chromium certificate exception scoped to disposable CDP contexts', 'Actual engine launches and browser HTTP/HTTPS/WS/WSS requests; installation/uninstallation not performed', 'Proxy-side hostname forwarding and UDP suppression settings verified; no system-wide packet-capture or external VPN/TUN leak certification'] };
const check = message => { report.checks.push(message); console.log(`PASS ${message}`); };
async function listen(server) {
  const sockets = new Set(); server.on('connection', socket => { sockets.add(socket); socket.on('error', () => {}); socket.once('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  managed.push({ close: () => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(resolve); }) });
  return server.address().port;
}
async function proxy(type, options) { const p = await proxyFixture(type, options); managed.push(p); return p; }
async function copyEngine(source, dest) {
  if (!(await lstat(source)).isDirectory()) throw new Error('Engine cache missing');
  await cp(source, dest, { recursive: true, errorOnExist: true, force: false });
}
async function api(fn, arg) { return page.evaluate(fn, arg); }
try {
  console.log('Preparing isolated browser engine copies...');
  await copyEngine(join(process.env.APPDATA, 'MultiZen/chromium/cloakbrowser'), join(data, 'chromium/cloakbrowser'));
  await copyEngine(resolve(root, 'release/network-acceptance/engines/camoufox'), join(data, 'camoufox'));
  // This is an isolated COPY of the engine. Enterprise trust applies only to
  // disposable Firefox profiles launched by this test, not OS/user installs.
  await mkdir(join(data, 'camoufox/distribution'), { recursive: true });
  await writeFile(join(data, 'camoufox/distribution/policies.json'), JSON.stringify({ policies: { Certificates: { Install: [caPath] }, DisableAppUpdate: true } }));
  const portProbe = tcpServer(); await new Promise(resolve => portProbe.listen(0, '127.0.0.1', resolve));
  const mcpPort = portProbe.address().port; await new Promise(resolve => portProbe.close(resolve));
  await writeFile(join(data, 'settings.json'), JSON.stringify({ uiLanguage: 'zh-CN', closeToTray: false, startupInitialized: true, autoUpdate: false, engineAutoUpdate: false, usageReporting: false, mcpHttpEnabled: true, mcpHttpPort: mcpPort, appProxyMode: 'direct' }));
  const key = await readFile(resolve(root, 'tests/fixtures/network-test-key.pem'));
  const cert = await readFile(resolve(root, 'tests/fixtures/network-geo-cert.pem'));
  const origins = [];
  let bypassHits = 0;
  const secureOrigins = [];
  const geos = [];
  for (const label of ['ONE', 'TWO']) {
    const handler = (req, res) => { if (req.url === '/must-not-bypass') bypassHits++; res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<title>${label}</title><body>EXIT_${label}<span id="ws"></span><script>const ws=new WebSocket((location.protocol==='https:'?'wss:':'ws:')+'//'+location.host+'/socket');ws.onmessage=e=>document.querySelector('#ws').textContent=e.data;</script></body>`); };
    const origin = httpServer(handler);
    const secure = httpsServer({ key, cert }, handler);
    for (const server of [origin, secure]) {
      const wss = new WebSocketServer({ server });
      wss.on('connection', socket => socket.send(`WS_${label}`));
      managed.push({ close: async () => { for (const client of wss.clients) client.terminate(); wss.close(); } });
    }
    origins.push(await listen(origin));
    secureOrigins.push(await listen(secure));
    geos.push(await listen(httpsServer({ key, cert }, (_req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ip: label === 'ONE' ? '192.0.2.10' : '192.0.2.20', country_code: 'US', country_name: 'United States', timezone: 'America/New_York', city: 'Fixture', latitude: 40, longitude: -74 })); })));
  }
  const geoHosts = new Set(['ipapi.co', 'ipwho.is', 'ipinfo.io', 'get.geojs.io']);
  const exits = [];
  const websiteRoute = (target, i) => geoHosts.has(target.host) ? { host: '127.0.0.1', port: geos[i] } : target.host === 'website.invalid' ? { host: '127.0.0.1', port: origins[i] } : target.host === 'localhost' && target.port === secureOrigins[0] ? { host: '127.0.0.1', port: secureOrigins[i] } : target.host === '127.0.0.1' && target.port === origins[0] ? { host: '127.0.0.1', port: origins[i] } : null;
  for (let i = 0; i < 2; i++) exits.push(await proxy('socks5', { auth: { username: 'fixture-user', password: 'fixture-pass' }, route: target => websiteRoute(target, i) }));
  const fronts = [];
  for (let i = 0; i < 2; i++) fronts.push(await proxy('http', { route: target => target.host === 'exit.invalid' && target.port === 1080 ? { host: '127.0.0.1', port: exits[i].port } : websiteRoute(target, i) }));
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_NO_TELEMETRY: '1', NODE_EXTRA_CA_CERTS: caPath };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL; delete env.MULTIZEN_SKIP_ENGINE_BOOTSTRAP;
  stage = 'launch';
  console.log('Launching isolated desktop application...');
  app = await _electron.launch({ executablePath, args: packaged ? [] : [root], cwd: root, env, timeout: 60000 });
  app.process().stdout?.on('data', chunk => { logs += chunk; }); app.process().stderr?.on('data', chunk => { logs += chunk; });
  await app.context().route(/^https?:/, route => route.abort());
  page = await app.firstWindow(); page.setDefaultTimeout(20000); page.on('pageerror', error => errors.push(error.message));
  await page.waitForFunction(() => !!window.multizen?.network && document.documentElement.lang === 'zh-CN');
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), packaged);
  report.appVersion = await app.evaluate(({ app }) => app.getVersion());
  if (await page.getByRole('button', { name: '继续', exact: true }).isVisible()) {
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page.getByRole('button', { name: '创建配置', exact: true }).click();
  }
  await page.getByRole('button', { name: /^代理管理/ }).click();
  await page.getByRole('button', { name: '新增代理', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('代理名称', { exact: true }).fill('Front ONE');
  await dialog.getByLabel('类型', { exact: true }).selectOption('http');
  await dialog.getByLabel('主机', { exact: true }).fill('127.0.0.1');
  await dialog.getByLabel('端口', { exact: true }).fill(String(fronts[0].port));
  await dialog.getByRole('button', { name: '保存代理', exact: true }).click();
  await page.getByRole('article', { name: 'Front ONE' }).waitFor();
  const a1 = (await api(() => window.multizen.network.list())).find(p => p.name === 'Front ONE'); assert.ok(a1);
  const a2 = await api(input => window.multizen.network.create(input), { name: 'Front TWO', type: 'http', host: '127.0.0.1', port: fronts[1].port });
  const b = await api(input => window.multizen.network.create(input), { name: 'Authenticated exit', type: 'socks5', host: 'exit.invalid', port: 1080, username: 'fixture-user', password: 'fixture-pass' });
  assert.equal(JSON.stringify(await api(() => window.multizen.network.list())).includes('fixture-pass'), false);
  check('real Chinese catalog UI creates a proxy; IPC stores authenticated exit without credential readback');
  stage = 'configure';
  await page.getByRole('tab', { name: '程序网络', exact: true }).click();
  await page.getByLabel('联网方式', { exact: true }).selectOption('catalog');
  await page.getByLabel('请选择代理', { exact: true }).selectOption(a1.id);
  await page.getByRole('button', { name: '保存代理', exact: true }).click();
  await page.getByText('代理已保存', { exact: true }).waitFor();
  const route = { version: 1, mode: 'chain', upstream: { source: 'app' }, exitProxyId: b.id };
  const p1 = await api(input => window.multizen.profiles.create(input), { name: 'Chromium chain ONE', engine: 'cloakbrowser', startUrl: 'http://website.invalid/', network: route });
  stage = 'geo';
  const geo = await api(id => window.multizen.network.testSaved(id), p1.id);
  assert.equal(geo.geo.ip, '192.0.2.10');
  assert.ok(fronts[0].attempts.some(r => r.host === 'exit.invalid'));
  assert.ok(exits[0].attempts.some(r => r.host === 'ipapi.co'));
  check('real saved-route HTTPS geo test traverses A then authenticated B with remote hostname forwarding');
  stage = 'chromium';
  const launched1 = await api(id => window.multizen.profiles.launch(id), p1.id);
  assert.ok(launched1.pid > 0);
  const { chromium } = await import('playwright-core');
  const browser = await chromium.connectOverCDP(launched1.cdpEndpoint);
  const browserPage = browser.contexts()[0].pages()[0];
  await browserPage.waitForFunction(() => document.body?.textContent?.includes('EXIT_ONE'));
  check('real CloakBrowser renders a page served only through HTTP A -> authenticated SOCKS5 B');
  await api(patch => window.multizen.settings.update(patch), { appProxyMode: 'catalog', appProxyId: a2.id });
  assert.equal((await api(id => window.multizen.network.state(id), p1.id)).pending, true);
  await browserPage.goto('http://website.invalid/after-change');
  assert.match(await browserPage.textContent('body'), /EXIT_ONE/);
  const runningGeo = await api(id => window.multizen.network.testRunning(id), p1.id);
  assert.equal(runningGeo.geo.ip, '192.0.2.10');
  const savedGeo = await api(id => window.multizen.network.testSaved(id), p1.id);
  assert.equal(savedGeo.geo.ip, '192.0.2.20');
  check('application proxy change preserves the live browser route and separates running/saved geo results');
  stage = 'firefox';
  const p2 = await api(input => window.multizen.profiles.create(input), { name: 'Camoufox chain TWO', engine: 'camoufox', startUrl: 'http://website.invalid/', network: route });
  await api(id => window.multizen.profiles.launch(id), p2.id);
  const system = await api(() => window.multizen.system.info());
  assert.ok(system.mcpHttpUrl && system.mcpAuthToken, 'Isolated MCP transport needed to inspect Firefox');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'network-acceptance', version: '1' }, { capabilities: {} });
  client.onerror = () => {};
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', system.mcpHttpUrl), { requestInit: { headers: { Authorization: `Bearer ${system.mcpAuthToken}` } } }));
  const firefoxNavigation = await client.callTool({ name: 'navigate', arguments: { profile_id: p2.id, url: 'http://website.invalid/ready' } });
  assert.notEqual(firefoxNavigation.isError, true, JSON.stringify(firefoxNavigation));
  const extraction = await client.callTool({ name: 'extract', arguments: { profile_id: p2.id } });
  assert.match(JSON.stringify(extraction), /EXIT_TWO/);
  async function call(name, args) { return client.callTool({ name, arguments: args }); }
  async function waitText(id, expected) {
    const end = Date.now() + 20000;
    let result;
    do {
      result = await call('extract', { profile_id: id });
      if (!result.isError && JSON.stringify(result).includes(expected)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < end);
    assert.fail(`Missing ${expected}: ${JSON.stringify(result)}`);
  }
  for (const p of [p1, p2]) {
    const label = p.id === p1.id ? 'ONE' : 'TWO';
    await waitText(p.id, `WS_${label}`);
    const loopback = await call('navigate', { profile_id: p.id, url: `http://127.0.0.1:${origins[0]}/loopback` });
    assert.notEqual(loopback.isError, true, JSON.stringify(loopback));
    await waitText(p.id, `EXIT_${label}`);
    const tls = await call('navigate', { profile_id: p.id, url: `https://localhost:${secureOrigins[0]}/tls` });
    // Trust is scoped to this disposable browser context/profile only, never the OS or production.
    if (p.id === p1.id) {
        const cdp = await browserPage.context().newCDPSession(browserPage);
        await cdp.send('Security.setIgnoreCertificateErrors', { ignore: true });
        await browserPage.goto(`https://localhost:${secureOrigins[0]}/tls`);
    } else assert.notEqual(tls.isError, true, JSON.stringify(tls));
    await waitText(p.id, `EXIT_${label}`); await waitText(p.id, `WS_${label}`);
    check(`${p.engine}: HTTP, HTTPS, WS, WSS and loopback targets traverse the chain (isolated certificate trust/exception)`);
  }
  const listed = await client.callTool({ name: 'list_proxies', arguments: {} });
  assert.equal(JSON.stringify(listed).includes('fixture-pass'), false);
  check('real Camoufox renders through the new route; MCP observes the result and returns credential-free proxy records');
  await api(id => window.multizen.profiles.close(id), p1.id);
  const second = await client.callTool({ name: 'navigate', arguments: { profile_id: p2.id, url: 'http://website.invalid/independent' } });
  assert.notEqual(second.isError, true, JSON.stringify(second));
  const finalExtract = await client.callTool({ name: 'extract', arguments: { profile_id: p2.id } });
  assert.match(JSON.stringify(finalExtract), /EXIT_TWO/);
  check('closing one browser does not interrupt the other environment proxy bridge');
  await page.getByRole('tab', { name: '代理列表', exact: true }).click();
  await page.screenshot({ path: join(evidence, 'proxy-management.png') });
  await api(id => window.multizen.profiles.close(id), p2.id);
  stage = 'mode-matrix';
  const single = await api(input => window.multizen.network.create(input), { name: 'Reachable single exit', type: 'socks5', host: '127.0.0.1', port: exits[0].port, username: 'fixture-user', password: 'fixture-pass' });
  await api(patch => window.multizen.settings.update(patch), { appProxyMode: 'catalog', appProxyId: a1.id });
  for (const engine of ['cloakbrowser', 'camoufox']) {
    const p = await api(input => window.multizen.profiles.create(input), { name: `${engine} modes`, engine, startUrl: `http://127.0.0.1:${origins[0]}/direct`, network: { version: 1, mode: 'direct' } });
    for (const network of [{ version: 1, mode: 'direct' }, { version: 1, mode: 'profile', proxyId: single.id }, { version: 1, mode: 'app' }]) {
      await api(({ id, network }) => window.multizen.profiles.update(id, { network }), { id: p.id, network });
      const launched = await api(id => window.multizen.profiles.launch(id), p.id);
      const url = network.mode === 'direct' ? `http://127.0.0.1:${origins[0]}/direct` : 'http://website.invalid/mode';
      const nav = await call('navigate', { profile_id: p.id, url });
      assert.notEqual(nav.isError, true, JSON.stringify(nav)); await waitText(p.id, 'WS_ONE');
      const tlsUrl = `https://localhost:${secureOrigins[0]}/mode`;
      if (engine === 'cloakbrowser') {
        const instance = await chromium.connectOverCDP(launched.cdpEndpoint);
        const tab = instance.contexts()[0].pages()[0];
        const session = await tab.context().newCDPSession(tab);
        await session.send('Security.setIgnoreCertificateErrors', { ignore: true });
        await tab.goto(tlsUrl);
      } else {
        const tls = await call('navigate', { profile_id: p.id, url: tlsUrl });
        assert.notEqual(tls.isError, true, JSON.stringify(tls));
      }
      await waitText(p.id, 'WS_ONE');
      check(`${engine}: ${network.mode} mode renders HTTP, HTTPS, WS and WSS through the expected route`);
      if (network.mode === 'app') {
        await api(id => Promise.all([window.multizen.profiles.close(id), window.multizen.profiles.launch(id)]), p.id);
        const restarted = await call('navigate', { profile_id: p.id, url: 'http://website.invalid/restarted' });
        assert.notEqual(restarted.isError, true, JSON.stringify(restarted)); await waitText(p.id, 'WS_ONE');
        check(`${engine}: concurrent stop/relaunch leaves the new route ready and usable`);
      }
      await api(id => window.multizen.profiles.close(id), p.id);
    }
  }
  stage = 'fail-closed';
  await api(patch => window.multizen.settings.update(patch), { appProxyMode: 'catalog', appProxyId: a2.id });
  await api(({ id, network }) => window.multizen.profiles.update(id, { network }), { id: p2.id, network: { ...route, upstream: { source: 'catalog', proxyId: a1.id } } });
  for (const id of [p1.id, p2.id]) await api(id => window.multizen.profiles.launch(id), id);
  await fronts[1].close();
  await exits[0].close();
  for (const id of [p1.id, p2.id]) {
    const failed = await call('navigate', { profile_id: id, url: `http://127.0.0.1:${origins[0]}/must-not-bypass` });
    if (!failed.isError) {
      // Chromium's CDP Page.navigate can return an error page as a completed navigation.
      const content = JSON.stringify(await call('extract', { profile_id: id }));
      assert.doesNotMatch(content, /EXIT_ONE|EXIT_TWO/);
      assert.match(content, /chrome-error|ERR_SOCKS|ERR_PROXY|neterror/);
    }
    await api(id => window.multizen.profiles.close(id), id);
  }
  assert.equal(bypassHits, 0, 'Reachable origin must receive no traffic while A is down');
  check('Chromium refuses after A stops; Camoufox refuses after B stops; reachable origin receives zero bypass traffic');
  await client.close();
  assert.deepEqual(errors, []);
  report.result = 'PASS';
} catch (error) {
  report.result = 'FAIL'; report.stage = stage; report.error = error instanceof Error ? error.message : String(error);
  console.error('FAILED', stage, report.error);
  if (page) { await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {}); console.error((await page.locator('body').innerText().catch(() => '')).slice(0, 1800)); }
  process.exitCode = 1;
} finally {
  if (app) await app.close().catch(() => {});
  for (const service of managed.reverse()) await service.close().catch(() => {});
  report.pageErrors = errors;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  await writeFile(join(run, 'report.json'), JSON.stringify(report, null, 2));
  // Keep only this isolated test run for diagnostics; never delete the user's caches.
  await writeFile(join(run, 'runtime.log'), logs.replace(/fixture-pass/g, '[redacted]'));
  if (caDir.startsWith(join(tmpdir(), 'multizen-network-ca-'))) await rm(caDir, { recursive: true, force: true });
  console.log(JSON.stringify(report, null, 2));
}
