/** Fresh native browser downloads in task-owned storage using the explicit system route. */
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { taskRoot, desktopRoot, projectRoot, hashFile, inside, ordinaryFile, sealOwnedEngineCache } from './support.mjs';
import { within } from '../../../../apps/desktop/scripts/fixtures/xray-app-peers.mjs';

const suppliedToken = process.env.XRAY_ENGINE_GITHUB_TOKEN;
delete process.env.XRAY_ENGINE_GITHUB_TOKEN;
const { values } = parseArgs({ strict: true, options: { electron: { type: 'string' }, 'cache-directory': { type: 'string' }, output: { type: 'string' }, 'self-test': { type: 'boolean', default: false } } });
if (values['self-test'] && suppliedToken) throw new Error('ENGINE_AUTH_SELF_TEST_REQUIRES_NO_SECRET');
if (suppliedToken && process.env.GITHUB_ACTIONS !== 'true') throw new Error('ENGINE_AUTH_REQUIRES_GITHUB_ACTIONS');
const githubToken = values['self-test'] ? 'test-only-engine-auth-canary-not-a-real-credential' : suppliedToken;
assert.ok(values.electron && values['cache-directory'] && values.output);
const cache = resolve(values['cache-directory']);
assert.ok(inside(taskRoot, cache) || inside(join(desktopRoot, 'release/network-acceptance'), cache));
const electron = await ordinaryFile(resolve(values.electron));
await mkdir(dirname(cache), { recursive: true });await mkdir(cache, { recursive: false });
const stage = join(desktopRoot, 'release/network-acceptance/engine-preparation', randomUUID());await mkdir(stage, { recursive: true });
const source = join(dirname(fileURLToPath(import.meta.url)), 'prepare-engines-electron.ts'), entry = join(stage, 'prepare.cjs'), resultFile = join(stage, 'result.json');
const { build } = await import(new URL('../../../../apps/desktop/node_modules/esbuild/lib/main.js', import.meta.url));
await build({ entryPoints: [source], bundle: true, platform: 'node', format: 'cjs', outfile: entry,
  external: ['electron', 'electron-updater', 'camoufox-js', 'camoufox-js/*', 'extract-zip', 'tar', 'yauzl'], logLevel: 'warning' });
