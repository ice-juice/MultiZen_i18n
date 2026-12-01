import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile, symlink, access } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, '../../..');
const arg = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const dependencyRoot = resolve(arg('--dependency-root') ?? workspace);
const cloakBinary = resolve(arg('--cloak-binary') ?? '');
const camoufoxRoot = resolve(arg('--camoufox-root') ?? '');
assert.ok(arg('--cloak-binary') && arg('--camoufox-root'), 'Pass --cloak-binary and --camoufox-root explicitly');
await access(cloakBinary);
await access(join(camoufoxRoot, 'camoufox.exe'));
const require = createRequire(join(dependencyRoot, 'apps/desktop/package.json'));
const { build } = require('esbuild');
const cache = join(workspace, '.jev-validation/multizen');
await mkdir(cache, { recursive: true });
const deps = join(cache, 'node_modules');
try { await access(deps); } catch { await symlink(join(dependencyRoot, 'apps/desktop/node_modules'), deps, 'junction'); }
const entry = join(cache, 'host.mjs');
await build({
  entryPoints: [join(here, 'host.ts')], outfile: entry, bundle: true, platform: 'node', format: 'esm',
  packages: 'external', logLevel: 'warning',
  alias: {
    '@multizen/types': join(workspace, 'packages/types/src/index.ts'),
    '@multizen/cdp-driver': join(workspace, 'packages/cdp-driver/src/index.ts'),
    '@multizen/settings-store': join(workspace, 'packages/settings-store/src/index.ts'),
    '@probe/chromium-driver': join(workspace, 'apps/desktop/src/main/ChromiumBrowserDriver.ts'),
    '@probe/firefox-driver': join(workspace, 'apps/desktop/src/main/FirefoxBrowserDriver.ts'),
    '@probe/fingerprint': join(workspace, 'packages/profile-manager/src/fingerprint.ts'),
    '@probe/firefox-fingerprint': join(workspace, 'apps/desktop/src/main/firefoxFingerprint.ts'),
  },
});
const data = join(cache, `run-${new Date().toISOString().replace(/[:.]/g, '-')}`);
await mkdir(data, { recursive: true });
const config = { data, cloakBinary, camoufoxRoot };
const configFile = join(data, 'config.json');
await writeFile(configFile, JSON.stringify(config));
const env = { ...process.env, MULTIZEN_JEV_PROBE_CONFIG: configFile, CAMOUFOX_INSTALL_DIR: camoufoxRoot };
for (const key of ['ELECTRON_RUN_AS_NODE', 'TYPESAFE_API_KEY', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'TEXT_MODEL_API_KEY']) delete env[key];
const child = spawn(require('electron'), [entry], { cwd: cache, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
child.stdout.on('data', chunk => { const text = chunk.toString(); output += text; process.stdout.write(text); });
child.stderr.on('data', chunk => {
  const text = chunk.toString(); output += text; process.stderr.write(text);
  if (text.includes('App threw an error during load')) setTimeout(() => child.kill(), 1000);
});
const timer = setTimeout(() => { child.kill(); }, 180_000);
const code = await new Promise((ok, fail) => { child.once('error', fail); child.once('exit', ok); });
clearTimeout(timer);
await writeFile(join(data, 'host.log'), output);
const resultFile = join(data, 'report.json');
let report;
try { report = JSON.parse(await readFile(resultFile, 'utf8')); }
catch { console.error(output.slice(-5000)); throw new Error(`Host failed before evidence, exit ${code}`); }
await writeFile(join(cache, 'latest-report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ report: resultFile, result: report.result, checks: report.checks.length, failures: report.failures }, null, 2));
process.exitCode = code || (report.failures.length ? 1 : 0);
