/** Fresh native browser downloads in task-owned storage using the explicit system route. */
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { taskRoot, desktopRoot, hashFile, inside, ordinaryFile, sealOwnedEngineCache } from './support.mjs';
import { within } from '../../../../apps/desktop/scripts/fixtures/xray-app-peers.mjs';

const { values } = parseArgs({ strict: true, options: { electron: { type: 'string' }, 'cache-directory': { type: 'string' }, output: { type: 'string' } } });
assert.ok(values.electron && values['cache-directory'] && values.output);
const cache = resolve(values['cache-directory']);
assert.ok(inside(taskRoot, cache) || inside(join(desktopRoot, 'release/network-acceptance'), cache));
const electron = await ordinaryFile(resolve(values.electron));
await mkdir(dirname(cache), { recursive: true });await mkdir(cache, { recursive: false });
const stage = join(desktopRoot, 'release/network-acceptance/engine-preparation', randomUUID());await mkdir(stage, { recursive: true });
const source = join(dirname(fileURLToPath(import.meta.url)), 'prepare-engines-electron.ts'), entry = join(stage, 'prepare.cjs'), resultFile = join(stage, 'result.json');
const { build } = await import(new URL('../../../../apps/desktop/node_modules/esbuild/lib/main.js', import.meta.url));
await build({ entryPoints: [source], bundle: true, platform: 'node', format: 'cjs', outfile: entry,
  external: ['electron', 'electron-updater', 'camoufox-js', 'camoufox-js/*', 'extract-zip'], logLevel: 'warning' });
const env = { ...process.env, MULTIZEN_TEST_ENGINE_CACHE: cache, MULTIZEN_TEST_ENGINE_PREP_OUTPUT: resultFile };
for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS']) delete env[name];
const child = spawn(electron, [entry], { cwd: desktopRoot, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
let stopped = false, errorCode;
child.stdout.on('data', bytes => process.stdout.write(bytes));
child.stderr.on('data', () => {});
child.on('error', error => { errorCode = error.code ?? error.name; });
const closed = new Promise(yes => child.once('close', code => { stopped = true;yes(code); }));
const report = { schemaVersion: 1, status: 'RUNNING', platformKey: process.platform + '-' + process.arch,
  electronSha256: await hashFile(electron), sourceSha256: { fixture: await hashFile(source),
    chromiumBootstrap: await hashFile(join(desktopRoot, 'src/main/ChromiumBootstrap.ts')),
    camoufoxBootstrap: await hashFile(join(desktopRoot, 'src/main/CamoufoxBootstrap.ts')) } };
try {
  const code = await within(closed, 900000, 'ENGINE_PREPARATION_TIMEOUT');
  assert.equal(code, 0);assert.equal(errorCode, undefined);
  const result = JSON.parse(await readFile(resultFile, 'utf8'));
  assert.equal(result.result, 'PASS');assert.equal(result.platformKey, report.platformKey);
  const provenance = { verified: true, source: 'fresh-production-bootstrap-system-route', userSettingsRead: false, userProfilesRead: false,
    engines: result.engines, sourceSha256: report.sourceSha256 };
  for (const entry of Object.values(provenance.engines)) entry.binarySha256 = await hashFile(join(cache, entry.binaryRelative));
  const sealed = await sealOwnedEngineCache(cache, provenance);
  report.status = 'PASS_OWNED_ENGINE_CACHE_PREPARATION';report.engines = result.engines;report.entries = sealed.files.length;
  report.cacheReceiptSha256 = await hashFile(join(cache, 'engine-cache.json'));
} catch (error) { report.status = 'FAIL';report.errorCode = error.errorCode ?? error.name; }
finally {
  if (!stopped) { child.kill('SIGTERM');try { await within(closed, 2000, 'ENGINE_PREPARATION_TERM_TIMEOUT'); } catch { child.kill('SIGKILL');await within(closed, 3000, 'ENGINE_PREPARATION_KILL_TIMEOUT'); } }
  await mkdir(dirname(resolve(values.output)), { recursive: true });await writeFile(resolve(values.output), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));if (report.status !== 'PASS_OWNED_ENGINE_CACHE_PREPARATION') process.exitCode = 1;
}