const env = { ...process.env, MULTIZEN_TEST_ENGINE_CACHE: cache, MULTIZEN_TEST_ENGINE_PREP_OUTPUT: resultFile, MULTIZEN_TEST_ENGINE_PROJECT_ROOT: projectRoot };
if (githubToken) env.XRAY_ENGINE_GITHUB_TOKEN = githubToken;
if (values['self-test']) env.MULTIZEN_TEST_ENGINE_AUTH_SELF_TEST = '1';
for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS']) delete env[name];
const child = spawn(electron, [entry], { cwd: desktopRoot, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
function safeText(value) {
  let text = String(value ?? '');
  if (githubToken) text = text.split(githubToken).join('<redacted-token>');
  for (const [path, label] of [[cache, '<owned-cache>'], [stage, '<engine-preparation>'], [projectRoot, '<project>']]) text = text.split(path).join(label).split(path.replaceAll('\\', '/')).join(label);
  return text.replace(/https?:\/\/[^\s'"<>]+/gi, value => { try { const url = new URL(value);return url.origin + url.pathname; } catch { return '<redacted-url>'; } })
    .replace(/((?:proxy-)?authorization\s*[:=]\s*)[^\r\n]+/gi, '$1<redacted>')
    .replace(/(API rate limit exceeded for )\d{1,3}(?:\.\d{1,3}){3}/gi, '$1<redacted-ip>');
}
const redactCredential = text => githubToken ? text.split(githubToken).join('<redacted-token>') : text;
let stopped = false, errorCode, stdout = '', stderr = '', pending = '';
child.stdout.on('data', bytes => {
  stdout = redactCredential(stdout + bytes.toString()).slice(-32768);pending = redactCredential(pending + bytes.toString()).slice(-32768);
  for (;;) { const index = pending.indexOf('\n');if (index < 0) break;const line = pending.slice(0, index);pending = pending.slice(index + 1);process.stdout.write(safeText(line) + '\n'); }
});
child.stderr.on('data', bytes => { stderr = redactCredential(stderr + bytes.toString()).slice(-32768); });
child.on('error', error => { errorCode = error.code ?? error.name; });
const closed = new Promise(yes => child.once('close', code => { stopped = true;yes(code); }));
const report = { schemaVersion: 1, status: 'RUNNING', platformKey: process.platform + '-' + process.arch,
  electronSha256: await hashFile(electron), sourceSha256: { fixture: await hashFile(source),
    chromiumBootstrap: await hashFile(join(desktopRoot, 'src/main/ChromiumBootstrap.ts')),
    cloakBrowserReleaseResolver: await hashFile(join(desktopRoot, 'src/main/CloakBrowserReleaseResolver.ts')),
    windowsArchiveExtractor: await hashFile(join(desktopRoot, 'src/main/WindowsArchiveExtractor.ts')),
    camoufoxBootstrap: await hashFile(join(desktopRoot, 'src/main/CamoufoxBootstrap.ts')) } };
try {
  const code = await within(closed, 900000, 'ENGINE_PREPARATION_TIMEOUT');
  report.childExitCode = code;report.spawnErrorCode = errorCode;
  let result;
  try { result = JSON.parse(await readFile(resultFile, 'utf8'));report.childResult = result; }
  catch (error) { report.resultReadError = error.code ?? error.name; }
  if (code !== 0 || errorCode || result?.result !== 'PASS') throw Object.assign(new Error(result?.error?.message ?? 'Electron engine preparation failed'), { errorCode: result?.errorCode ?? errorCode ?? 'ENGINE_PREPARATION_CHILD_FAILED' });
  assert.equal(result.result, 'PASS');assert.equal(result.platformKey, report.platformKey);
  if (values['self-test']) {
    assert.equal(result.selfTest?.status, 'PASS_ENGINE_AUTH_SCOPE_SELF_TEST');
    report.status = 'PASS_ENGINE_PREPARATION_AUTH_SELF_TEST';report.selfTest = result.selfTest;
  } else {
  const provenance = { verified: true, source: 'fresh-production-bootstrap-system-route', userSettingsRead: false, userProfilesRead: false,
    engines: result.engines, sourceSha256: report.sourceSha256 };
  for (const entry of Object.values(provenance.engines)) entry.binarySha256 = await hashFile(join(cache, entry.binaryRelative));
  const sealed = await sealOwnedEngineCache(cache, provenance);
  report.status = 'PASS_OWNED_ENGINE_CACHE_PREPARATION';report.engines = result.engines;report.entries = sealed.files.length;
  report.cacheReceiptSha256 = await hashFile(join(cache, 'engine-cache.json'));
  }
} catch (error) { report.status = 'FAIL';report.errorCode = error.errorCode ?? error.name;report.error = { name: error.name, message: safeText(error.message) }; }
finally {
  if (!stopped) {
    child.kill('SIGTERM');try { await within(closed, 2000, 'ENGINE_PREPARATION_TERM_TIMEOUT'); }
    catch { child.kill('SIGKILL');try { await within(closed, 3000, 'ENGINE_PREPARATION_KILL_TIMEOUT'); }
      catch (error) { report.status = 'FAIL';report.cleanupError = error.message; } }
  }
  report.diagnostics = { stdout: safeText(stdout), stderr: safeText(stderr) };
  const safeReport = safeText(JSON.stringify(report, null, 2));
  await mkdir(dirname(resolve(values.output)), { recursive: true });await writeFile(resolve(values.output), safeReport + '\n');
  console.log(safeText(JSON.stringify(report)));if (!['PASS_OWNED_ENGINE_CACHE_PREPARATION', 'PASS_ENGINE_PREPARATION_AUTH_SELF_TEST'].includes(report.status)) process.exitCode = 1;
}
