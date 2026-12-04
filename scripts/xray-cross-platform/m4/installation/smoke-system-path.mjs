/** Decorate only the existing smoke fixture's exact product launch environment. */
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { access, mkdir, realpath, writeFile } from 'node:fs/promises';
import { constants, realpathSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ strict: true, options: { target: { type: 'string' }, executable: { type: 'string' },
  output: { type: 'string' }, 'environment-output': { type: 'string' }, 'process-output': { type: 'string' }, 'launch-token': { type: 'string' } } });
assert.ok(values.target && values.executable && values.output && values['environment-output'] && values['process-output']);
assert.match(values['launch-token'] ?? '', /^[0-9a-f-]{36}$/);
assert.equal(process.platform, 'darwin');
assert.ok(['darwin-arm64', 'darwin-x64'].includes(values.target));
assert.equal(values.target, 'darwin-' + process.arch);
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_OS, 'macOS'); assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.env.RUNNER_ARCH, process.arch.toUpperCase());
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const require = createRequire(join(root, 'apps/desktop/package.json'));
const childProcess = require('node:child_process');
const smoke = join(root, 'apps/desktop/scripts/xray/tests/product-package-smoke.mjs');
const executable = await realpath(resolve(values.executable));
const host = resolve(executable, '../../Resources/xray/xray-host');
const processOutput = resolve(values['process-output']);
await mkdir(dirname(processOutput), { recursive: true });
let productProcess;
function saveProcess(status, extra = {}) {
  const temporary = processOutput + '.tmp';
  writeFileSync(temporary, JSON.stringify({ status, launchToken: values['launch-token'],
    harnessPid: process.pid, executable: relative(root, executable).split('\\').join('/'), product: productProcess ?? null, ...extra }) + '\n');
  renameSync(temporary, processOutput);
}
saveProcess('AWAITING_PRODUCT_SPAWN');
const spawn = childProcess.spawn;
childProcess.spawn = function (command, args, options) {
  let exactProduct = false;
  try { exactProduct = realpathSync(command) === executable; } catch {}
  if (!exactProduct) return spawn.call(this, command, args, options);
  assert.equal(options?.detached, true, 'Playwright product must own its POSIX process group');
  assert.ok(!options?.shell, 'The captured product must be a direct executable child');
  assert.equal(productProcess, undefined, 'Only one exact product child may be spawned');
  saveProcess('SPAWNING_PRODUCT');
  const child = spawn.call(this, command, args, options);
  if (Number.isInteger(child.pid) && child.pid > 1) {
    productProcess = { pid: child.pid };
    try {
      const observed = JSON.parse(childProcess.execFileSync(host, ['inspect', '--pid', String(child.pid), '--start', '1'],
        { encoding: 'utf8', timeout: 2000, maxBuffer: 4096 }));
      assert.equal(observed.pid, child.pid); assert.match(observed.start ?? '', /^[1-9][0-9]*$/);
      assert.ok(['same-running', 'different'].includes(observed.status));
      const pgid = Number(childProcess.execFileSync('/bin/ps', ['-p', String(child.pid), '-o', 'pgid='],
        { encoding: 'utf8', timeout: 2000, maxBuffer: 4096 }).trim());
      assert.equal(pgid, child.pid);
      productProcess = { pid: child.pid, start: observed.start, pgid };
      saveProcess('CAPTURED_PRODUCT_PROCESS');
    } catch (error) {
      // Return the owned child so Playwright can still close it. Python refuses
      // unknown identity and reports any unconfirmed cleanup after a timeout.
      saveProcess('PRODUCT_IDENTITY_CAPTURE_FAILED', { errorType: error.name });
    }
  } else saveProcess('PRODUCT_SPAWN_FAILED');
  return child;
};
syncBuiltinESMExports();
const { _electron } = require('playwright-core');
const systemPath = '/usr/bin:/bin:/usr/sbin:/sbin';
for (const directory of systemPath.split(':')) {
  let executableNode = false;
  try { await access(join(directory, 'node'), constants.X_OK); executableNode = true; } catch {}
  assert.equal(executableNode, false, 'The proposed product-only system PATH unexpectedly contains Node');
}
const launch = _electron.launch;
const originalArgv = process.argv;
const originalPath = process.env.PATH;
let observation;
let launches = 0;
_electron.launch = async function (options) {
  assert.equal(++launches, 1, 'One existing smoke launch is allowed per installed copy');
  assert.equal(await realpath(resolve(options.executablePath)), executable);
  assert.ok(!(options.args ?? []).some(value => /^--no-sandbox(?:=|$)/.test(value)));
  const env = { ...options.env, PATH: systemPath };
  for (const name of ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE']) delete env[name];
  assert.notEqual(env.NODE_TLS_REJECT_UNAUTHORIZED, '0');
  const application = await launch.call(this, { ...options, env });
  try {
    assert.equal(productProcess?.pid, application.process().pid);
    assert.match(productProcess?.start ?? '', /^[1-9][0-9]*$/);
    assert.equal(productProcess.pgid, productProcess.pid);
    const actual = await application.evaluate(() => ({ path: process.env.PATH, executable: process.execPath,
      electron: process.versions.electron, abi: process.versions.modules, node: process.versions.node }));
    assert.equal(actual.path, systemPath); assert.equal(await realpath(actual.executable), executable);
    assert.equal(actual.electron, '33.4.11'); assert.equal(actual.abi, '130');
    observation = { status: 'PASS_PRODUCT_SYSTEM_PATH', productPath: actual.path, externalNodeOnProductPath: false,
      harnessPathUnchanged: process.env.PATH === originalPath, harnessNode: process.version,
      productElectron: actual.electron, productAbi: actual.abi, embeddedNode: actual.node, productLaunches: launches };
    return application;
  } catch (error) { await application.close().catch(() => {}); throw error; }
};
try {
  process.argv = [process.execPath, smoke, '--target', values.target, '--executable', executable, '--output', resolve(values.output)];
  await import(pathToFileURL(smoke).href);
  assert.ok(observation, 'Existing smoke fixture never launched the exact product');
  assert.equal(process.env.PATH, originalPath);
} finally {
  _electron.launch = launch; process.argv = originalArgv;
  childProcess.spawn = spawn; syncBuiltinESMExports();
  await mkdir(dirname(resolve(values['environment-output'])), { recursive: true });
  await writeFile(resolve(values['environment-output']), JSON.stringify(observation ?? { status: 'FAIL_PRODUCT_SYSTEM_PATH' }, null, 2) + '\n');
}
