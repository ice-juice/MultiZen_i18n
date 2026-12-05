import { controlValue } from "../../apps/desktop/scripts/select-control.mjs";
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Run only against the frozen repaired package. Never launch the original
// long-path candidate, nor use another application's settings/profile store.
const project = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const desktop = join(project, 'apps/desktop');
const require = createRequire(join(desktop, 'package.json'));
const { _electron } = require('playwright-core');
function option(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = process.argv[index + 1]; assert.ok(value && !value.startsWith('--'), `${name} requires a value`);
  return resolve(value);
}
const manifestPath = option('--manifest');
assert.ok(manifestPath, 'Pass --manifest <frozen search.4 manifest>');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
assert.match(manifest.version, /^0\.4\.7-search\.4$/);
assert.ok(manifest.executable && manifest.executableSha256 && manifest.sourceSha256);
assert.equal(process.platform, 'win32'); assert.equal(process.arch, 'x64');
const sourceData = option('--source-cache', join(project, 'scripts/search-engine-p0/.runtime/packaged-mcp-kyGY02/user-data'));
const markerSource = option('--adoption-marker', join(sourceData, 'data/profiles/95ab322a-1e9a-41fb-83a9-acda25bd4c4b/engines/camoufox/multizen-search-adoption.json'));
const markerBytes = await readFile(markerSource);
const marker = JSON.parse(markerBytes.toString('utf8'));
assert.equal(marker.schemaVersion, 2);
assert.match(marker.candidateId, /^152\.0\.4-beta\.30-multizen-search-v1-[a-f0-9]{64}$/);
assert.match(marker.manifestHash, /^[a-f0-9]{64}$/);
const sourceCandidate = join(sourceData, 'camoufox-search-candidates', marker.candidateId);
const candidateManifestPath = join(sourceCandidate, 'multizen-search-candidate.json');
const candidateManifest = JSON.parse(await readFile(candidateManifestPath, 'utf8'));
assert.equal(candidateManifest.candidateId, marker.candidateId);
const digest = marker.candidateId.slice(-64);
const runtimeRoot = join(project, 'scripts/search-engine-p0/.runtime'); await mkdir(runtimeRoot, { recursive: true });
const resumeRun = option('--resume-pre-app');
if (resumeRun) assert.ok(resumeRun.startsWith(runtimeRoot + sep) && /user-fixes-[A-Za-z0-9]+$/.test(resumeRun));
const run = resumeRun ?? await mkdtemp(join(runtimeRoot, 'user-fixes-'));
const userDataBase = join(run, 'long-user-data-');
const baselineBytes = Buffer.byteLength(join(userDataBase, 'camoufox-search-candidates', marker.candidateId, 'dependentlibs.list'), 'utf8');
assert.ok(baselineBytes <= 270, 'Workspace path is too long for this 270-byte fixture');
const userData = `${userDataBase}${'x'.repeat(270 - baselineBytes)}`;
const candidates = join(userData, 'camoufox-search-candidates');
const legacyCandidate = join(candidates, marker.candidateId), compactCandidate = join(candidates, digest);
const oldPathBytes = Buffer.byteLength(join(legacyCandidate, 'dependentlibs.list'), 'utf8');
const compactPathBytes = Buffer.byteLength(join(compactCandidate, 'dependentlibs.list'), 'utf8');
assert.ok(oldPathBytes >= 260 && compactPathBytes < 260);
const evidence = join(project, 'docs/audit/evidence/search-user-fixes', run.split(sep).at(-1));
await mkdir(evidence, { recursive: true }); await mkdir(userData, { recursive: true });
if (resumeRun) {
  const previous = JSON.parse(await readFile(join(run, 'report.json'), 'utf8'));
  const fixture = JSON.parse(await readFile(join(run, 'fixture.json'), 'utf8'));
  assert.equal(previous.result, 'FAIL'); assert.equal(previous.checks.length, 1);
  assert.equal(previous.failures[0].group, 'fixture-or-app');
  assert.equal(previous.observations.sourceEnginesAndMarkerUnchanged, true);
  assert.equal(fixture.userData, userData); assert.equal(fixture.manifestPath, manifestPath); assert.equal(fixture.sourceData, sourceData);
  for (const filename of ['report.json', 'app.log', 'packaged-user-fixes.mjs']) {
    await cp(join(evidence, filename), join(evidence, `pre-app-failure-${filename}`));
  }
}
const protectedUserPid = 74468;
function processPresent(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
const report = {
  result: 'RUNNING', startedAt: new Date().toISOString(), checks: [], failures: [], screenshots: [], observations: {},
  artifact: { version: manifest.version, executableSha256: manifest.executableSha256, sourceSha256: manifest.sourceSha256 },
  fixture: { oldDependentlibsUtf8Bytes: oldPathBytes, compactDependentlibsUtf8Bytes: compactPathBytes, candidateId: marker.candidateId, manifestHash: marker.manifestHash },
  protectedUserPid, protectedUserPresentBefore: processPresent(protectedUserPid),
  boundaries: [
    'A new long userData uses independent settings, catalog and profiles. Source engine caches and one legitimate adoption marker are read-only; no user credentials, settings, profile history or search results are copied.',
    'Real packaged Electron/preload IPC and real Camoufox are used. The full-ID legacy candidate is never executed; the package must validate and copy it to a full 64-hex directory before launch.',
    'Network checks use the existing credential-free local SOCKS5 service at 127.0.0.1:10808 and the real GitHub latest-release endpoint. HTTP status can change externally; report the observed response, never fake a 404.',
    'No MCP server, fake readiness, native address-bar input, Internet search-result acceptance, or NSIS installation is part of this check.',
    'Only test-owned applications/profiles are closed. Existing user application PID and unrelated browsers are not controlled.',
  ],
};
if (resumeRun) report.boundaries.push('Reuses the exact owned cache prepared and fully hashed in the preserved pre-app attempt; no profile/browser operation had started. The final owned legacy/compact trees are hashed again; source manifests/marker are reread without repeating the original multi-gigabyte source scan.');
let app, page;
const profiles = [], pageErrors = [], applicationLogs = [];
let sourceInventories, legacyInventory;
function portable(value) {
  let result = String(value);
  for (const [raw, replacement] of [[userData, '<test-user-data>'], [run, '<test-run>'], [sourceData, '<source-cache>'], [pathToFileURL(project).href, '<project>'], [project, '<project>'], [process.env.USERPROFILE, '<user>']]) {
    if (raw) result = result.split(JSON.stringify(raw).slice(1, -1)).join(replacement).split(raw.replaceAll('\\', '/')).join(replacement).split(raw).join(replacement);
  }
  return result;
}
async function save() {
  const serialized = portable(JSON.stringify(report, null, 2)) + '\n';
  await writeFile(join(run, 'report.json'), serialized); await writeFile(join(evidence, 'report.json'), serialized);
}
async function check(name, detail = true) { report.checks.push({ name, detail }); console.log(`PASS ${name}`); await save(); }
const delay = ms => new Promise(ok => setTimeout(ok, ms));
async function hash(path) { const h = createHash('sha256'); for await (const bytes of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 })) h.update(bytes); return h.digest('hex'); }
async function inventory(directory) {
  const files = {};
  async function visit(current) {
    for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      assert.ok(!entry.isSymbolicLink(), 'Engine fixture must not contain symlinks');
      const path = join(current, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) files[relative(directory, path).replaceAll('\\', '/')] = await hash(path);
      else throw Error('Unexpected engine file type');
    }
  }
  await visit(directory); return files;
}
function inside(path) { assert.ok(resolve(path).startsWith(resolve(userData) + sep), 'Operation escaped owned data'); return path; }
async function screenshot(name) {
  const filename = `${name}.png`; await page.screenshot({ path: join(evidence, filename), fullPage: true });
  report.screenshots.push(filename); await save();
}
async function closed(id) {
  await page.evaluate(id => window.multizen.profiles.close(id), id);
  assert.equal((await page.evaluate(id => window.multizen.profiles.searchState(id), id)).isRunning, false);
}
async function group(name, operation) {
  try { await operation(); }
  catch (error) { report.failures.push({ group: name, error: portable(error?.stack ?? error) }); await save(); }
}

