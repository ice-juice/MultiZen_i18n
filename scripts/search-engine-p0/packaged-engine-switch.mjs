import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:http';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(join(root, 'apps/desktop/package.json'));
function argument(name) {
  const index = process.argv.indexOf(name); assert.ok(index >= 0 && process.argv[index + 1], `${name} is required`);
  return resolve(process.argv[index + 1]);
}
const manifestPath = argument('--manifest'), userData = argument('--user-data');
assert.ok(userData.startsWith(join(root, 'scripts/search-engine-p0/.runtime') + sep), 'Only owned test data is accepted');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const evidence = join(dirname(userData), `engine-switch-${Date.now()}`); await mkdir(evidence);
const report = { result: 'RUNNING', startedAt: new Date().toISOString(), checks: [], failures: [], observations: {},
  artifact: { version: manifest.version, sourceSha256: manifest.sourceSha256, executableSha256: manifest.executableSha256 },
  boundary: 'Real packaged app, real authenticated HTTP MCP and production engine-update IPC; one newly created managed profile switches Chromium to Camoufox to Chromium. Local fixture storage only; no native toolbar, external results, installer execution, or real account-login claim.' };
let app, page, profileId, token, sequence = 0;
const logs = [], sockets = new Set();
const fixture = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end('<!doctype html><title>Engine switch fixture</title><p id="fixture">Owned engine switch</p>'); });
fixture.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
const portable = value => {
  let text = String(value);
  for (const [raw, replacement] of [[token, '<token>'], [dirname(userData), '<test-run>'], [pathToFileURL(root).href, '<project>'], [root, '<project>'], [process.env.USERPROFILE, '<user>']]) {
    if (raw) text = text.split(JSON.stringify(raw).slice(1, -1)).join(replacement).split(raw).join(replacement);
  }
  return text;
};
async function hash(path) { const h = createHash('sha256'); for await (const b of createReadStream(path)) h.update(b); return h.digest('hex'); }
async function inventory(directory) {
  const records = {};
  async function visit(path) {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      assert.ok(!entry.isSymbolicLink()); const current = join(path, entry.name);
      if (entry.isDirectory()) await visit(current);
      else if (entry.isFile()) records[relative(directory, current).replaceAll('\\', '/')] = await hash(current);
    }
  }
  await visit(directory); return records;
}
async function save() { await writeFile(join(evidence, 'report.json'), portable(JSON.stringify(report, null, 2)) + '\n'); }
async function check(name, detail = true) { report.checks.push({ name, detail }); console.log(`PASS ${name}`); await save(); }
const settings = JSON.parse(await readFile(join(userData, 'settings.json'), 'utf8'));
async function call(name, args = {}, timeout = 180000) {
  const response = await fetch(`http://127.0.0.1:${settings.mcpHttpPort}/mcp`, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method: 'tools/call', params: { name, arguments: args } }), signal: AbortSignal.timeout(timeout) });
  assert.equal(response.status, 200); const body = await response.json(); assert.ok(!body.error, JSON.stringify(body.error));
  const data = JSON.parse(body.result.content.find(item => item.type === 'text').text);
  assert.ok(!body.result.isError, JSON.stringify(data)); return data;
}
async function evaluate(expression) {
  const value = await call('evaluate_js', { profile_id: profileId, expression });
  if (value?.result && Object.hasOwn(value.result, 'value')) return value.result.value;
  if (value && Object.hasOwn(value, 'value')) return value.value;
  return value;
}
async function stop() { await call('close_profile', { profile_id: profileId }); assert.equal((await call('get_profile_search', { profile_id: profileId })).search.isRunning, false); }
try {
  console.log(`STAGE engine-switch evidence ${evidence}`);
  assert.equal(await hash(manifest.executable), manifest.executableSha256);
  const archive = join(dirname(manifest.executable), 'resources/app.asar'); report.artifact.asarSha256 = await hash(archive);
  assert.equal(createHash('sha256').update(require('@electron/asar').extractFile(archive, 'out\\main\\index.js')).digest('hex'), manifest.sourceSha256);
  await new Promise(ok => fixture.listen(0, '127.0.0.1', ok)); const fixtureUrl = `http://127.0.0.1:${fixture.address().port}/`;
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: userData, MULTIZEN_NO_TELEMETRY: '1', DEBUG: 'pw:api' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL; delete env.MULTIZEN_SKIP_ENGINE_BOOTSTRAP; delete env.CAMOUFOX_INSTALL_DIR;
  app = await require('playwright-core')._electron.launch({ executablePath: manifest.executable, cwd: dirname(manifest.executable), args: [], env, timeout: 60000 });
  app.process().stdout?.on('data', b => logs.push(portable(b.toString()))); app.process().stderr?.on('data', b => logs.push(portable(b.toString())));
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), true);
  page = await app.firstWindow(); await page.waitForFunction(() => !!window.multizen?.profiles?.searchState);
  token = (await readFile(join(userData, 'mcp-token'), 'utf8')).trim();
  const created = await call('create_profile', { name: 'Packaged cross-engine search', search_provider: 'bing' }); profileId = created.id;
  const original = await page.evaluate(id => window.multizen.profiles.get(id), profileId);
  assert.ok(original.dataDir.startsWith(userData + sep));
  await page.evaluate(({ id, url }) => window.multizen.profiles.update(id, { engine: 'cloakbrowser', startUrl: url }), { id: profileId, url: fixtureUrl });
  const first = await call('launch_profile', { profile_id: profileId });
  assert.equal(first.search.application.state, 'applied'); assert.equal(first.search.application.actualProvider, 'bing');
  await call('navigate', { profile_id: profileId, url: fixtureUrl });
  await evaluate("localStorage.setItem('cross-engine','chromium-kept');document.cookie='crossChromium=kept; Max-Age=3600; SameSite=Lax';true");
  const initialDocument = JSON.parse(await evaluate("JSON.stringify({url:location.href,storage:localStorage.getItem('cross-engine'),cookie:document.cookie})"));
  const cookieResponse = await call('get_cookies', { profile_id: profileId, urls: [fixtureUrl] });
  const initialCookies = cookieResponse.cookies.filter(cookie => cookie.name === 'crossChromium')
    .map(({ name, expires, path, domain, session }) => ({ name, expires, path, domain, session }));
  report.observations.beforeFirstClose = { document: initialDocument, cookies: initialCookies }; await save();
  assert.match(initialDocument.cookie, /crossChromium=kept/); assert.equal(initialCookies.length, 1);
  assert.equal(initialCookies[0].path, '/'); assert.ok(initialCookies[0].expires > Date.now() / 1000);
  await check('single managed Bing profile starts on Chromium with immediate DOM and native persistent-cookie readback', first.search);
  const refused = await page.evaluate(async id => {
    try { await window.multizen.profiles.update(id, { engine: 'camoufox' }); return { accepted: true }; }
    catch (error) {
      let errorCode = error?.errorCode ?? error?.code;
      // Electron contextBridge can drop custom Error fields. The production
      // preload carries machine metadata in the same marker parsed by the UI.
      const message = typeof error?.message === 'string' ? error.message : '';
      const prefix = 'MULTIZEN_UI_ERROR:', position = message.indexOf(prefix);
      if (!errorCode && position >= 0) errorCode = JSON.parse(message.slice(position + prefix.length)).errorCode;
      return { accepted: false, errorCode };
    }
  }, profileId);
  assert.equal(refused.accepted, false); assert.equal(refused.errorCode ?? refused.code, 'PROFILE_RUNNING_ENGINE_CHANGE');
  assert.equal((await page.evaluate(id => window.multizen.profiles.get(id), profileId)).engine, 'cloakbrowser');
  await check('production IPC rejects changing the engine of a running profile', refused);
  await stop();
  // A same-engine close/relaunch control separates cookie persistence from the
  // subsequent engine switch. No fixed sleep is used to force persistence.
  await call('launch_profile', { profile_id: profileId });
  await call('navigate', { profile_id: profileId, url: fixtureUrl });
  const beforeSwitch = JSON.parse(await evaluate("JSON.stringify({storage:localStorage.getItem('cross-engine'),cookie:document.cookie})"));
  report.observations.sameEngineRestart = beforeSwitch; await save();
  assert.equal(beforeSwitch.storage, 'chromium-kept'); assert.match(beforeSwitch.cookie, /crossChromium=kept/);
  await check('same-engine close/relaunch control retains the confirmed persistent cookie', beforeSwitch);
  await stop();
  await page.evaluate(id => window.multizen.profiles.update(id, { engine: 'camoufox' }), profileId);
  const firefox = await call('launch_profile', { profile_id: profileId }, 900000);
  assert.equal(firefox.search.savedProvider, 'bing'); assert.equal(firefox.search.application.state, 'applied'); assert.equal(firefox.search.application.actualProvider, 'bing');
  await call('navigate', { profile_id: profileId, url: fixtureUrl });
  assert.equal(await evaluate("localStorage.getItem('cross-engine')"), null);
  await evaluate("localStorage.setItem('cross-engine','firefox-kept');document.cookie='crossFirefox=kept; Max-Age=3600; SameSite=Lax';true");
  await stop();
  const firefoxDirectory = join(original.dataDir, 'engines/camoufox'); const before = await inventory(firefoxDirectory);
  assert.ok(before['multizen-search-adoption.json']); assert.ok(before['cookies.sqlite']);
  await check('switching the same stopped profile to Camoufox retains Bing with separate browser storage', firefox.search);
  await page.evaluate(id => window.multizen.profiles.update(id, { engine: 'cloakbrowser' }), profileId);
  const returned = await call('launch_profile', { profile_id: profileId });
  assert.equal(returned.search.savedProvider, 'bing'); assert.equal(returned.search.application.state, 'applied'); assert.equal(returned.search.application.actualProvider, 'bing');
  await call('navigate', { profile_id: profileId, url: fixtureUrl });
  const storage = JSON.parse(await evaluate("JSON.stringify({storage:localStorage.getItem('cross-engine'),cookie:document.cookie})"));
  assert.equal(storage.storage, 'chromium-kept'); assert.match(storage.cookie, /crossChromium=kept/); assert.doesNotMatch(storage.cookie, /crossFirefox/);
  await stop(); assert.deepEqual(await inventory(firefoxDirectory), before);
  await check('switching back restores Chromium cookie/localStorage and leaves the closed Firefox directory byte-for-byte intact', { search: returned.search, firefoxFiles: Object.keys(before).length });
  assert.equal(await hash(manifest.executable), manifest.executableSha256); assert.equal(await hash(archive), report.artifact.asarSha256);
  report.result = 'PASS';
} catch (error) { report.result = 'FAIL'; report.failures.push(portable(error?.stack ?? error)); process.exitCode = 1; }
finally {
  if (app) {
    if (profileId) await call('close_profile', { profile_id: profileId }).catch(error => report.failures.push(portable(error?.message ?? error)));
    await app.close().catch(error => report.failures.push(portable(error?.message ?? error)));
  }
  for (const socket of sockets) socket.destroy(); await new Promise(ok => fixture.close(() => ok()));
  if (report.failures.length) { report.result = 'FAIL'; process.exitCode = 1; }
  report.finishedAt = new Date().toISOString(); await save(); await writeFile(join(evidence, 'app.log'), logs.join(''));
  console.log(JSON.stringify({ result: report.result, checks: report.checks.length, failures: report.failures, evidence }));
}
