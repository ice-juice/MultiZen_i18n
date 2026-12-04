/** Isolated real-Electron component runner; never a packaged-product result. */
import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { hashFile, ordinaryFile, inspectRuntime, inspectProcess } from '../../../scripts/xray-cross-platform/m4/product/support.mjs';
import { within } from './fixtures/xray-app-peers.mjs';

const { values } = parseArgs({ strict: true, options: { electron: { type: 'string' }, 'sqlite-module': { type: 'string' },
  'runtime-directory': { type: 'string' }, output: { type: 'string' }, 'xray-network': { type: 'boolean' } } });
if (!values.electron || !values['sqlite-module'] || !values.output || (values['xray-network'] && !values['runtime-directory']))
  throw Error('Required: --electron <private binary> --sqlite-module <private module> --output <json> [--xray-network --runtime-directory <schema2>]');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), runId = randomUUID();
const owned = join(root, 'release/network-acceptance/component-runs', runId), data = join(owned, 'data');
await mkdir(data, { recursive: true });
const electron = await ordinaryFile(resolve(values.electron)), sqlite = resolve(values['sqlite-module']);
const sqliteEntry = createRequire(join(sqlite, 'package.json')).resolve(sqlite);
const sqliteNative = await ordinaryFile(join(sqlite, 'build/Release/better_sqlite3.node'));
const runtime = values['xray-network'] ? await inspectRuntime(resolve(values['runtime-directory']), owned) : undefined;
const fixtureName = values['xray-network'] ? 'xray-network-electron.ts' : 'network-store-electron.ts';
const fixtureSource = join(root, 'scripts/fixtures', fixtureName), entry = join(owned, 'main.cjs');
await build({ entryPoints: [fixtureSource], outfile: entry, bundle: true, platform: 'node', format: 'cjs',
  define: { 'import.meta.url': JSON.stringify(pathToFileURL(join(root, 'tests/fixtures/networkServers.ts')).href) },
  external: ['electron', 'electron-updater', 'extract-zip', 'camoufox-js', 'camoufox-js/*'],
  plugins: [{ name: 'private-electron-sqlite', setup(builder) {
    builder.onResolve({ filter: /^better-sqlite3$/ }, () => ({ path: sqliteEntry, external: true }));
  } }], logLevel: 'warning' });
const fixtureOutput = join(owned, 'fixture.json'), ownershipPath = join(owned, 'ownership.json');
const env = { ...process.env, MULTIZEN_NETWORK_STORE_TEST_DATA: data, MULTIZEN_NETWORK_FIXTURE_OUTPUT: fixtureOutput,
  MULTIZEN_NETWORK_FIXTURE_OWNERSHIP: ownershipPath, MULTIZEN_NETWORK_FIXTURE_RUN_ID: runId,
  ...(runtime ? { MULTIZEN_TEST_RUNTIME_DIRECTORY: runtime.directory } : {}) };
for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS']) delete env[name];
const report = { schemaVersion: 1, status: 'RUNNING', scope: 'Source fixture in private real Electron; not main product, installer or real browser acceptance',
  platformKey: process.platform + '-' + process.arch, runId, fixture: fixtureName,
  electronSha256: await hashFile(electron), sqliteNativeSha256: await hashFile(sqliteNative),
  sqliteVersion: JSON.parse(await readFile(join(sqlite, 'package.json'), 'utf8')).version,
  sourceSha256: { wrapper: await hashFile(fileURLToPath(import.meta.url)), fixture: await hashFile(fixtureSource),
    runtime: await hashFile(join(root, 'src/main/xray/VlessRuntimeService.ts')), appNetwork: await hashFile(join(root, 'src/main/AppNetwork.ts')) },
  runtime: runtime ? { manifestSha256: runtime.manifestSha256, coreSha256: runtime.assets.coreSha256, hostSha256: runtime.assets.hostSha256,
    entryProtocol: runtime.assets.entryProtocol, version: runtime.assets.version } : null, cleanupErrors: [] };