try {
  console.log(`STAGE evidence ${evidence}`);
  assert.equal(await hash(manifest.executable), manifest.executableSha256);
  const asar = join(dirname(manifest.executable), 'resources/app.asar'); report.artifact.asarSha256 = await hash(asar);
  const packagedMain = require('@electron/asar').extractFile(asar, 'out\\main\\index.js');
  assert.equal(createHash('sha256').update(packagedMain).digest('hex'), manifest.sourceSha256);
  report.artifact.manifestSha256 = await hash(manifestPath);
  report.artifact.harnessSha256 = await hash(fileURLToPath(import.meta.url));
  assert.equal(await hash(candidateManifestPath), marker.manifestHash);
  const expectedCandidate = { ...candidateManifest.candidateFiles, 'multizen-search-candidate.json': marker.manifestHash };
  if (resumeRun) {
    console.log('STAGE reuse fully verified pre-app cache and legacy baseline');
    const previousInventories = JSON.parse(await readFile(join(evidence, 'source-engine-hashes.json'), 'utf8'));
    assert.deepEqual(previousInventories.candidate, expectedCandidate);
    legacyInventory = previousInventories.candidate;
    assert.equal(await hash(join(legacyCandidate, 'multizen-search-candidate.json')), marker.manifestHash);
    report.observations.sourceFullHashEvidence = 'pre-app-failure-report.json';
  } else {
    console.log('STAGE hash original, full-ID candidate and cached Chromium');
    sourceInventories = { original: await inventory(join(sourceData, 'camoufox')), candidate: await inventory(sourceCandidate), chromium: await inventory(join(sourceData, 'chromium/cloakbrowser')) };
    assert.deepEqual(sourceInventories.candidate, expectedCandidate);
    await writeFile(join(evidence, 'source-engine-hashes.json'), JSON.stringify(sourceInventories, null, 2));
    console.log('STAGE copy read-only engines into owned long userData');
    await cp(join(sourceData, 'camoufox'), inside(join(userData, 'camoufox')), { recursive: true, force: false, errorOnExist: true });
    await cp(join(sourceData, 'chromium/cloakbrowser'), inside(join(userData, 'chromium/cloakbrowser')), { recursive: true, force: false, errorOnExist: true });
    await mkdir(candidates, { recursive: true });
    await cp(sourceCandidate, inside(legacyCandidate), { recursive: true, force: false, errorOnExist: true });
    legacyInventory = await inventory(legacyCandidate); assert.deepEqual(legacyInventory, sourceInventories.candidate);
  }
  await stat(compactCandidate).then(() => { throw Error('Compact candidate must not exist before package launch'); }, error => { if (error.code !== 'ENOENT') throw error; });
  await writeFile(join(userData, 'settings.json'), JSON.stringify({ uiLanguage: 'zh-CN', autoUpdate: false, engineAutoUpdate: false, mcpHttpEnabled: false, closeToTray: false, startupInitialized: true, appProxyMode: 'direct', browserEngine: 'camoufox', defaultSearchProvider: 'google' }));
  await writeFile(join(run, 'fixture.json'), JSON.stringify({ userData, evidence, manifestPath, oldPathBytes, compactPathBytes, markerSource, sourceData }, null, 2));
  await check('fixture reproduces an over-limit full-ID loader path with a valid compact destination', report.fixture);
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: userData, MULTIZEN_NO_TELEMETRY: '1', MULTIZEN_SEARCH_DIAGNOSTICS: '1', DEBUG: 'pw:api,pw:browser' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL; delete env.MULTIZEN_SKIP_ENGINE_BOOTSTRAP; delete env.CAMOUFOX_INSTALL_DIR;
  app = await _electron.launch({ executablePath: manifest.executable, cwd: dirname(manifest.executable), args: [], env, timeout: 60000 });
  assert.notEqual(app.process().pid, protectedUserPid);
  for (const stream of [app.process().stdout, app.process().stderr]) stream?.on('data', chunk => {
    const text = chunk.toString(); applicationLogs.push(text);
    if (text.includes('[multizen-search]') || text.includes('<launching>')) process.stdout.write(portable(text));
  });
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), true);
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), userData);
  page = await app.firstWindow(); page.setDefaultTimeout(30000); page.on('pageerror', error => pageErrors.push(error.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 1000));
  await page.waitForFunction(() => !!window.multizen?.profiles?.searchState && !!window.multizen?.settings?.testProxy);
  if (resumeRun) assert.equal((await page.evaluate(() => window.multizen.profiles.list())).length, 0, 'Resume is only valid before any test profile was created');
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await page.getByRole('textbox', { name: '配置名称', exact: true }).fill('Owned onboarding fixture');
  await page.getByRole('button', { name: '创建配置', exact: true }).click();
  await page.getByRole('button', { name: /代理管理/ }).waitFor();
  await page.waitForFunction(async () => (await window.multizen.chromium.status()).kind === 'ready', null, { timeout: 120000 });
  const bootstrap = await page.evaluate(() => window.multizen.chromium.status());
  assert.ok(bootstrap.binaryPath.startsWith(userData + sep));
  await check('actual repaired package uses independent userData and real cached-engine bootstrap', { appVersion: manifest.version, bootstrap });

  await group('program-network', async () => {
    const proxy = await page.evaluate(() => window.multizen.network.create({ name: 'localSOCKS5 acceptance', type: 'socks5', host: '127.0.0.1', port: 10808 }));
    assert.equal(proxy.hasAuth, false); assert.equal(proxy.type, 'socks5');
    await page.evaluate(id => window.multizen.settings.update({ appProxyMode: 'catalog', appProxyId: id }), proxy.id);
    const settings = await page.evaluate(() => window.multizen.settings.get()); assert.equal(settings.appProxyMode, 'catalog'); assert.equal(settings.appProxyId, proxy.id);
    const catalogProbe = await page.evaluate(id => window.multizen.network.testCatalog(id), proxy.id);
    assert.equal(catalogProbe.stale, false); assert.ok(catalogProbe.geo.ip);
    // No public IP is retained in artifacts or screenshots.
    await check('actual IPC catalog and saved application route use the local SOCKS5 endpoint', { proxy: { type: proxy.type, host: proxy.host, port: proxy.port, hasAuth: proxy.hasAuth }, geoReachable: true });
    const diagnosis = await page.evaluate(() => window.multizen.settings.testProxy());
    report.observations.appProxyTest = diagnosis; await save();
    assert.equal(diagnosis.httpStatus, 404); assert.equal(diagnosis.outcome, 'release-unavailable'); assert.ok(diagnosis.latencyMs >= 0);
    await check('real GitHub latest-release HTTP 404 is returned as release-unavailable', diagnosis);
    await page.getByRole('button', { name: /代理管理/ }).click();
    await page.getByRole('tab', { name: '程序网络', exact: true }).click();
    await page.getByLabel('联网方式', { exact: true }).waitFor();
    assert.equal(await controlValue(page.getByLabel('联网方式', { exact: true })), 'catalog');
    assert.equal(await controlValue(page.getByLabel('请选择代理', { exact: true })), proxy.id);
    await page.getByRole('button', { name: '测试更新连接', exact: true }).click();
    const status = page.getByRole('status').filter({ hasText: 'GitHub 连接正常，但未找到可访问的更新版本' });
    await status.waitFor({ timeout: 30000 }); const text = await status.innerText();
    assert.match(text, /HTTP 404/); assert.ok((await status.getAttribute('class')).includes('text-amber-300'));
    assert.equal(await page.getByRole('alert').count(), 0);
    await screenshot('program-network-404');
    await check('packaged program-network UI shows the amber release-unavailable message instead of proxy failure', { text });
  });

  await group('camoufox-long-path', async () => {
    // Explicit direct profile routes isolate native configuration from the
    // external update probe while keeping application route behavior real.
    for (const provider of ['google', 'bing', 'duckduckgo']) {
      const profile = await page.evaluate(provider => window.multizen.profiles.create({ name: `Long path ${provider}`, engine: 'camoufox', searchProvider: provider,
        startUrl: 'about:blank', network: { version: 1, mode: 'direct' } }), provider);
      profiles.push(profile); inside(profile.dataDir);
      const browserDir = inside(join(profile.dataDir, 'engines/camoufox')); await mkdir(browserDir, { recursive: true });
      const adoptionPath = join(browserDir, 'multizen-search-adoption.json');
      await writeFile(adoptionPath, markerBytes, { flag: 'wx' });
      const hashBefore = await hash(adoptionPath);
      await stat(join(browserDir, 'multizen-search-status.json')).then(() => { throw Error('No fabricated native status is allowed'); }, error => { if (error.code !== 'ENOENT') throw error; });
      console.log(`STAGE actual IPC Camoufox launch ${provider}`);
      const launchAt = Date.now();
      await page.evaluate(id => window.multizen.profiles.launch(id), profile.id);
      const state = await page.evaluate(id => window.multizen.profiles.searchState(id), profile.id);
      assert.equal(state.isRunning, true); assert.equal(state.managed, true); assert.equal(state.savedProvider, provider);
      assert.equal(state.application.state, 'applied', JSON.stringify(state)); assert.equal(state.application.actualProvider, provider);
      const native = JSON.parse(await readFile(join(browserDir, 'multizen-search-status.json'), 'utf8'));
      assert.equal(native.initialized, true);
      assert.equal(native.actualProvider, provider); assert.equal(native.state, 'applied');
      assert.equal(state.application.actualSearchUrl, native.actualUrl);
      assert.equal(await hash(adoptionPath), hashBefore, 'Canonical copied adoption marker must retain its bytes');
      assert.deepEqual(JSON.parse(await readFile(adoptionPath, 'utf8')), marker);
      const after = await page.evaluate(id => window.multizen.profiles.get(id), profile.id);
      assert.equal(after.id, profile.id); assert.equal(after.dataDir, profile.dataDir); assert.deepEqual(after.fingerprint, profile.fingerprint);
      assert.ok(applicationLogs.join('').includes(join(compactCandidate, 'camoufox.exe')), 'Real engine launch must use the compact directory');
      await closed(profile.id);
      await check(`Camoufox ${provider} launches from compact copy and reads back applied without changing identity or marker`, { elapsedMs: Date.now() - launchAt, search: state, nativeInitialized: native.initialized, markerUnchanged: true });
    }
    const profile = profiles[0]; console.log('STAGE restart adopted Google profile');
    await page.evaluate(id => window.multizen.profiles.launch(id), profile.id);
    const again = await page.evaluate(id => window.multizen.profiles.searchState(id), profile.id);
    assert.equal(again.application.state, 'applied'); assert.equal(again.application.actualProvider, 'google');
    await closed(profile.id);
    assert.deepEqual(await inventory(legacyCandidate), legacyInventory);
    assert.deepEqual(await inventory(compactCandidate), legacyInventory);
    for (const item of profiles) assert.deepEqual(JSON.parse(await readFile(join(item.dataDir, 'engines/camoufox/multizen-search-adoption.json'), 'utf8')), marker);
    await check('restarting adopted Google retains its selection; full legacy tree and compact copy match the authenticated manifest', { legacyRetained: true, compactFiles: Object.keys(legacyInventory).length, candidateIdentityUnchanged: true });
  });
  assert.deepEqual(pageErrors, []); await check('repaired packaged renderer has no uncaught page errors');
  assert.equal(await hash(manifest.executable), manifest.executableSha256); assert.equal(await hash(asar), report.artifact.asarSha256);
  assert.equal(await hash(fileURLToPath(import.meta.url)), report.artifact.harnessSha256);
  await check('frozen executable, ASAR and acceptance script remain unchanged');
} catch (error) { report.failures.push({ group: 'fixture-or-app', error: portable(error?.stack ?? error) }); await save(); }
finally {
  if (app) {
    for (const profile of profiles) await page?.evaluate(id => window.multizen.profiles.close(id), profile.id).catch(error => report.failures.push({ group: 'cleanup', error: portable(error?.message ?? error) }));
    await app.close().catch(error => report.failures.push({ group: 'app-cleanup', error: portable(error?.message ?? error) }));
  }
  if (sourceInventories) {
    try {
      console.log('STAGE verify read-only source engines and adoption marker');
      const after = { original: await inventory(join(sourceData, 'camoufox')), candidate: await inventory(sourceCandidate), chromium: await inventory(join(sourceData, 'chromium/cloakbrowser')) };
      assert.deepEqual(after, sourceInventories); assert.deepEqual(await readFile(markerSource), markerBytes);
      report.observations.sourceEnginesAndMarkerUnchanged = true;
    } catch (error) { report.failures.push({ group: 'source-integrity', error: portable(error?.message ?? error) }); }
  } else if (resumeRun) {
    try {
      assert.deepEqual(await readFile(markerSource), markerBytes); assert.equal(await hash(candidateManifestPath), marker.manifestHash);
      report.observations.sourceManifestAndMarkerUnchanged = true;
    } catch (error) { report.failures.push({ group: 'source-identity', error: portable(error?.message ?? error) }); }
  }
  report.protectedUserPresentAfter = processPresent(protectedUserPid);
  report.result = report.failures.length ? 'FAIL' : 'PASS'; report.finishedAt = new Date().toISOString();
  await save(); await writeFile(join(run, 'app.log'), portable(applicationLogs.join(''))); await writeFile(join(evidence, 'app.log'), portable(applicationLogs.join('')));
  await cp(fileURLToPath(import.meta.url), join(evidence, 'packaged-user-fixes.mjs'));
  console.log(JSON.stringify({ result: report.result, checks: report.checks.length, failures: report.failures, evidence, run }));
  if (report.failures.length) process.exitCode = 1;
}
