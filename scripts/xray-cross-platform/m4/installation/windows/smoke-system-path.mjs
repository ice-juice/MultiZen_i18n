/** Windows-only launch decorator; reuses the existing product smoke unchanged. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { access, lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { inspectProduct, captureApplicationProcesses, waitApplicationProcessesStopped } from '../../product/support.mjs';

const { values } = parseArgs({ strict: true, options: { target: { type: 'string' }, executable: { type: 'string' },
  output: { type: 'string' }, 'environment-output': { type: 'string' } } });
assert.equal(process.platform, 'win32'); assert.equal(process.arch, 'x64'); assert.equal(values.target, 'win32-x64');
assert.equal(process.env.GITHUB_ACTIONS, 'true'); assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.env.RUNNER_OS, 'Windows'); assert.equal(process.env.RUNNER_ARCH, 'X64');
assert.match(process.env.GITHUB_RUN_ID ?? '', /^[1-9][0-9]*$/); assert.match(process.env.GITHUB_RUN_ATTEMPT ?? '', /^[1-9][0-9]*$/);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
assert.equal(await realpath(process.env.GITHUB_WORKSPACE), await realpath(root));
const executable = await realpath(resolve(values.executable));
const installRoot = join(root, 'apps/desktop/release/xray-installation/windows');
const installRelative = relative(installRoot, executable).split(sep);
assert.equal(installRelative.length, 3);
assert.match(installRelative[0], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
assert.equal(installRelative[1], 'MultiZen 安装 副本'); assert.equal(installRelative[2], 'MultiZen.exe');
const evidence = resolve(values['environment-output']);
const evidenceRelative = relative(join(root, 'scripts/xray-cross-platform'), evidence);
assert.ok(evidenceRelative && evidenceRelative !== '..' && !evidenceRelative.startsWith('..' + sep) && !/^[A-Za-z]:/.test(evidenceRelative));
await mkdir(dirname(evidence), { recursive: true });
const verifierStage = join(dirname(executable), '..', 'runtime-inspector');
await mkdir(verifierStage, { recursive: false });
const candidate = await inspectProduct(executable, verifierStage);
const systemRoot = await realpath(process.env.SystemRoot);
const directories = [join(systemRoot, 'System32'), systemRoot, join(systemRoot, 'System32/Wbem'), join(systemRoot, 'System32/WindowsPowerShell/v1.0')];
for (const directory of directories) {
  const observed = await lstat(directory);
  assert.ok(observed.isDirectory() && !observed.isSymbolicLink());
  assert.equal((await realpath(directory)).toLowerCase(), resolve(directory).toLowerCase());
  for (const name of ['node', 'node.exe', 'node.com', 'node.cmd', 'node.bat']) {
    try { await access(join(directory, name)); assert.fail('System-only product PATH unexpectedly contains Node'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
const systemPath = directories.join(';');
const require = createRequire(join(root, 'apps/desktop/package.json'));
const { _electron } = require('playwright-core');
const launch = _electron.launch;
const smoke = join(root, 'apps/desktop/scripts/xray/tests/product-package-smoke.mjs');
const originalArgv = process.argv;
const harnessEnvironment = JSON.stringify(process.env);
let launches = 0, records = [], observation;
_electron.launch = async function(options) {
  assert.equal(++launches, 1);
  assert.equal((await realpath(options.executablePath)).toLowerCase(), executable.toLowerCase());
  assert.ok(!(options.args ?? []).includes('--no-sandbox'));
  const env = Object.fromEntries(Object.entries(options.env).filter(([name]) => ![
    'path', 'node_options', 'node_path', 'electron_run_as_node', 'github_token', 'gh_token', 'xray_engine_github_token',
  ].includes(name.toLowerCase())));
  env.PATH = systemPath;
  assert.notEqual(env.NODE_TLS_REJECT_UNAUTHORIZED, '0');
  const userData = resolve(env.MULTIZEN_USER_DATA_DIR);
  const userRelative = relative(join(root, 'apps/desktop/release/xray-product-smoke'), userData);
  assert.match(userRelative.split(sep).join('/'), /^[0-9a-f-]{36}\/user-data$/);
  const application = await launch.call(this, { ...options, env });
  try {
    records = await captureApplicationProcesses(application, candidate);
    const actual = await application.evaluate(({ app }) => ({ path: process.env.PATH, executable: process.execPath,
      electron: process.versions.electron, abi: process.versions.modules, node: process.versions.node,
      userData: app.getPath('userData'), packaged: app.isPackaged,
      forbiddenEnvironment: Object.keys(process.env).filter(name => ['node_options', 'node_path', 'electron_run_as_node'].includes(name.toLowerCase())) }));
    assert.equal(actual.path, systemPath); assert.equal((await realpath(actual.executable)).toLowerCase(), executable.toLowerCase());
    assert.equal(actual.electron, '33.4.11'); assert.equal(actual.abi, '130'); assert.equal(actual.packaged, true);
    assert.equal(resolve(actual.userData).toLowerCase(), userData.toLowerCase()); assert.deepEqual(actual.forbiddenEnvironment, []);
    observation = { status: 'PASS_PRODUCT_SYSTEM_PATH', productPath: actual.path, externalNodeOnProductPath: false,
      harnessPathUnchanged: JSON.stringify(process.env) === harnessEnvironment, harnessNode: process.version,
      productElectron: actual.electron, productAbi: actual.abi, embeddedNode: actual.node, productLaunches: launches,
      executable: relative(root, executable).split(sep).join('/'), isolatedUserData: relative(root, userData).split(sep).join('/'),
      processIdentities: records, candidate: candidate.evidence,
      scope: 'System-only PATH excludes external Node; packaged Electron still contains its embedded Node runtime' };
    return application;
  } catch(error) { await application.close().catch(() => {}); throw error; }
};
try {
  process.argv = [process.execPath, smoke, '--target', values.target, '--executable', executable, '--output', resolve(values.output)];
  await import(pathToFileURL(smoke).href);
  assert.ok(observation);
  observation.cleanup = await waitApplicationProcessesStopped(candidate.runtime.assets, records);
  assert.equal(JSON.stringify(process.env), harnessEnvironment);
} catch(error) {
  observation = { ...observation, status: 'FAIL_PRODUCT_SYSTEM_PATH', error: { name: error.name, message: error.message } };
  throw error;
} finally {
  _electron.launch = launch; process.argv = originalArgv;
  await writeFile(evidence, JSON.stringify(observation ?? { status: 'FAIL_PRODUCT_SYSTEM_PATH' }, null, 2) + '\n', { flag: 'wx' });
}