const child = spawn(electron, [entry], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
let stdout = '', stderr = '', closed = false, launchError;
child.stdout.on('data', bytes => { stdout = (stdout + bytes.toString()).slice(-65536); });
child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString()).slice(-65536); });
child.once('error', error => { launchError = error.code ?? error.name; });
const exited = new Promise(yes => child.once('close', (code, signal) => { closed = true;yes({ code, signal }); }));
const started = performance.now();
try {
  const result = await within(exited, 120000, 'ELECTRON_COMPONENT_TIMEOUT');
  report.exit = result;
  if (values['xray-network']) report.component = await readFile(fixtureOutput, 'utf8').then(JSON.parse).catch(() => undefined);
  if (launchError || result.code !== 0) throw Object.assign(Error('ELECTRON_COMPONENT_FAILED'), { errorCode: launchError ?? 'ELECTRON_COMPONENT_FAILED' });
  if (!values['xray-network']) {
    const begin = stdout.lastIndexOf('\n{');
    report.component = JSON.parse(stdout.slice(begin < 0 ? stdout.indexOf('{') : begin + 1));
  }
  if (report.component?.result !== 'PASS' || report.component.electron !== '33.4.11') throw Object.assign(Error('ELECTRON_COMPONENT_RESULT_INVALID'), { errorCode: 'ELECTRON_COMPONENT_RESULT_INVALID' });
  report.status = values['xray-network'] ? 'PASS_ELECTRON_XRAY_COMPONENT' : 'PASS_ELECTRON_NETWORK_STORE';
} catch (error) {
  report.status = 'FAIL';report.errorCode = error.errorCode ?? error.name;
} finally {
  if (!closed) {
    child.kill('SIGTERM');
    try { await within(exited, 2000, 'ELECTRON_COMPONENT_TERM_TIMEOUT'); }
    catch { child.kill('SIGKILL');try { await within(exited, 3000, 'ELECTRON_COMPONENT_KILL_TIMEOUT'); } catch { report.cleanupErrors.push('ELECTRON_COMPONENT_NOT_STOPPED'); } }
  }
  // Timeout fallback uses only identities recorded by this exact fixture run.
  if (runtime) {
    let ownership;
    try { ownership = JSON.parse(await readFile(ownershipPath, 'utf8')); }
    catch { if (report.status !== 'PASS_ELECTRON_XRAY_COMPONENT') report.cleanupErrors.push('FIXTURE_OWNERSHIP_UNAVAILABLE'); }
    if (ownership) {
      if (ownership.runId !== runId || !Array.isArray(ownership.actors)) report.cleanupErrors.push('FIXTURE_OWNERSHIP_INVALID');
      else {
        for (const actor of ownership.actors) {
          try {
            const observed = await inspectProcess(runtime.assets, actor.pid, actor.start);
            if (observed.status === 'same-running') { report.cleanupErrors.push('FIXTURE_ACTOR_SURVIVED_COMPONENT');process.kill(actor.pid, 'SIGKILL'); }
            else if (observed.status === 'unknown') report.cleanupErrors.push('FIXTURE_ACTOR_UNKNOWN');
          } catch { report.cleanupErrors.push('FIXTURE_ACTOR_CLEANUP_FAILED'); }
        }
        const until = performance.now() + 5000;
        while (performance.now() < until) {
          const observations = await Promise.all(ownership.actors.map(actor => inspectProcess(runtime.assets, actor.pid, actor.start).catch(() => ({ status: 'unknown' }))));
          if (observations.every(value => ['missing', 'different', 'same-stopped'].includes(value.status))) { report.ownedActorsStopped = true;break; }
          await new Promise(yes => setTimeout(yes, 20));
        }
        if (!report.ownedActorsStopped) report.cleanupErrors.push('FIXTURE_ACTORS_NOT_CONFIRMED_STOPPED');
      }
    }
  }
  if (report.cleanupErrors.length) report.status = 'FAIL';
  report.durationMs = Math.round(performance.now() - started);
  report.diagnosticBytes = { stdout: Buffer.byteLength(stdout), stderr: Buffer.byteLength(stderr) };
  await mkdir(dirname(resolve(values.output)), { recursive: true });
  await writeFile(resolve(values.output), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ status: report.status, errorCode: report.errorCode, checks: report.component?.checks?.length ?? 0, cleanupErrors: report.cleanupErrors }));
  if (!report.status.startsWith('PASS_')) process.exitCode = 1;
}
