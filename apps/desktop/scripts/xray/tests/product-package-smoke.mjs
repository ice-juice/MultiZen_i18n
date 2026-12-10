/** Launch an actual built MultiZen with wholly isolated user data and local preflight only. */
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { _electron } from 'playwright-core';
import { DESKTOP_ROOT, PROJECT_ROOT, safePath, sha256, verifyDirectory } from '../assets.mjs';
import { nativeTarget } from '../runtime-preparation.mjs';
import { inspectProduct, captureApplicationProcesses, captureLinuxElectronLaunch, assertLinuxElectronLaunch,
  waitApplicationProcessesStopped, terminateApplicationProcesses, hashFile } from '../../../../../scripts/xray-cross-platform/m4/product/support.mjs';
import { within } from '../../fixtures/xray-app-peers.mjs';

const { values } = parseArgs({ strict: true, options: { target: { type: 'string' }, executable: { type: 'string' }, output: { type: 'string' } } });
if (!values.target || !values.executable || !values.output) throw Error('--target --executable --output required');
const target = nativeTarget(values.target), executable = resolve(values.executable), output = resolve(values.output);
await safePath(PROJECT_ROOT, executable); await safePath(PROJECT_ROOT, output, { allowMissing: true });
const directory = join(DESKTOP_ROOT, 'release/xray-product-smoke', randomUUID()), userData = join(directory, 'user-data');
await mkdir(userData, { recursive: true });
await writeFile(join(userData, 'settings.json'), JSON.stringify({ uiLanguage: 'zh-CN', closeToTray: false, startupInitialized: true,
  autoUpdate: false, engineAutoUpdate: false, usageReporting: false, mcpHttpEnabled: false }));
const resources = process.platform === 'darwin' ? resolve(executable, '../../Resources/xray') : join(dirname(executable), 'resources/xray');
const report = { schemaVersion: 1, status: 'FAIL', platformKey: target, startedAtUtc: new Date().toISOString(), checks: [],
  executableSha256: sha256(await readFile(executable)), executable: relative(PROJECT_ROOT, executable).split(sep).join('/'),
  scope: 'Actual packaged MultiZen startup, asset verification, system encryption/local-loopback preflight and normal exit; no installation or browser/VLESS transport acceptance' };
const env = { ...process.env, MULTIZEN_USER_DATA_DIR: userData, MULTIZEN_SKIP_ENGINE_BOOTSTRAP: '1', MULTIZEN_NO_TELEMETRY: '1' };
for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'MULTIZEN_STARTUP_TEST_NAME', 'MULTIZEN_XRAY_PREPARED_DIRECTORY']) delete env[name];
let application, candidate, actors = [];
try {
  const verified = await verifyDirectory(resources, target); assert.equal(verified.manifestVersion, 2);
  assert.equal((await readdir(resources)).length, 5);
  report.runtimeManifest = JSON.parse(await readFile(join(resources, 'manifest.runtime.json'), 'utf8'));
  report.checks.push({ name: 'exact packaged schema2 resources verified', passed: true });
  if (process.platform === 'linux') {
    candidate = await inspectProduct(executable, directory);
    report.sourceSha256 = { packageSmoke: await hashFile(new URL(import.meta.url)),
      productHarnessSupport: await hashFile(join(PROJECT_ROOT, 'scripts/xray-cross-platform/m4/product/support.mjs')) };
    report.cleanupErrors = [];
  }
  application = await _electron.launch({ executablePath: executable, args: [], env, timeout: 60000,
    ...(process.platform === 'linux' ? { chromiumSandbox: true } : {}) });
  if (process.platform === 'linux') {
    actors = await captureApplicationProcesses(application, candidate); report.applicationActors = actors;
    report.linuxLaunch = await captureLinuxElectronLaunch(application, actors);
    assertLinuxElectronLaunch(report.linuxLaunch);
  }
  await application.context().route(/^https?:/, route => route.abort());
  const page = await application.firstWindow({ timeout: 30000 });
  await page.waitForFunction(() => !!window.multizen?.xray?.preflight, { timeout: 30000 });
  assert.match(page.url(), /^file:/);
  const native = await application.evaluate(({ app }) => ({ packaged: app.isPackaged, electron: process.versions.electron,
    abi: process.versions.modules, node: process.versions.node, platformKey: process.platform + '-' + process.arch, userData: app.getPath('userData') }));
  assert.equal(native.packaged, true); assert.equal(native.electron, '33.4.11'); assert.equal(native.abi, '130'); assert.equal(native.platformKey, target); assert.equal(resolve(native.userData), resolve(userData));
  if (process.platform === 'darwin') {
    report.storageLaunch = await application.evaluate(({ app }) => ({ mockKeychain: app.commandLine.hasSwitch('use-mock-keychain'),
      passwordStorePresent: app.commandLine.hasSwitch('password-store') }));
    assert.equal(report.storageLaunch.mockKeychain, false); assert.equal(report.storageLaunch.passwordStorePresent, false);
  }
  const preflightStarted = Date.now();
  let preflight;
  try { preflight = await page.evaluate(() => window.multizen.xray.preflight()); }
  finally { report.preflightElapsedMs = Date.now() - preflightStarted; }
  assert.equal(preflight.platform, target); assert.equal(preflight.integrity, true); assert.equal(preflight.loopback, true); assert.equal(preflight.storage, true);
  report.checks.push({ name: 'actual application encrypted storage and local preflight pass', passed: true, preflight,
    runtime: { ...native, userData: '<isolated task userData>' } });
  const processHandle = application.process();
  if (process.platform === 'linux') await within(application.close(), 15000, 'PRODUCT_SMOKE_CLOSE_TIMEOUT');
  else await application.close();
  application = null;
  assert.equal(processHandle.exitCode, 0);
  if (process.platform === 'linux') report.applicationCleanup = await waitApplicationProcessesStopped(candidate.runtime.assets, actors);
  report.checks.push({ name: 'normal application close exits successfully', passed: true });
  report.status = 'PASS_PACKAGED_MULTIZEN_SMOKE';
} catch (error) { report.error = { name: error.name, message: error.message }; process.exitCode = 1; }
finally {
  if (application && candidate) {
    try {
      await within(application.close(), 10000, 'PRODUCT_SMOKE_CLOSE_TIMEOUT');
      report.applicationCleanup = await waitApplicationProcessesStopped(candidate.runtime.assets, actors);
    } catch (error) {
      report.cleanupErrors.push(error.errorCode ?? error.name);
      try { report.forcedApplicationCleanup = await terminateApplicationProcesses(candidate.runtime.assets, actors); }
      catch (failure) { report.cleanupErrors.push(failure.errorCode ?? failure.name); }
      report.status = 'FAIL'; process.exitCode = 1;
    }
  } else if (application) await application.close().catch(() => {});
  report.finishedAtUtc = new Date().toISOString(); report.isolatedDataDirectory = relative(PROJECT_ROOT, userData).split(sep).join('/');
  await mkdir(dirname(output), { recursive: true }); await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
}
