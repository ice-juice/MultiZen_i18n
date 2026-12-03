import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as tcpServer, connect as tcpConnect } from 'node:net';
import { spawn } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Explicit frozen manifest only: never consume a concurrently changing latest.json.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const desktop = join(root, 'apps/desktop');
const require = createRequire(join(desktop, 'package.json'));
const { _electron, chromium } = require('playwright-core');
function option(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  assert.ok(process.argv[index + 1] && !process.argv[index + 1].startsWith('--'), `Missing ${name} value`);
  return resolve(process.argv[index + 1]);
}
const manifestPath = option('--manifest');
assert.ok(manifestPath, 'Usage: node packaged-mcp.mjs --manifest <frozen package manifest> [--cloak-cache <directory>] [--camoufox-root <directory>]');
assert.equal(process.platform, 'win32'); assert.equal(process.arch, 'x64');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
assert.ok(manifest.executable && manifest.executableSha256 && manifest.sourceSha256);
const cloakSource = option('--cloak-cache', join(process.env.APPDATA, 'MultiZen/chromium/cloakbrowser'));
const camoufoxSource = option('--camoufox-root', join(desktop, 'release/network-acceptance/engines/camoufox'));
const runtime = join(root, 'scripts/search-engine-p0/.runtime');
await mkdir(runtime, { recursive: true });
const resumePrelaunch = option('--resume-prelaunch');
const resumeExisting = option('--resume-existing');
assert.ok(!(resumePrelaunch && resumeExisting), 'Choose one resume mode');
const resume = resumePrelaunch ?? resumeExisting;
if (resume) assert.ok(resume.startsWith(runtime + sep), 'Resume must name an owned runtime directory');
const evidence = resume ?? await mkdtemp(join(runtime, 'packaged-mcp-'));
const userData = join(evidence, 'user-data');
await mkdir(userData, { recursive: true });
if (resume) {
  const previous = JSON.parse(await readFile(join(evidence, 'report.json'), 'utf8'));
  assert.equal(previous.result, 'FAIL');
  if (resumePrelaunch) {
    assert.equal(previous.checks.length, 0);
    for (const path of [join(userData, 'mcp-token'), join(userData, 'data/profiles.db')]) {
      await readFile(path).then(() => { throw Error('Prelaunch resume requires no app token or database'); }, error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
  const attempt = Date.now();
  await writeFile(join(evidence, `prior-failure-${attempt}.json`), JSON.stringify(previous, null, 2));
  const priorLog = await readFile(join(evidence, 'app.log'), 'utf8').catch(() => '');
  if (priorLog) await writeFile(join(evidence, `prior-app-${attempt}.log`), priorLog);
}
const report = {
  startedAt: new Date().toISOString(), result: 'RUNNING', checks: [], failures: [], observations: {},
  artifact: { version: manifest.version, sourceSha256: manifest.sourceSha256, executableSha256: manifest.executableSha256 },
  boundaries: [
    'Real packaged Electron app, real preload and real authenticated HTTP MCP; isolated user data and copied cached engines; no forged readiness or skipped bootstrap.',
    'MCP creates, lists, updates, queries and launches profiles. Engine/startUrl/extension setup uses existing production IPC because MCP does not expose these fields.',
    'Native search configuration and saved/live state are tested; no native address-bar input or external search-result E2E is claimed.',
    'Legacy fixtures are a genuine pre-search-management SQLite schema migrated by the package; fingerprint generation only is reused by the fixture helper.',
    'Local HTTP fixture and controlled HTTP proxy prove storage and route preservation, not real provider availability, Internet proxy performance, or Xray.',
    'Chromium test extension is a local unpacked content script; Firefox extension support and real account login are outside this run.',
    'The unpacked packaged executable is exercised; NSIS installation, OS registration, upgrade and uninstall are not exercised by this script.',
  ],
};
let app, page, token, mcpPort, requestId = 0;
const created = [], appLogs = [], sockets = new Set();
const syntheticUser = 'search-fixture-user', syntheticPassword = `owned-${randomUUID()}`;
const expectedProxyAuth = `Basic ${Buffer.from(`${syntheticUser}:${syntheticPassword}`).toString('base64')}`;
const proxyRequests = [], fixtureRequests = [];
const fixtureHtml = '<!doctype html><html><meta charset="utf-8"><title>Packaged search fixture</title><label>Draft<input id="draft"></label><p id="fixture">Owned local fixture</p></html>';
const fixture = createServer((req, res) => {
  fixtureRequests.push({ path: req.url, host: req.headers.host });
  res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(fixtureHtml);
});
const proxy = createServer((req, res) => {
  if (req.headers['proxy-authorization'] !== expectedProxyAuth) {
    res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="owned-search-fixture"' }); res.end(); return;
  }
  let url; try { url = new URL(req.url); } catch { res.writeHead(400); res.end(); return; }
  if (url.hostname !== 'multizen-search-fixture.invalid') { res.writeHead(502); res.end(); return; }
  proxyRequests.push({ path: url.pathname, authenticated: true });
  res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(fixtureHtml);
});
proxy.on('connect', (req, socket, head) => {
  if (req.headers['proxy-authorization'] !== expectedProxyAuth) {
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="owned-search-fixture"\r\nContent-Length: 0\r\n\r\n'); return;
  }
  if (req.url !== 'multizen-search-fixture.invalid:80') { socket.end('HTTP/1.1 502 Owned fixture only\r\n\r\n'); return; }
  // MultiZen's existing SOCKS bridge tunnels through an HTTP upstream using
  // CONNECT even for an HTTP destination. Only this owned fixture is allowed.
  const upstream = tcpConnect({ host: '127.0.0.1', port: fixture.address().port }); sockets.add(upstream);
  upstream.on('close', () => sockets.delete(upstream));
  upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy());
  socket.once('close', () => upstream.destroy()); upstream.once('close', () => socket.destroy());
  upstream.once('connect', () => {
    proxyRequests.push({ tunnel: req.url, authenticated: true });
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    socket.pipe(upstream); upstream.pipe(socket);
  });
});
for (const server of [fixture, proxy]) server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
const redact = value => {
  let text = String(value);
  for (const [raw, replacement] of [[token, '<token>'], [syntheticPassword, '<synthetic-password>'], [expectedProxyAuth, '<synthetic-proxy-auth>'],
    [evidence, '<test-run>'], [pathToFileURL(root).href, '<project>'], [root, '<project>'], [process.env.USERPROFILE, '<user>']]) {
    if (raw) text = text.split(JSON.stringify(raw).slice(1, -1)).join(replacement).split(raw).join(replacement);
  }
  return text;
};
async function save() { await writeFile(join(evidence, 'report.json'), redact(JSON.stringify(report, null, 2)) + '\n'); }
async function check(name, detail = true) { report.checks.push({ name, detail }); console.log(`PASS ${name}`); await save(); }
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function hash(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 })) digest.update(chunk);
  return digest.digest('hex');
}
async function inventory(directory) {
  const result = {};
  async function visit(current) {
    for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      assert.ok(!entry.isSymbolicLink(), 'Fixture engine source must not contain links');
      const path = join(current, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) result[relative(directory, path).replaceAll('\\', '/')] = await hash(path);
    }
  }
  await visit(directory); return result;
}
function owned(path) { assert.ok(resolve(path).startsWith(resolve(userData) + sep), 'Mutation escaped owned user data'); return path; }
async function listen(server) { await new Promise((ok, no) => { server.once('error', no); server.listen(0, '127.0.0.1', ok); }); return server.address().port; }
async function freePort() { const server = tcpServer(); const port = await listen(server); await new Promise(ok => server.close(ok)); return port; }
async function rpc(method, params = {}, timeout = 180000) {
  const response = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }), signal: AbortSignal.timeout(timeout),
  });
  assert.equal(response.status, 200, `HTTP MCP ${response.status}`);
  const body = await response.json(); assert.ok(!body.error, JSON.stringify(body.error)); return body.result;
}
async function call(name, args = {}, expectError = false, timeout = 180000) {
  // Mutating calls are never blindly retried after a timeout/unknown outcome.
  const result = await rpc('tools/call', { name, arguments: args }, timeout);
  const text = result.content?.find(part => part.type === 'text')?.text;
  assert.ok(text, `${name} returned no text`); const data = JSON.parse(text);
  if (expectError) assert.equal(result.isError, true, `${name} unexpectedly succeeded`);
  else assert.ok(!result.isError, `${name}: ${JSON.stringify(data)}`);
  const rendered = JSON.stringify(data); assert.ok(!rendered.includes(syntheticPassword)); assert.ok(!rendered.includes(expectedProxyAuth));
  return data;
}
const status = async id => (await call('get_profile_search', { profile_id: id })).search;
async function evaluate(id, expression) {
  const data = await call('evaluate_js', { profile_id: id, expression });
  if (data?.result && Object.hasOwn(data.result, 'value')) return data.result.value;
  if (data && Object.hasOwn(data, 'value')) return data.value;
  return data;
}
async function launchApp() {
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: userData, MULTIZEN_NO_TELEMETRY: '1', MULTIZEN_SEARCH_DIAGNOSTICS: '1', DEBUG: 'pw:api' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL; delete env.MULTIZEN_SKIP_ENGINE_BOOTSTRAP;
  delete env.CAMOUFOX_INSTALL_DIR;
  app = await _electron.launch({ executablePath: manifest.executable, args: [], cwd: dirname(manifest.executable), env, timeout: 60000 });
  const logChunk = chunk => {
    const text = redact(chunk.toString()); appLogs.push(text);
    if (text.includes('[multizen-search]')) process.stdout.write(text);
  };
  app.process().stdout?.on('data', logChunk);
  app.process().stderr?.on('data', logChunk);
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), true);
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), userData);
  page = await app.firstWindow(); page.setDefaultTimeout(30000);
  await page.waitForFunction(() => !!window.multizen?.profiles?.searchState);
  const start = Date.now();
  for (;;) {
    const state = await page.evaluate(() => window.multizen.chromium.status());
    if (state.kind === 'ready') { report.observations.chromiumBootstrap = state; break; }
    assert.ok(Date.now() - start < 120000, `Real bootstrap did not become ready: ${JSON.stringify(state)}`);
    await delay(500);
  }
  token = (await readFile(join(userData, 'mcp-token'), 'utf8')).trim();
  assert.match(token, /^[a-f0-9]{64}$/);
  const tools = await rpc('tools/list'); assert.ok(tools.tools.some(tool => tool.name === 'get_profile_search'));
  return tools.tools;
}
async function closeApp() { if (app) { await app.close(); app = undefined; page = undefined; } }
async function closeProfile(id) { await call('close_profile', { profile_id: id }); assert.equal((await status(id)).isRunning, false); }
async function create(name, provider) {
  const profile = await call('create_profile', { name, ...(provider ? { search_provider: provider } : {}) });
  created.push(profile.id); return profile;
}
async function setupProfile(id, engine, startUrl, extension = false) {
  const profile = await page.evaluate(id => window.multizen.profiles.get(id), id);
  owned(profile.dataDir);
  const patch = { engine, startUrl };
  if (extension) {
    const extDir = owned(join(profile.dataDir, 'extensions/search-acceptance'));
    await mkdir(extDir, { recursive: true });
    await writeFile(join(extDir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Owned search acceptance', version: '1.0',
      content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['content.js'], run_at: 'document_idle' }] }));
    await writeFile(join(extDir, 'content.js'), 'document.documentElement.dataset.searchAcceptanceExtension="loaded";');
    patch.extensions = [{ id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'Owned search acceptance', version: '1.0', enabled: true, scope: 'profile', dir: 'extensions/search-acceptance', source: 'folder' }];
  }
  await page.evaluate(({ id, patch }) => window.multizen.profiles.update(id, patch), { id, patch });
  return profile;
}
async function seedLegacyProfiles() {
  const helper = join(evidence, 'seed-legacy.cjs'), out = join(evidence, 'legacy.json');
  const source = `import {defaultFingerprint} from ${JSON.stringify(join(root, 'packages/profile-manager/src/fingerprint.ts'))};
import {createRequire} from 'node:module';
const Database=createRequire(${JSON.stringify(join(desktop, 'package.json'))})('better-sqlite3');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const data=${JSON.stringify(userData)}, out=${JSON.stringify(out)};
fs.mkdirSync(path.join(data,'data/profiles'),{recursive:true});
const db=new Database(path.join(data,'data/profiles.db'));
db.exec("CREATE TABLE profiles(id TEXT PRIMARY KEY,name TEXT NOT NULL,notes TEXT,tags TEXT NOT NULL DEFAULT '[]',proxy TEXT,fingerprint TEXT NOT NULL,data_dir TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,last_opened_at TEXT,engine TEXT,search_provider TEXT)");
const rows=[];for(const engine of ['cloakbrowser','camoufox']){const id=crypto.randomUUID(),dir=path.join(data,'data/profiles',id),now=new Date().toISOString();fs.mkdirSync(dir,{recursive:true});db.prepare('INSERT INTO profiles(id,name,fingerprint,data_dir,created_at,updated_at,engine,search_provider) VALUES(?,?,?,?,?,?,?,?)').run(id,'Legacy '+engine,JSON.stringify(defaultFingerprint(id)),dir,now,now,engine,'legacy-reserved');rows.push({id,engine,dataDir:dir});}
if(db.prepare('PRAGMA table_info(profiles)').all().some(c=>c.name==='search_provider_managed'))throw Error('Not a legacy schema');db.close();fs.writeFileSync(out,JSON.stringify(rows));`;
  await require('esbuild').build({ stdin: { contents: source, resolveDir: root, sourcefile: 'seed-search-legacy.ts', loader: 'ts' }, outfile: helper, bundle: true, platform: 'node', format: 'cjs', target: 'node20', packages: 'external', logLevel: 'warning' });
  const child = spawn(require('electron'), [helper], { cwd: desktop, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout.on('data', b => { output += b; }); child.stderr.on('data', b => { output += b; });
  const code = await new Promise((ok, no) => { child.once('error', no); child.once('exit', ok); });
  assert.equal(code, 0, redact(output)); return JSON.parse(await readFile(out, 'utf8'));
}
let sourceBefore, legacy, fixturePort, proxyPort, camoufoxProfile;
const observedFingerprint = `JSON.stringify({language:navigator.language,languages:[...navigator.languages],platform:navigator.platform,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone})`;
try {
  console.log(`STAGE evidence ${evidence}`);
  assert.equal(await hash(manifest.executable), manifest.executableSha256);
  const asar = join(dirname(manifest.executable), 'resources/app.asar');
  report.artifact.asarSha256 = await hash(asar);
  report.artifact.packagedMainSha256 = createHash('sha256').update(require('@electron/asar').extractFile(asar, 'out\\main\\index.js')).digest('hex');
  assert.equal(report.artifact.packagedMainSha256, manifest.sourceSha256, 'Packaged main differs from frozen manifest');
  report.artifact.manifestSha256 = await hash(manifestPath);
  report.artifact.harnessSha256 = await hash(fileURLToPath(import.meta.url));
  console.log('STAGE hash original cached engines');
  sourceBefore = { cloakbrowser: await inventory(cloakSource), camoufox: await inventory(camoufoxSource) };
  await writeFile(join(evidence, 'source-engines.json'), JSON.stringify(sourceBefore, null, 2));
  if (resume) {
    console.log('STAGE validate and reuse owned engine copies');
    assert.deepEqual(await inventory(join(userData, 'chromium/cloakbrowser')), sourceBefore.cloakbrowser);
    assert.deepEqual(await inventory(join(userData, 'camoufox')), sourceBefore.camoufox);
  } else {
    console.log('STAGE copy cached engines to isolated user data');
    await cp(cloakSource, join(userData, 'chromium/cloakbrowser'), { recursive: true, errorOnExist: true, force: false });
    await cp(camoufoxSource, join(userData, 'camoufox'), { recursive: true, errorOnExist: true, force: false });
  }
  legacy = resumeExisting ? JSON.parse(await readFile(join(evidence, 'legacy.json'), 'utf8')) : await seedLegacyProfiles();
  if (resumeExisting) report.boundaries.push('This attempt reuses owned engine copies and the legacy catalog migrated during the preserved earlier attempt; new managed test profiles are created for this attempt. Earlier failures remain archived separately.');
  fixturePort = await listen(fixture); proxyPort = await listen(proxy); mcpPort = await freePort();
  const fixtureUrl = `http://127.0.0.1:${fixturePort}/`;
  await writeFile(join(userData, 'settings.json'), JSON.stringify({ uiLanguage: 'zh-CN', autoUpdate: false, engineAutoUpdate: false, usageReporting: false,
    mcpHttpEnabled: true, mcpHttpPort: mcpPort, closeToTray: false, startupInitialized: true, appProxyMode: 'direct', defaultSearchProvider: 'google', browserEngine: 'cloakbrowser' }));
  const tools = await launchApp();
  await check('real packaged app starts cached engine bootstrap and authenticated HTTP MCP', { version: manifest.version, bootstrap: report.observations.chromiumBootstrap });
  const createSchema = tools.find(tool => tool.name === 'create_profile').inputSchema;
  assert.deepEqual(createSchema.properties.search_provider.enum, ['google', 'bing', 'duckduckgo']);
  assert.equal(createSchema.additionalProperties, false);
  const unauthorized = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, { method: 'POST', body: '{}' });
  assert.equal(unauthorized.status, 401);
  await check('HTTP tool schema exposes only three providers and tokenless calls are rejected');
  const a = await create('Packaged initial Google'); assert.equal(a.search.savedProvider, 'google');
  await page.evaluate(() => window.multizen.settings.update({ defaultSearchProvider: 'bing' }));
  const b = await create('Packaged later Bing'); assert.equal(b.search.savedProvider, 'bing');
  assert.equal((await status(a.id)).savedProvider, 'google');
  assert.equal((await call('get_profile_search', { profile_number: a.profile_number })).id, a.id);
  await check('real HTTP creates snapshot the global default and status resolves environment number');
  const beforeCount = (await call('list_profiles')).profiles.length;
  for (const bad of [{ search_provider: 'baidu' }, { search_provider: 'https://custom.invalid/?q=%s' }, { searchProviderManaged: true }]) {
    const error = await call('create_profile', { name: 'Must reject', ...bad }, true); assert.equal(error.error.code, 'INVALID_INPUT');
  }
  assert.equal((await call('list_profiles')).profiles.length, beforeCount);
  await check('real HTTP rejects Baidu, custom URLs and forged management without creating rows');

  for (const engine of ['cloakbrowser', 'camoufox']) {
    console.log(`STAGE engine ${engine}`);
    const p = await create(`Packaged matrix ${engine}`, 'google');
    const raw = await setupProfile(p.id, engine, fixtureUrl, engine === 'cloakbrowser');
    if (engine === 'camoufox') camoufoxProfile = { ...p, dataDir: raw.dataDir };
    let fingerprint;
    for (const provider of ['google', 'bing', 'duckduckgo']) {
      await call('update_profile', { profile_id: p.id, search_provider: provider });
      console.log(`STAGE launch ${engine} ${provider}`);
      const launched = await call('launch_profile', { profile_id: p.id }, false, engine === 'camoufox' && provider === 'google' ? 900000 : 180000);
      assert.equal(launched.search.application.state, 'applied', JSON.stringify(launched.search));
      assert.equal(launched.search.application.actualProvider, provider); assert.equal(launched.search.isRunning, true);
      assert.equal(launched.search.application.capability, 'configuration-proven');
      assert.equal((await status(p.id)).application.actualProvider, provider);
      await call('navigate', { profile_id: p.id, url: fixtureUrl });
      const currentFingerprint = JSON.parse(await evaluate(p.id, observedFingerprint));
      fingerprint ??= currentFingerprint; assert.deepEqual(currentFingerprint, fingerprint);
      if (engine === 'cloakbrowser') {
        const started = Date.now();
        while (await evaluate(p.id, 'document.documentElement.dataset.searchAcceptanceExtension') !== 'loaded') {
          assert.ok(Date.now() - started < 10000, 'Unpacked extension did not load'); await delay(100);
        }
        const attached = await chromium.connectOverCDP(launched.cdpEndpoint, { noDefaults: true });
        try { assert.ok(attached.contexts()[0].pages().every(pg => !pg.url().startsWith('chrome://settings'))); }
        finally { await attached.close(); }
      }
      await check(`${engine}: HTTP launch applies ${provider} with stable fingerprint surfaces`, launched.search);
      await closeProfile(p.id);
    }
    await call('launch_profile', { profile_id: p.id });
    await call('navigate', { profile_id: p.id, url: fixtureUrl });
    await evaluate(p.id, "localStorage.setItem('search-persist','kept');document.cookie='searchSession=kept; SameSite=Lax';document.cookie='searchPersistent=kept; Max-Age=3600; SameSite=Lax';document.querySelector('#draft').value='preserve';true");
    const updated = await call('update_profile', { profile_id: p.id, search_provider: 'google' });
    assert.equal(updated.search.savedProvider, 'google'); assert.equal(updated.search.application.actualProvider, 'duckduckgo');
    assert.equal(updated.search.appliesOnNextLaunch, true);
    const live = JSON.parse(await evaluate(p.id, "JSON.stringify({cookie:document.cookie,draft:document.querySelector('#draft').value})"));
    assert.match(live.cookie, /searchSession=kept/); assert.equal(live.draft, 'preserve');
    const reused = await call('launch_profile', { profile_id: p.id }); assert.equal(reused.search.application.actualProvider, 'duckduckgo');
    await check(`${engine}: running save retains live draft, session cookie and actual provider until next launch`);
    await closeProfile(p.id);
    const relaunched = await call('launch_profile', { profile_id: p.id }); assert.equal(relaunched.search.application.actualProvider, 'google');
    await call('navigate', { profile_id: p.id, url: fixtureUrl });
    const persisted = JSON.parse(await evaluate(p.id, "JSON.stringify({storage:localStorage.getItem('search-persist'),cookie:document.cookie})"));
    assert.equal(persisted.storage, 'kept'); assert.match(persisted.cookie, /searchPersistent=kept/);
    await check(`${engine}: next launch applies saved provider and preserves persistent cookie/localStorage`);
    const parallel = await create(`Parallel ${engine}`, 'bing'); await setupProfile(parallel.id, engine, fixtureUrl);
    const second = await call('launch_profile', { profile_id: parallel.id }); assert.equal(second.search.application.actualProvider, 'bing');
    assert.equal((await status(p.id)).application.actualProvider, 'google');
    await closeProfile(parallel.id); assert.equal((await status(p.id)).isRunning, true);
    await check(`${engine}: two profiles have independent launch observations and one survives the other's close`);
    const cancelled = await call('update_profile', { profile_id: p.id, search_provider: null }); assert.equal(cancelled.search.managed, false);
    assert.equal(cancelled.search.application.actualProvider, 'google'); assert.equal(cancelled.search.appliesOnNextLaunch, true);
    await closeProfile(p.id); const unmanaged = await call('launch_profile', { profile_id: p.id });
    assert.equal(unmanaged.search.application.state, 'unmanaged'); assert.equal(unmanaged.search.managed, false);
    if (engine === 'camoufox') assert.equal(unmanaged.search.application.actualProvider, 'google');
    await check(`${engine}: null cancels management and restart remains unmanaged`, unmanaged.search);
    await closeProfile(p.id);
    const old = legacy.find(item => item.engine === engine);
    const oldStatus = await status(old.id); assert.equal(oldStatus.managed, false);
    await call('update_profile', { profile_id: old.id, name: `Legacy renamed ${engine}` });
    await setupProfile(old.id, engine, fixtureUrl);
    const oldLaunch = await call('launch_profile', { profile_id: old.id }); assert.equal(oldLaunch.search.application.state, 'unmanaged');
    await closeProfile(old.id);
    const browserFiles = await readdir(join(old.dataDir, 'engines', engine)); assert.ok(!browserFiles.some(name => name.includes('multizen-search')));
    await check(`${engine}: genuine legacy database migration and rename do not adopt search management`);
    const proxied = await call('create_profile', { name: `Proxy ${engine}`, search_provider: 'bing', proxy: { type: 'http', host: '127.0.0.1', port: proxyPort, username: syntheticUser, password: syntheticPassword } });
    created.push(proxied.id); await setupProfile(proxied.id, engine, 'about:blank');
    const proxyLaunch = await call('launch_profile', { profile_id: proxied.id }); assert.equal(proxyLaunch.search.application.actualProvider, 'bing');
    const marker = `/${engine}-${randomUUID()}`;
    await call('navigate', { profile_id: proxied.id, url: `http://multizen-search-fixture.invalid${marker}` });
    assert.equal(await evaluate(proxied.id, "document.querySelector('#fixture').textContent"), 'Owned local fixture');
    assert.ok(proxyRequests.some(item => item.path === marker && item.authenticated)
      || (proxyRequests.some(item => item.tunnel === 'multizen-search-fixture.invalid:80' && item.authenticated)
        && fixtureRequests.some(item => item.path === marker && item.host === 'multizen-search-fixture.invalid')));
    await call('list_profiles'); await closeProfile(proxied.id);
    await check(`${engine}: native search setup preserves an authenticated HTTP proxy route without credential disclosure`);
  }
  await closeApp(); await launchApp();
  assert.equal((await page.evaluate(() => window.multizen.settings.get())).defaultSearchProvider, 'bing');
  const afterRestart = await create('After application restart'); assert.equal(afterRestart.search.savedProvider, 'bing');
  assert.equal((await status(a.id)).savedProvider, 'google');
  await check('application restart persists global default and earlier profile snapshots');

  // The new process has not created its Firefox driver. Corrupt only the owned,
  // stopped candidate to cover an early resolver error before driver creation.
  await call('update_profile', { profile_id: camoufoxProfile.id, search_provider: 'bing' });
  const adoption = JSON.parse(await readFile(join(camoufoxProfile.dataDir, 'engines/camoufox/multizen-search-adoption.json'), 'utf8'));
  assert.match(adoption.candidateId, /^152\.0\.4-beta\.30-multizen-search-v1-[a-f0-9]{64}$/);
  assert.match(adoption.manifestHash, /^[a-f0-9]{64}$/);
  const compactId = adoption.candidateId.slice(-64); assert.match(compactId, /^[a-f0-9]{64}$/);
  let candidateDirectory = owned(join(userData, 'camoufox-search-candidates', compactId));
  try { assert.equal((await stat(candidateDirectory)).isDirectory(), true); }
  catch (error) {
    // Only a wholly absent compact directory may use the legacy layout. An
    // existing invalid/corrupt compact generation must fail before mutation.
    if (error.code !== 'ENOENT') throw error;
    candidateDirectory = owned(join(userData, 'camoufox-search-candidates', adoption.candidateId));
  }
  const candidateManifestPath = join(candidateDirectory, 'multizen-search-candidate.json');
  assert.equal(await hash(candidateManifestPath), adoption.manifestHash);
  assert.equal(JSON.parse(await readFile(candidateManifestPath, 'utf8')).candidateId, adoption.candidateId);
  const candidateFile = owned(join(candidateDirectory, 'distribution/policies.json'));
  const original = await readFile(candidateFile);
  try {
    await writeFile(candidateFile, Buffer.concat([original, Buffer.from('\n ')]));
    await call('launch_profile', { profile_id: camoufoxProfile.id }, true);
    const failed = await status(camoufoxProfile.id);
    assert.equal(failed.isRunning, false); assert.equal(failed.application.state, 'pending');
    assert.equal(failed.savedProvider, 'bing'); assert.equal(failed.lastAttempt.reasonCode, 'SEARCH_ADOPTED_CANDIDATE_UNAVAILABLE');
    await check('early candidate integrity failure is queryable as lastAttempt while stopped choice stays pending', failed);
  } finally { await writeFile(candidateFile, original); }
  const recovered = await call('launch_profile', { profile_id: camoufoxProfile.id });
  assert.equal(recovered.search.application.actualProvider, 'bing'); assert.equal(recovered.search.lastAttempt, undefined);
  await closeProfile(camoufoxProfile.id); assert.equal((await status(camoufoxProfile.id)).lastAttempt, undefined);
  await check('restored owned candidate retries successfully and clears stale failure diagnostics');
  assert.equal(await hash(manifest.executable), report.artifact.executableSha256);
  assert.equal(await hash(asar), report.artifact.asarSha256);
  assert.equal(await hash(fileURLToPath(import.meta.url)), report.artifact.harnessSha256);
  await check('frozen executable and app.asar are unchanged after acceptance');
  report.result = 'PASS';
} catch (error) {
  report.result = 'FAIL'; report.failures.push(redact(error?.stack ?? error)); process.exitCode = 1;
  if (page) await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
} finally {
  if (app) {
    for (const id of [...created, ...(legacy ?? []).map(p => p.id)]) {
      try { if ((await status(id)).isRunning) await closeProfile(id); } catch (e) { report.failures.push(`cleanup: ${redact(e?.message ?? e)}`); }
    }
    await closeApp().catch(e => report.failures.push(`app cleanup: ${redact(e?.message ?? e)}`));
  }
  for (const socket of sockets) socket.destroy();
  await Promise.all([fixture, proxy].map(server => new Promise(ok => server.close(() => ok()))));
  if (sourceBefore) {
    try {
      const after = { cloakbrowser: await inventory(cloakSource), camoufox: await inventory(camoufoxSource) };
      report.observations.sourceEnginesUnchanged = JSON.stringify(after) === JSON.stringify(sourceBefore);
      assert.equal(report.observations.sourceEnginesUnchanged, true);
    } catch (e) { report.failures.push(`source engine verification: ${redact(e?.message ?? e)}`); }
  }
  if (report.failures.length) { report.result = 'FAIL'; process.exitCode = 1; }
  report.finishedAt = new Date().toISOString(); await save();
  await writeFile(join(evidence, 'app.log'), appLogs.join(''));
  console.log(JSON.stringify({ result: report.result, checks: report.checks.length, failures: report.failures, evidence }));
}
