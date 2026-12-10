/** Prepare a real packaged app's isolated, user-reviewable extension examples.
 * Refuses an existing profiles.db. Never launches a browser profile. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, readdir, lstat, open, rm } from 'node:fs/promises';
import { dirname, join, resolve, isAbsolute, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { _electron } from 'playwright-core';
import { prepareAcceptanceFixtures } from '../../../scripts/extension-library/acceptance-fixtures.mjs';

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argument = name => { const position = process.argv.indexOf(name); const value = position >= 0 ? process.argv[position + 1] : undefined; if (!value || value.startsWith('--')) throw new Error(`Missing ${name}`); return value; };
const executableArg = argument('--executable'), dataArg = argument('--data');
if (!isAbsolute(executableArg) || !isAbsolute(dataArg)) throw new Error('--executable and --data must be absolute paths');
const executablePath = resolve(executableArg), data = resolve(dataArg);
if (data === parse(data).root) throw new Error('A filesystem root cannot be used as acceptance data');
if (!(await lstat(executablePath)).isFile()) throw new Error('The packaged executable is not a regular file');
await mkdir(data, { recursive: true });
if ((await lstat(data)).isSymbolicLink()) throw new Error('Acceptance data must not be a symlink or junction');
async function assertNoProfilesDatabase() {
  const directories = [data];
  while (directories.length) {
    const directory = directories.pop();
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.name.toLowerCase() === 'profiles.db') throw new Error(`Refusing to modify existing profile data: ${path}`);
      if (entry.isSymbolicLink()) throw new Error(`Acceptance preparation does not follow linked paths: ${path}`);
      if (entry.isDirectory()) directories.push(path);
    }
  }
}
await assertNoProfilesDatabase();
const lockPath = join(data, '.extension-acceptance-prepare.lock');
const lock = await open(lockPath, 'wx');
const output = join(data, 'extension-acceptance');
await mkdir(output, { recursive: true });
const report = { startedAt: new Date().toISOString(), executablePath, data, output, checks: [], pageErrors: [], consoleErrors: [], failedRequests: [], screenshots: [],
  boundary: 'Real packaged Electron, preload, production IPC and SQLite. Native file selection is limited to generated/pinned fixtures. No business API stub. No browser profile launch. The prepared data is retained for user acceptance.' };
const save = () => writeFile(join(output, 'preparation-report.json'), JSON.stringify(report, null, 2));
const check = async (name, evidence) => { report.checks.push({ name, evidence }); console.log('PASS ' + name); await save(); };
let app, page;
async function capture(name) {
  const png = await app.evaluate(async ({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]; window.hide();
    const image = await Promise.race([window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true }), new Promise((_, reject) => setTimeout(() => reject(Error('Hidden acceptance capture timed out')), 5000))]);
    return image.toPNG().toString('base64');
  });
  const path = join(output, name + '.png'); await writeFile(path, Buffer.from(png, 'base64')); report.screenshots.push(path); await save();
}
async function chooseFile(path, method, options) {
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, path);
  return page.evaluate(({ method, options }) => window.multizen.extensions[method](options), { method, options });
}
async function currentEngine(engine) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const status = await page.evaluate(engine => window.multizen.engine.status(engine), engine);
    if (status.kind === 'ready') return status;
    if (status.kind === 'error') throw new Error(`${engine} probe failed: ${JSON.stringify(status)}`);
    await page.waitForTimeout(500);
  }
  throw new Error(`${engine} did not become ready; no browser download was requested`);
}
try {
  const fixtures = await prepareAcceptanceFixtures(join(output, 'fixtures'));
  report.fixtures = fixtures;
  report.signedXpiSha256 = createHash('sha256').update(await readFile(fixtures.xpiPath)).digest('hex');
  const chromeManifestPath = join(fixtures.chromiumDirectory, 'manifest.json');
  const manifest = JSON.parse(await readFile(chromeManifestPath, 'utf8')); manifest.name = '插件验收 · Chromium 探针'; await writeFile(chromeManifestPath, JSON.stringify(manifest, null, 2) + '\n');
  const settingsPath = join(data, 'settings.json'); let settings = {};
  try { settings = JSON.parse(await readFile(settingsPath, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await writeFile(settingsPath, JSON.stringify({ ...settings, uiLanguage: 'zh-CN', autoUpdate: false, engineAutoUpdate: false, mcpHttpEnabled: false, closeToTray: false, startupInitialized: true, appProxyMode: 'direct' }, null, 2) + '\n');
  await assertNoProfilesDatabase();
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_ACCEPTANCE_HIDDEN: '1', MULTIZEN_NO_TELEMETRY: '1' };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'MULTIZEN_XRAY_PREPARED_DIRECTORY', 'MULTIZEN_SKIP_ENGINE_BOOTSTRAP']) delete env[key];
  app = await _electron.launch({ executablePath, args: ['--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling'], cwd: dirname(executablePath), env, timeout: 90000 });
  report.runtime = await app.evaluate(({ app, BrowserWindow }) => {
    const hide = window => { window.hide(); window.webContents.setBackgroundThrottling(false); window.on('show', () => window.hide()); };
    BrowserWindow.getAllWindows().forEach(hide); app.on('browser-window-created', (_, window) => hide(window));
    return { packaged: app.isPackaged, version: app.getVersion(), electron: process.versions.electron };
  });
  assert.equal(report.runtime.packaged, true);
  page = await app.firstWindow({ timeout: 60000 }); page.setDefaultTimeout(20000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') report.consoleErrors.push(message.text()); });
  page.on('requestfailed', request => report.failedRequests.push({ url: request.url(), error: request.failure()?.errorText }));
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.hide(); window.setSize(1180, 850); });
  await page.getByRole('button', { name: '跳过教学，进入主界面', exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.multizen.profiles.list()), []);
  report.engines = { chromium: await currentEngine('cloakbrowser'), firefox: await currentEngine('camoufox') };
  await check('Both copied engines probe ready without launching profiles', report.engines);
  const chromium = await chooseFile(fixtures.chromiumDirectory, 'importFolder', { family: 'chromium' });
  const firefox = await chooseFile(fixtures.xpiPath, 'importFile', { family: 'firefox' });
  assert.equal(chromium.length, 1); assert.equal(firefox.length, 1);
  const artifactIds = { chromium: chromium[0].artifactId, firefox: firefox[0].artifactId };
  report.artifactIds = artifactIds;
  const definitions = [
    { name: '插件验收 · Chrome 来源', engine: 'cloakbrowser', family: 'chromium', source: true },
    { name: '插件验收 · Chrome 目标', engine: 'cloakbrowser', family: 'chromium', source: false },
    { name: '插件验收 · Firefox 来源', engine: 'camoufox', family: 'firefox', source: true },
    { name: '插件验收 · Firefox 目标', engine: 'camoufox', family: 'firefox', source: false },
  ];
  report.profiles = await page.evaluate(async ({ definitions, artifactIds }) => {
    const created = [];
    for (const definition of definitions) {
      let draft;
      try {
        if (definition.source) draft = await window.multizen.extensions.prepareBindings([artifactIds[definition.family]]);
        const generated = await window.multizen.fingerprint.generate();
        const fingerprint = await window.multizen.fingerprint.reconcile(generated, {
          device: 'windows-laptop-intel', localeId: 'en-US', timezone: 'America/New_York',
        });
        const profile = await window.multizen.profiles.create({ name: definition.name, engine: definition.engine, tags: ['插件验收'], startUrl: 'about:blank',
          notes: definition.source ? '用于验收提取、导出与插件库复用。插件程序已绑定，首次启动后核验实际加载；未复制账号、设置或登录状态。' : '用于验收从插件库添加或导入插件包。初始没有插件绑定，可与来源环境对照。',
          fingerprint,
          extensions: draft?.extensions ?? [] });
        created.push({ id: profile.id, profileNumber: profile.profileNumber, name: profile.name, engine: profile.engine, source: definition.source,
          persona: { device: profile.fingerprint.device, locale: profile.fingerprint.locale, timezone: profile.fingerprint.timezone } });
      } finally { if (draft) await window.multizen.extensions.releaseDraft(draft.leaseId); }
    }
    return created;
  }, { definitions, artifactIds });
  const verified = await page.evaluate(async ids => {
    const profiles = await Promise.all(ids.map(id => window.multizen.profiles.get(id)));
    return { profiles: profiles.map(profile => ({ id: profile.id, name: profile.name, extensions: profile.extensions })), library: await window.multizen.extensions.libraryList(), summaries: await window.multizen.profiles.list() };
  }, report.profiles.map(profile => profile.id));
  assert.deepEqual(verified.profiles.map(profile => profile.extensions.length), [1, 0, 1, 0]);
  assert.ok(report.profiles.every(profile => profile.persona.device === 'windows-laptop-intel' && profile.persona.locale === 'en-US' && profile.persona.timezone === 'America/New_York'));
  assert.equal(verified.profiles[0].extensions[0].artifactId, artifactIds.chromium); assert.equal(verified.profiles[2].extensions[0].artifactId, artifactIds.firefox);
  assert.ok(verified.library.every(entry => entry.pinnedInLibrary && entry.referenceCount === 1));
  assert.ok(verified.summaries.every(profile => !profile.isRunning));
  await check('Four real acceptance profiles persisted; only source profiles bind their matching extension', { profiles: report.profiles, artifacts: verified.library.map(entry => ({ artifactId: entry.artifactId, family: entry.family, name: entry.name, version: entry.version, referenceCount: entry.referenceCount })) });
  await page.reload();
  for (const definition of definitions) await page.getByText(definition.name, { exact: true }).first().waitFor();
  await page.getByRole('button', { name: '设置', exact: true }).waitFor();
  await capture('acceptance-profiles-zh-CN');
  await page.getByText(definitions[0].name, { exact: true }).first().click();
  await page.getByRole('button', { name: '扩展', exact: true }).click();
  await page.getByRole('button', { name: '插件库', exact: true }).click();
  const libraryDialog = page.getByRole('dialog', { name: '插件库', exact: true });
  await libraryDialog.getByText('插件验收 · Chromium 探针', { exact: true }).waitFor();
  await capture('acceptance-library-zh-CN');
  await check('Chinese profiles and extension library render with real persisted data');
  assert.deepEqual(report.pageErrors, []); assert.deepEqual(report.consoleErrors, []);
  report.result = 'PASS';
} catch (error) {
  report.result = 'FAIL'; report.error = String(error.stack ?? error); console.error(error);
  if (page) { report.failureText = await page.locator('body').innerText().catch(() => null); await capture('preparation-failure').catch(() => {}); }
  process.exitCode = 1;
} finally {
  if (app) await app.close().catch(error => { report.result = 'FAIL'; report.closeError = String(error); process.exitCode = 1; });
  report.finishedAt = new Date().toISOString(); await save(); await lock.close(); await rm(lockPath, { force: true });
  console.log(JSON.stringify({ result: report.result, report: join(output, 'preparation-report.json'), data, profiles: report.profiles }));
}
