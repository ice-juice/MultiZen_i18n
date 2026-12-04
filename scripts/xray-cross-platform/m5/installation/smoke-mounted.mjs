/** Existing product smoke through audited mounted AppRun and desktop URL args. */
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { readFileSync, realpathSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { inspectProduct, captureApplicationProcesses, captureLinuxElectronLaunch, assertLinuxElectronLaunch,
  waitApplicationProcessesStopped } from '../../m4/product/support.mjs';

const { values } = parseArgs({ strict: true, options: Object.fromEntries([
  'target', 'executable', 'appimage', 'output', 'environment-output', 'process-output', 'token', 'policy-ack', 'profile',
].map(name => [name, { type: 'string' }])) });
assert.equal(process.platform, 'linux'); assert.ok(['linux-x64', 'linux-arm64'].includes(values.target));
assert.equal(values.target, process.platform + '-' + process.arch); assert.equal(process.getuid() > 0, true);
assert.equal(process.env.GITHUB_ACTIONS, 'true'); assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.env.PRODUCT_PHASE, 'm5'); assert.equal(process.env.PRODUCT_PLATFORM, values.target);
assert.match(values.token ?? '', /^[0-9a-f-]{36}$/);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const executable = await realpath(resolve(values.executable)), mounted = dirname(executable), task = resolve(mounted, '../..');
const scope = join(root, 'apps/desktop/release/xray-appimage-installation');
assert.match(relative(scope, task), /^[0-9a-f-]{36}$/); assert.equal(dirname(mounted), join(task, '挂载 路径'));
assert.match(mounted.slice(dirname(mounted).length + 1), /^\.mount_[A-Za-z0-9_.-]{6,80}$/);
const appImage = await realpath(resolve(values.appimage)); assert.equal(appImage, join(task, 'AppImage 安装/MultiZen.AppImage'));
const appRun = join(mounted, 'AppRun'), stage = join(task, 'smoke-inspector'); await mkdir(stage);
const candidate = await inspectProduct(executable, stage);
const require = createRequire(join(root, 'apps/desktop/package.json'));
const childProcess = require('node:child_process');
const originalSpawn = childProcess.spawn;
const processOutput = resolve(values['process-output']);
let product, spawnArgs, linuxLaunch;
function save(status, extra = {}) {
  const temp = processOutput + '.tmp';
  writeFileSync(temp, JSON.stringify({ status, token: values.token, harnessPid: process.pid, executable, product: product ?? null,
    spawnArgs: spawnArgs ?? null, linuxLaunch: linuxLaunch ?? null, ...extra }) + '\n');
  renameSync(temp, processOutput);
}
save('NOT_SPAWNED');
childProcess.spawn = function(command, args, options) {
  let exact = false; try { exact = realpathSync(command) === appRun; } catch {}
  if (!exact) return originalSpawn.call(this, command, args, options);
  assert.equal(options?.detached, true); assert.ok(!options?.shell); assert.equal(product, undefined);
  save('SPAWNING');
  const child = originalSpawn.call(this, command, args, options);
  spawnArgs = [...child.spawnargs];
  if (child.pid) {
    try {
      const raw = readFileSync('/proc/' + child.pid + '/stat', 'utf8');
      const fields = raw.slice(raw.lastIndexOf(')') + 2).split(/\s+/);
      assert.equal(Number(fields[2]), child.pid); assert.equal(Number(fields[3]), child.pid);
      product = { pid: child.pid, start: fields[19], pgid: child.pid };
      assert.match(product.start, /^[1-9][0-9]*$/); save('CAPTURED');
    } catch { save('SPAWN_IDENTITY_UNCONFIRMED'); }
  } else save('SPAWN_FAILED');
  return child;
};
syncBuiltinESMExports();
const { _electron } = require('playwright-core');
const launch = _electron.launch, originalArgv = process.argv;
const originalEnvironment = JSON.stringify(process.env);
const forbidden = new Set(['--no-sandbox', '--disable-setuid-sandbox', '--disable-seccomp-filter-sandbox', '--disable-namespace-sandbox', '--disable-gpu-sandbox', '--no-zygote-sandbox']);
const controlledUrl = 'https://appimage.invalid/desktop/' + values.token;
const systemPath = '/usr/bin:/bin:/usr/sbin:/sbin';
let observation, records = [], launches = 0;
_electron.launch = async function(options) {
  assert.equal(++launches, 1); assert.equal(await realpath(options.executablePath), executable);
  assert.deepEqual(options.args, []);
  const env = { ...options.env, APPDIR: mounted, APPIMAGE: appImage, ARGV0: appImage, PATH: systemPath,
    LD_LIBRARY_PATH: '/usr/lib:/lib', XDG_DATA_DIRS: '/usr/local/share:/usr/share', GSETTINGS_SCHEMA_DIR: '/usr/share/glib-2.0/schemas' };
  for (const name of ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE', 'CHROME_DEVEL_SANDBOX', 'DEBUG', 'APPIMAGE_EXTRACT_AND_RUN',
    'APPIMAGE_EXIT_AFTER_INSTALL', 'APPIMAGE_SILENT_INSTALL', 'ELECTRON_DISABLE_SANDBOX']) delete env[name];
  // Playwright 1.60.0 server Electron.launch (not browserType.launch) injects
  // --no-sandbox on Linux when chromiumSandbox is falsy.
  const application = await launch.call(this, { ...options, executablePath: appRun, args: ['--', controlledUrl], chromiumSandbox: true, env });
  try {
    records = await captureApplicationProcesses(application, candidate);
    assert.equal(product?.pid, application.process().pid); assert.equal(product.start, records[0].start);
    linuxLaunch = await captureLinuxElectronLaunch(application, records);
    save('CAPTURED'); assertLinuxElectronLaunch(linuxLaunch); save('CAPTURED');
    assert.deepEqual(application.process().spawnargs, spawnArgs);
    assert.equal(await realpath(spawnArgs[0]), appRun);
    assert.equal(spawnArgs.filter(arg => arg === controlledUrl).length, 1);
    assert.ok(spawnArgs.indexOf('--') >= 0 && spawnArgs.indexOf('--') < spawnArgs.indexOf(controlledUrl));
    assert.ok(!spawnArgs.some(arg => forbidden.has(arg.split('=')[0])));
    const rawArgs = (await readFile('/proc/' + product.pid + '/cmdline')).toString('utf8').split('\0').filter(Boolean);
    // A later process title update may change /proc argv. Preserve it as an
    // observation, while spawnargs and Electron's CommandLine prove switches.
    assert.ok(!rawArgs.some(arg => forbidden.has(arg.split('=')[0])));
    if (values['policy-ack']) {
      const label = (await readFile('/proc/' + product.pid + '/attr/current', 'utf8')).trim();
      assert.equal(label, values.profile + ' (unconfined)'); save('CAPTURED', { readyForPolicyObservation: true });
      const deadline = Date.now() + 30000; let ack;
      while (Date.now() < deadline) {
        try { ack = JSON.parse(await readFile(resolve(values['policy-ack']), 'utf8')); break; }
        catch(error) { if (error.code !== 'ENOENT') throw error; }
        await new Promise(yes => setTimeout(yes, 30));
      }
      assert.equal(ack?.token, values.token); assert.equal(ack?.pid, product.pid); assert.equal(ack?.start, product.start);
      assert.equal(ack?.observation?.status, 'PASS_MOUNTED_ELECTRON_APPARMOR_ATTACHMENT');
    }
    const page = await application.firstWindow({ timeout: 30000 });
    await page.waitForFunction(() => !!window.multizen?.xray?.preflight, { timeout: 30000 });
    const actual = await application.evaluate(({ app, safeStorage, BrowserWindow }) => {
      const sample = 'appimage-owned-encryption-check';
      return { executable: process.execPath, resources: process.resourcesPath, argv: process.argv, platformKey: process.platform + '-' + process.arch,
        electron: process.versions.electron, abi: process.versions.modules, userData: app.getPath('userData'),
        backend: safeStorage.getSelectedStorageBackend(), encryptionAvailable: safeStorage.isEncryptionAvailable(),
        encryptionRoundTrip: safeStorage.decryptString(safeStorage.encryptString(sample)) === sample,
        visible: BrowserWindow.getAllWindows().some(window => window.isVisible()),
        uiRendererSandbox: BrowserWindow.getAllWindows().map(window => window.webContents.getLastWebPreferences().sandbox), path: process.env.PATH };
    });
    assert.equal(await realpath(actual.executable), executable); assert.equal(actual.resources, join(mounted, 'resources'));
    assert.equal(actual.platformKey, values.target); assert.equal(actual.electron, '33.4.11'); assert.equal(actual.abi, '130');
    assert.equal(resolve(actual.userData), resolve(env.MULTIZEN_USER_DATA_DIR));
    assert.equal(actual.argv.filter(arg => arg === controlledUrl).length, 1);
    assert.equal(actual.encryptionAvailable, true); assert.equal(actual.encryptionRoundTrip, true);
    assert.ok(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(actual.backend));
    assert.equal(actual.visible, true); assert.match(page.url(), /^file:/);
    assert.equal(actual.path, mounted + ':' + join(mounted, 'usr/sbin') + ':' + systemPath);
    const core = await promisify(childProcess.execFile)(candidate.runtime.assets.corePath, ['version'], { env, timeout: 5000, maxBuffer: 8192 });
    assert.ok(core.stdout.includes('Xray ' + candidate.evidence.runtimeVersion));
    observation = { status: 'PASS_MOUNTED_APPIMAGE_DESKTOP', platformKey: values.target, appRunSha256: await candidateHash(appRun),
      actualExecutable: relative(root, actual.executable), actualResources: relative(root, actual.resources), observedProcArgs: rawArgs,
      launchProof: { status: 'PASS_MOUNTED_ELECTRON_LAUNCH', spawnArgs, electronArgv: actual.argv,
        linuxLaunch, playwrightVersion: require('playwright-core/package.json').version,
        scope: 'Actual ChildProcess spawnargs plus Electron CommandLine; later /proc argv is supplementary only' },
      controlledUrl, urlCount: 1, localApplicationWindow: true, windowVisible: actual.visible,
      safeStorageBackend: actual.backend, encryptionRoundTrip: true, embeddedElectron: actual.electron, abi: actual.abi,
      coreVersionVerified: true, candidate: candidate.evidence, processIdentities: records,
      existingUiRendererSandboxPreferences: actual.uiRendererSandbox, globalSandboxDisableFlag: false,
      productPath: actual.path, harnessEnvironmentUnchanged: JSON.stringify(process.env) === originalEnvironment,
      scope: 'Desktop URL argument is forwarded once and the existing local UI opens; product currently has no URL/deep-link handler. Existing renderer sandbox preferences are preserved.' };
    return application;
  } catch(error) { await application.close().catch(() => {}); throw error; }
};
async function candidateHash(path) {
  const { createHash } = await import('node:crypto'); return createHash('sha256').update(await readFile(path)).digest('hex');
}
try {
  const smoke = join(root, 'apps/desktop/scripts/xray/tests/product-package-smoke.mjs');
  process.argv = [process.execPath, smoke, '--target', values.target, '--executable', executable, '--output', resolve(values.output)];
  await import(pathToFileURL(smoke).href);
  assert.equal(process.exitCode ?? 0, 0); assert.ok(observation);
  observation.cleanup = await waitApplicationProcessesStopped(candidate.runtime.assets, records);
} catch(error) {
  observation = { ...observation, linuxLaunch, status: 'FAIL_MOUNTED_APPIMAGE_DESKTOP', error: { name: error.name, message: error.message } }; throw error;
} finally {
  _electron.launch = launch; childProcess.spawn = originalSpawn; syncBuiltinESMExports(); process.argv = originalArgv;
  await writeFile(resolve(values['environment-output']), JSON.stringify(observation ?? { status: 'FAIL_MOUNTED_APPIMAGE_DESKTOP' }, null, 2) + '\n');
}
