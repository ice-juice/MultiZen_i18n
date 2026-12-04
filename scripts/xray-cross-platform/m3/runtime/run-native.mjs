/** Real runtime service + adapter + official core; the catalog and encryption provider are fixtures. */
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir, copyFile, chmod, realpath } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, '../../../..');
const argv = process.argv.slice(2);
const option = name => { const index = argv.indexOf(name); if (index < 0 || !argv[index + 1]) throw Error('Missing ' + name); return resolve(argv[index + 1]); };
const coreInput = option('--core'), hostInput = option('--host'), output = option('--output');
const key = process.platform + '-' + process.arch, windows = process.platform === 'win32';
if (!['win32-x64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'].includes(key)) throw Error('Unsupported native target');
const stage = join(here, '.runtime', randomUUID()), resources = join(stage, 'xray');
await mkdir(resources, { recursive: true });
const hash = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const coreSha256 = await hash(coreInput), hostSha256 = await hash(hostInput);
const source = JSON.parse(await readFile(join(root, 'apps/desktop/resources/xray/manifest.json'), 'utf8'));
if (coreSha256 !== source.assets[key].upstreamExecutableSha256) throw Error('Unpinned core');
const coreName = windows ? 'xray.exe' : 'xray', hostName = windows ? 'XrayHost.exe' : 'xray-host';
await copyFile(coreInput, join(resources, coreName)); await copyFile(hostInput, join(resources, hostName));
if (!windows) { await chmod(join(resources, coreName), 0o755); await chmod(join(resources, hostName), 0o755); }
await writeFile(join(resources, 'manifest.runtime.json'), JSON.stringify({ schemaVersion: 2, platformKey: key, version: source.version,
  sourceCommit: '0'.repeat(40), sourceManifestSha256: await hash(join(root, 'apps/desktop/resources/xray/manifest.json')),
  core: { file: coreName, sha256: coreSha256, upstreamSha256: coreSha256 }, host: { file: hostName, sha256: hostSha256, protocolVersion: windows ? 1 : 2 },
  entryProtocol: windows ? 'socks5' : 'http', signing: { mode: process.platform === 'darwin' ? 'ad-hoc' : 'none' } }));
const { build } = await import(pathToFileURL(join(root, 'apps/desktop/node_modules/esbuild/lib/main.js')).href);
for (const [name, file] of [['runtime', 'VlessRuntimeService'], ['adapter', 'XrayProcessAdapter']]) {
  await build({ entryPoints: [join(root, 'apps/desktop/src/main/xray', file + '.ts')], outfile: join(stage, name + '.cjs'), bundle: true, platform: 'node', format: 'cjs' });
}
const { VlessRuntimeService } = await import(pathToFileURL(join(stage, 'runtime.cjs')));
const { XrayProcessAdapter } = await import(pathToFileURL(join(stage, 'adapter.cjs')));
const processTimings = [];
const adapter = new XrayProcessAdapter({ spawn: (file, args, options) => {
  const child = spawn(file, args, options), started = performance.now();
  const observation = { operation: args[0], pid: child.pid, firstOutputMs: null, exitMs: null, exitCode: null };
  processTimings.push(observation);
  child.stdout.once('data', () => { observation.firstOutputMs = performance.now() - started; });
  child.once('exit', code => { observation.exitMs = performance.now() - started; observation.exitCode = code; });
  return child;
} }), handles = [], instances = [{ id: 'native-shared', name: 'Native fixture', proxyId: 'node', enabled: false, revision: 1 }];
let node = { id: 'node', revision: 1, name: 'Synthetic TLS', type: 'vless', host: '127.0.0.1', port: 9,
  uuid: 'a6e30136-b46b-486f-b650-59f3c3bb9b0e', createdAt: '', updatedAt: '',
  vless: { version: 1, transport: 'tcp', security: 'tls', serverName: 'controlled.test', fingerprint: 'chrome', alpn: [], flow: '' } };
let encryptionChecks = 0;
const profiles = { xrayInstances: { list: () => instances.map(value => ({ ...value })), get: id => ({ ...instances.find(value => value.id === id) }),
  setEnabled: (id, enabled) => { instances.find(value => value.id === id).enabled = enabled; } },
  proxies: { vless: { checkEncryption: () => { encryptionChecks++; }, get: () => ({ ...node }), resolve: () => node } } };
const wrapped = { checkConfiguration: (...args) => adapter.checkConfiguration(...args), stopOwned: (...args) => adapter.stopOwned(...args),
  startOwned: async (...args) => { const handle = await adapter.startOwned(...args); handles.push(handle); return handle; } };
let runtime = new VlessRuntimeService(profiles, await realpath(resources), () => {}, { adapter: wrapped });
const checks = [];
const check = async (name, action) => { const started = performance.now(); try { const evidence = await action(); checks.push({ name, passed: true, durationMs: performance.now() - started, ...(evidence ? { evidence } : {}) }); }
  catch (error) { checks.push({ name, passed: false, durationMs: performance.now() - started, errorCode: error.errorCode ?? error.name, completion: error.completion }); } };
