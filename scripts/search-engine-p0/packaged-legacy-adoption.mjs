import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:http';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(join(root, 'apps/desktop/package.json'));
function argument(name) { const i = process.argv.indexOf(name); assert.ok(i >= 0 && process.argv[i + 1], `${name} required`); return resolve(process.argv[i + 1]); }
const manifestPath = argument('--manifest'), userData = argument('--user-data');
assert.ok(userData.startsWith(join(root, 'scripts/search-engine-p0/.runtime') + sep));
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const settings = JSON.parse(await readFile(join(userData, 'settings.json'), 'utf8'));
const legacy = JSON.parse(await readFile(join(dirname(userData), 'legacy.json'), 'utf8'));
assert.deepEqual(legacy.map(p => p.engine).sort(), ['camoufox', 'cloakbrowser']);
const evidence = join(dirname(userData), `legacy-adoption-${Date.now()}`); await mkdir(evidence);
const report = { result: 'RUNNING', startedAt: new Date().toISOString(), checks: [], failures: [],
  artifact: { version: manifest.version, executableSha256: manifest.executableSha256, sourceSha256: manifest.sourceSha256 },
  boundary: 'Targets exactly the two original pre-management legacy SQLite fixtures already migrated and actually launched unmanaged by packaged-mcp. Real packaged IPC/HTTP MCP and real engines; checks explicit Google adoption preserves profile identity/data directory/fingerprint. No native toolbar, external results-page or real login claim.' };
let app, page, token, seq = 0;
const logs = [];
const fixture = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Legacy adoption fixture</title><p>Owned local fixture</p>'); });
function portable(value) {
  let text = String(value);
  for (const [raw, marker] of [[token, '<token>'], [dirname(userData), '<test-run>'], [pathToFileURL(root).href, '<project>'], [root, '<project>'], [process.env.USERPROFILE, '<user>']]) {
    if (raw) text = text.split(JSON.stringify(raw).slice(1, -1)).join(marker).split(raw).join(marker);
  }
  return text;
}
async function hash(path) { const h = createHash('sha256'); for await (const b of createReadStream(path)) h.update(b); return h.digest('hex'); }
async function save() { await writeFile(join(evidence, 'report.json'), portable(JSON.stringify(report, null, 2)) + '\n'); }
async function check(name, detail) { report.checks.push({ name, detail }); console.log(`PASS ${name}`); await save(); }
async function call(name, args, timeout = 180000) {
  const response = await fetch(`http://127.0.0.1:${settings.mcpHttpPort}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } }), signal: AbortSignal.timeout(timeout) });
  assert.equal(response.status, 200); const body = await response.json(); assert.ok(!body.error, JSON.stringify(body.error));
  const result = JSON.parse(body.result.content.find(item => item.type === 'text').text); assert.ok(!body.result.isError, JSON.stringify(result)); return result;
}
try {
  console.log(`STAGE legacy-adoption evidence ${evidence}`);
  assert.equal(await hash(manifest.executable), manifest.executableSha256);
  const archive = join(dirname(manifest.executable), 'resources/app.asar'); report.artifact.asarSha256 = await hash(archive);
  assert.equal(createHash('sha256').update(require('@electron/asar').extractFile(archive, 'out\\main\\index.js')).digest('hex'), manifest.sourceSha256);
  report.artifact.harnessSha256 = await hash(fileURLToPath(import.meta.url));
  await new Promise(ok => fixture.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${fixture.address().port}/`;
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: userData, MULTIZEN_NO_TELEMETRY: '1', DEBUG: 'pw:api' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL; delete env.MULTIZEN_SKIP_ENGINE_BOOTSTRAP; delete env.CAMOUFOX_INSTALL_DIR;
  app = await require('playwright-core')._electron.launch({ executablePath: manifest.executable, cwd: dirname(manifest.executable), args: [], env, timeout: 60000 });
  app.process().stdout?.on('data', b => logs.push(portable(b.toString()))); app.process().stderr?.on('data', b => logs.push(portable(b.toString())));
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), true);
  page = await app.firstWindow(); await page.waitForFunction(() => !!window.multizen?.profiles?.searchState);
  token = (await readFile(join(userData, 'mcp-token'), 'utf8')).trim();
  for (const old of legacy) {
    const before = await page.evaluate(id => window.multizen.profiles.get(id), old.id);
    assert.equal(before.id, old.id); assert.equal(before.dataDir, old.dataDir); assert.equal(before.engine, old.engine);
    assert.equal(before.searchProviderManaged, false);
    const browserDir = join(before.dataDir, 'engines', old.engine);
    assert.ok(before.dataDir.startsWith(userData + sep));
    const filesBefore = await readdir(browserDir); assert.ok(filesBefore.length > 0);
    assert.ok(!filesBefore.includes('multizen-search-adoption.json'));
    const initial = await call('get_profile_search', { profile_id: old.id }); assert.equal(initial.search.managed, false); assert.equal(initial.search.isRunning, false);
    await page.evaluate(({ id, url }) => window.multizen.profiles.update(id, { startUrl: url }), { id: old.id, url });
    const saved = await call('update_profile', { profile_id: old.id, search_provider: 'google' });
    assert.equal(saved.search.managed, true); assert.equal(saved.search.savedProvider, 'google'); assert.equal(saved.search.application.state, 'pending');
    const launched = await call('launch_profile', { profile_id: old.id }, old.engine === 'camoufox' ? 900000 : 180000);
    assert.equal(launched.search.managed, true); assert.equal(launched.search.application.state, 'applied'); assert.equal(launched.search.application.actualProvider, 'google');
    const after = await page.evaluate(id => window.multizen.profiles.get(id), old.id);
    assert.equal(after.id, before.id); assert.equal(after.dataDir, before.dataDir); assert.equal(after.engine, before.engine);
    assert.deepEqual(after.fingerprint, before.fingerprint);
    await call('close_profile', { profile_id: old.id });
    if (old.engine === 'camoufox') assert.ok((await readdir(browserDir)).includes('multizen-search-adoption.json'));
    await check(`${old.engine}: existing unmanaged legacy profile explicitly adopts Google without identity/data-directory/fingerprint replacement`, {
      profileId: old.id, previouslyUnmanaged: true, previousBrowserFiles: filesBefore.length, identityPreserved: true, dataDirectoryPreserved: true,
      fingerprintPreserved: true, search: launched.search,
    });
  }
  assert.equal(await hash(manifest.executable), manifest.executableSha256); assert.equal(await hash(archive), report.artifact.asarSha256);
  assert.equal(await hash(fileURLToPath(import.meta.url)), report.artifact.harnessSha256);
  report.result = 'PASS';
} catch (error) { report.result = 'FAIL'; report.failures.push(portable(error?.stack ?? error)); process.exitCode = 1; }
finally {
  if (app) {
    for (const old of legacy) await call('close_profile', { profile_id: old.id }).catch(error => report.failures.push(portable(error?.message ?? error)));
    await app.close().catch(error => report.failures.push(portable(error?.message ?? error)));
  }
  fixture.closeAllConnections(); await new Promise(ok => fixture.close(() => ok()));
  if (report.failures.length) { report.result = 'FAIL'; process.exitCode = 1; }
  report.finishedAt = new Date().toISOString(); await save(); await writeFile(join(evidence, 'app.log'), logs.join(''));
  console.log(JSON.stringify({ result: report.result, checks: report.checks.length, failures: report.failures, evidence }));
}
