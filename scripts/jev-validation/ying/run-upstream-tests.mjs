import { spawn } from 'node:child_process';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const cache = resolve(root, '.jev-validation/ying');
const source = resolve(cache, 'upstream');
const tests = ['browser-option', 'cost', 'page', 'prune', 'scroll', 'viewport', 'webmcp'];
const args = ['--import', pathToFileURL(resolve(here, 'preload.mjs')).href, '--test', '--test-concurrency=1',
  '--test-reporter=tap', ...tests.map(name => resolve(source, `test/${name}.test.mjs`))];
await mkdir(cache, { recursive: true });
const child = spawn(process.execPath, args, {
  cwd: source,
  env: { ...process.env, NODE_OPTIONS: '', JEV_BROWSER_NO_INSTALL: '1' },
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stdout.on('data', chunk => { output += chunk; process.stdout.write(chunk); });
child.stderr.on('data', chunk => { output += chunk; process.stderr.write(chunk); });
const timer = setTimeout(() => child.kill(), 180_000);
const code = await new Promise(resolve => child.once('exit', resolve));
clearTimeout(timer);
await writeFile(resolve(cache, 'upstream-tests.tap'), output);
const numbers = {};
for (const [, key, value] of output.matchAll(/^# (tests|pass|fail|cancelled|skipped|duration_ms)\s+([\d.]+)/gm)) {
  numbers[key] = Number(value);
}
const require = createRequire(process.env.JEV_VALIDATION_DEPENDENCIES);
const packagePath = require.resolve('playwright-core/package.json');
const packageInfo = JSON.parse(await readFile(packagePath, 'utf8'));
const evidence = {
  upstream: 'Ying-Kai-Liao/jev-browser',
  commit: 'b407745d1c670e6738118c5e11726916f02bfa5a',
  node: process.version,
  playwrightCore: packageInfo.version,
  files: tests.map(name => `test/${name}.test.mjs`),
  exitCode: code,
  summary: numbers,
  boundary: 'Unmodified upstream tests and sources, playwright import mapped to selected playwright-core; isolated browser; no live model requests.',
};
await writeFile(resolve(cache, 'upstream-tests.json'), JSON.stringify(evidence, null, 2));
process.exitCode = code || 0;