try {
  await check('real asset preflight returns the canonical platform with fixture storage', async () => {
    const result = await runtime.preflight(); if (result.platform !== key || !result.integrity || !result.loopback || encryptionChecks < 1) throw Error('preflight mismatch'); return result;
  });
  await check('supervised native enable publishes the actual endpoint and independent consumers share it', async () => {
    await runtime.enable('native-shared');
    const a = runtime.acquire('native-shared', { id: 'a', name: 'First', kind: 'environment' });
    const b = runtime.acquire('native-shared', { id: 'b', name: 'Second', kind: 'environment' });
    try {
      if (a.endpoint.type !== (windows ? 'socks5' : 'http') || runtime.states()[0].consumers.length !== 2) throw Error('endpoint or consumers mismatch');
      let refused = false; try { await runtime.disable('native-shared'); } catch (error) { refused = error.errorCode === 'XRAY_IN_USE'; }
      if (!refused) throw Error('active stop accepted');
      a.release(); b.assert(); b.release();
      if (runtime.states()[0].status !== 'ready' || runtime.states()[0].consumers.length !== 0) throw Error('zero-consumer instance stopped');
      return { state: runtime.states()[0], endpoint: runtime.inspect('native-shared').endpoint };
    } finally { a.release(); b.release(); }
  });
  await check('node revision remains pending until a new owned generation is started', async () => {
    const old = runtime.inspect('native-shared').generation; node = { ...node, revision: 2 };
    if (!runtime.states()[0].pending) throw Error('pending revision lost');
    await runtime.restart('native-shared');
    const current = runtime.states()[0];
    if (current.generation === old || current.pending || current.nodeRevision !== 2) throw Error('restart snapshot mismatch'); return current;
  });
  await check('draft native test leaves the independently enabled instance running', async () => {
    const original = runtime.inspect('native-shared').generation;
    await runtime.testDraft(node, async id => { const lease = runtime.acquire(id, { id: 'test', name: 'Draft', kind: 'test' }); lease.assert(); lease.release(); });
    if (runtime.inspect('native-shared').generation !== original || instances.length !== 1) throw Error('draft changed persisted instance');
  });
  await check('native host death aborts leases, reports crash and preserves enabled restore intent', async () => {
    const lease = runtime.acquire('native-shared', { id: 'crash', name: 'Crash consumer', kind: 'application' });
    const handle = handles.find(value => value.generation === lease.generation);
    process.kill(handle.roles.host.pid, 'SIGKILL'); await handle.closed;
    if (!lease.signal.aborted || !instances[0].enabled || runtime.states()[0].errorCode !== 'XRAY_CRASHED') throw Error('crash state mismatch');
    let denied = false; try { runtime.inspect('native-shared'); } catch (error) { denied = error.errorCode === 'XRAY_NOT_READY'; }
    if (!denied) throw Error('crashed route remained usable'); lease.release(); return runtime.states()[0];
  });
  await check('new service restores saved enabled intent and shutdown preserves it after confirmed cleanup', async () => {
    await runtime.closeAll();
    runtime = new VlessRuntimeService(profiles, await realpath(resources), () => {}, { adapter: wrapped });
    await runtime.restore(); if (runtime.states()[0].status !== 'ready') throw Error('restore failed');
    await runtime.closeAll(); if (!instances[0].enabled || runtime.hasOwnedResources('native-shared')) throw Error('shutdown intent or cleanup mismatch');
  });
} finally {
  await runtime.closeAll().catch(() => {});
  for (const handle of handles) await adapter.stopOwned(handle).catch(() => {});
}
const files = ['VlessRuntimeService.ts', 'config.ts', 'XrayProcessAdapter.ts', 'XrayAssetVerifier.ts', 'XrayPlatform.ts', 'XrayReleasePolicy.ts'];
const report = { schemaVersion: 1, status: checks.every(value => value.passed) ? 'PASS_NATIVE_RUNTIME' : 'FAIL', platformKey: key,
  node: process.version, coreSha256, hostSha256, checks, processTimings,
  sourceSha256: Object.fromEntries(await Promise.all(files.map(async file => [file, await hash(join(root, 'apps/desktop/src/main/xray', file))]))),
  harnessSha256: await hash(fileURLToPath(import.meta.url)),
  limitations: ['Build Node integration, not packaged Electron/browser acceptance', 'Catalog and encryption provider are fixtures, not SQLite or system key-store acceptance',
    'Native readiness and lifecycle only; synthetic VLESS destination receives no application traffic', 'Synthetic macOS manifest signing mode is not signature acceptance'] };
await mkdir(dirname(output), { recursive: true }); await writeFile(output, JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report));
if (report.status !== 'PASS_NATIVE_RUNTIME') process.exitCode = 2;
