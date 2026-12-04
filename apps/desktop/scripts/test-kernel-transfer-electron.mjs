/** Uses real installed engine files read-only, and an isolated receiving app.
 * Native file/confirmation dialog responses are fixtures; UI, IPC, archive
 * processing, installation and restart discovery use production code.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve, dirname, relative, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const sourceIndex = process.argv.indexOf('--source-user-data');
if (sourceIndex < 0 || !process.argv[sourceIndex + 1]) throw new Error('Provide --source-user-data pointing to an existing installation; only its two engine caches are read.');
const sourceData = resolve(process.argv[sourceIndex + 1]);
const preparedIndex = process.argv.indexOf('--packages-dir');
const preparedPackages = preparedIndex < 0 ? null : resolve(process.argv[preparedIndex + 1]);
const work = await mkdtemp(join(tmpdir(), 'mz-kernel-'));
const owned = relative(tmpdir(), work);
assert.ok(!isAbsolute(owned) && owned.startsWith('mz-kernel-') && !owned.includes('..'));
const data = join(work, 'receiver'); await mkdir(data);
const evidence = resolve(root, '../../docs/audit/evidence/kernel-transfer'); await mkdir(evidence, { recursive: true });
const checks = [], pageErrors = [], packages = {};
const check = message => { checks.push(message); console.log(`PASS ${message}`); };
let app, page;
async function launch() {
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_NO_TELEMETRY: '1' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL;
  app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env, timeout: 120000 });
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), data);
  page = await app.firstWindow({ timeout: 90000 }); page.setDefaultTimeout(120000);
  page.on('pageerror', error => pageErrors.push(error.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1200, 1000));
  await page.getByRole('button', { name: '设置', exact: true }).or(page.getByRole('button', { name: '跳过教学，进入主界面', exact: true })).waitFor();
  if (await page.getByRole('button', { name: '跳过教学，进入主界面', exact: true }).isVisible()) await page.getByRole('button', { name: '跳过教学，进入主界面', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
}
async function dialogs(path, confirmation = 1) {
  await app.evaluate(({ dialog }, { path, confirmation }) => {
    globalThis.__kernelConfirmation = null;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
    dialog.showMessageBox = async (...args) => {
      const options = args[args.length - 1]; globalThis.__kernelConfirmation = { title: options.title, message: options.message, detail: options.detail };
      return { response: confirmation, checkboxChecked: false };
    };
  }, { path, confirmation });
}
const card = engine => page.getByRole('region', { name: engine === 'cloakbrowser' ? 'CloakBrowser' : 'Camoufox', exact: true });
try {
  const bundle = join(work, 'kernel-package.cjs');
  await require('esbuild').build({ entryPoints: [join(root, 'src/main/kernel/KernelPackage.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  const { createKernelPackage, readKernelPackage, validKernelPath } = require(bundle);
  const cloakMarkerPath = join(sourceData, 'chromium/cloakbrowser/current.json');
  const camoufoxMarkerPath = join(sourceData, 'camoufox/version.json');
  const cloakMarker = await readFile(cloakMarkerPath, 'utf8'), camoufoxMarker = await readFile(camoufoxMarkerPath, 'utf8');
  const cloak = JSON.parse(cloakMarker), camoufox = JSON.parse(camoufoxMarker);
  assert.match(cloak.version, /^\d+(?:\.\d+){3,4}$/); assert.ok(validKernelPath(cloak.binaryRelative.replace(/\\/g, '/')));
  const sources = {
    cloakbrowser: { engine: 'cloakbrowser', version: cloak.version, directory: join(sourceData, 'chromium/cloakbrowser', cloak.version), executable: cloak.binaryRelative.replace(/\\/g, '/') },
    camoufox: { engine: 'camoufox', version: `${camoufox.version}-${camoufox.release}`, directory: join(sourceData, 'camoufox'), executable: process.platform === 'win32' ? 'camoufox.exe' : process.platform === 'darwin' ? 'Camoufox.app/Contents/MacOS/camoufox' : 'camoufox-bin' },
  };
  for (const engine of ['cloakbrowser', 'camoufox']) {
    if (preparedPackages) {
      const path = join(preparedPackages, `${engine}.mzkernel`); const manifest = await readKernelPackage(path);
      assert.equal(manifest.engine, engine); assert.equal(manifest.version, sources[engine].version);
      packages[engine] = { path, manifest };
      check(`Reused the exact previously exported real ${engine} package (${manifest.files.length} entries)`);
      continue;
    }
    console.log(`STAGE export real ${engine} files`);
    let last = 0; const path = join(work, `${engine}.mzkernel`);
    const manifest = await createKernelPackage(sources[engine], path, (completed, total) => {
      const now = Date.now(); if (now - last < 20000) return; last = now;
      console.log(`${engine}: ${total ? 'packing' : 'reading'} ${Math.round(completed / 1024 ** 2)} MB`);
    });
    packages[engine] = { path, manifest };
    check(`Exported real ${engine} ${manifest.version} (${manifest.files.length} entries) with no profile data`);
  }
  await writeFile(join(data, 'settings.json'), JSON.stringify({ uiLanguage: 'zh-CN', autoUpdate: false, engineAutoUpdate: false, usageReporting: false, mcpHttpEnabled: false, closeToTray: false, startupInitialized: true, appProxyMode: 'manual', appProxyUrl: 'http://127.0.0.1:1' }));
  await launch();
  assert.equal(await page.getByText('尚未下载内核', { exact: true }).count(), 2);
  for (const engine of ['cloakbrowser', 'camoufox']) {
    console.log(`STAGE UI import ${engine}`);
    await dialogs(packages[engine].path);
    await card(engine).getByRole('button', { name: '导入离线包', exact: true }).click();
    await card(engine).getByText(`已导入 v${packages[engine].manifest.version}`, { exact: true }).waitFor({ timeout: 300000 });
    const confirmation = await app.evaluate(() => globalThis.__kernelConfirmation);
    assert.match(confirmation.detail, /可信来源/); assert.ok(confirmation.message.includes(packages[engine].manifest.version));
    const status = await page.evaluate(engine => window.multizen.engine.status(engine), engine);
    assert.equal(status.kind, 'ready'); assert.equal(status.version, packages[engine].manifest.version);
    assert.ok(status.binaryPath.startsWith(data));
    check(`Real ${engine} package imported through Settings and IPC with an unavailable application proxy`);
  }
  await card('camoufox').scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(evidence, 'installed-offline-engines.png') });
  for (const engine of ['cloakbrowser', 'camoufox']) {
    console.log(`STAGE UI re-export ${engine}`);
    const path = join(work, `exported-${engine}.mzkernel`); await dialogs(path);
    await card(engine).getByRole('button', { name: '导出离线包', exact: true }).click();
    await card(engine).getByText(`已导出：exported-${engine}.mzkernel`, { exact: true }).waitFor({ timeout: 300000 });
    const manifest = await readKernelPackage(path);
    const payload = entries => entries.filter(entry => !(engine === 'camoufox' && entry.path === 'version.json'));
    assert.deepEqual(payload(manifest.files), payload(packages[engine].manifest.files));
    check(`Settings re-export preserves every ${engine} program-file digest (Camoufox provenance marker excluded)`);
  }
  assert.deepEqual(await page.evaluate(() => window.multizen.profiles.list()), []);
  await app.close(); app = null; await launch();
  for (const engine of ['cloakbrowser', 'camoufox']) {
    await card(engine).getByText(`已安装：v${packages[engine].manifest.version}`, { exact: true }).waitFor();
  }
  check('Both imported engines are discovered with green installed indicators and correct versions after restart');
  const corrupt = join(work, 'corrupt.mzkernel'); await writeFile(corrupt, 'not a gzip engine package');
  await dialogs(corrupt); await card('cloakbrowser').getByRole('button', { name: '导入离线包', exact: true }).click();
  await card('cloakbrowser').getByRole('alert').waitFor();
  assert.equal((await page.evaluate(() => window.multizen.engine.status('cloakbrowser'))).kind, 'ready');
  check('A corrupt package reports an error while preserving the installed core');
  await dialogs(packages.camoufox.path, 0); await card('camoufox').getByRole('button', { name: '导入离线包', exact: true }).click();
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await app.evaluate(() => globalThis.__kernelConfirmation !== null)) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(await app.evaluate(() => globalThis.__kernelConfirmation !== null));
  await page.waitForFunction(() => globalThis.window.multizen.engine.transferStatus('camoufox').then(status => status.kind === 'idle'));
  assert.equal((await page.evaluate(() => window.multizen.engine.status('camoufox'))).kind, 'ready');
  check('Cancelling trust confirmation preserves the existing Camoufox installation');
  assert.equal(await readFile(cloakMarkerPath, 'utf8'), cloakMarker); assert.equal(await readFile(camoufoxMarkerPath, 'utf8'), camoufoxMarker);
  assert.deepEqual(await page.evaluate(() => window.multizen.profiles.list()), []); assert.deepEqual(pageErrors, []);
  const report = { result: 'PASS', checks, pageErrors, mainBundleSha256: (await import('node:crypto')).createHash('sha256').update(await readFile(join(root, 'out/main/index.js'))).digest('hex'),
    engines: Object.fromEntries(Object.entries(packages).map(([engine, item]) => [engine, { version: item.manifest.version, entries: item.manifest.files.length, bytes: item.manifest.files.reduce((n, entry) => n + entry.size, 0) }])),
    boundaries: ['Windows development Electron with isolated receiving data', 'Real installed binaries transferred; no imported executable launched', 'Native file pickers and confirmation responses are harness fixtures; product UI, IPC and transfer code are real', 'No profile, cookie or proxy database exported; original engine installations read-only', 'No public release or application replacement'] };
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (page && !page.isClosed()) { await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {}); console.error((await page.locator('body').innerText()).slice(-5000)); }
  await writeFile(join(evidence, 'report.json'), JSON.stringify({ result: 'FAIL', checks, pageErrors, error: String(error) }, null, 2)); throw error;
} finally {
  if (app) await app.close();
  await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
