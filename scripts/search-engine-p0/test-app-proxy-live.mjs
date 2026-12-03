import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..'), desktop = join(repo, 'apps/desktop');
const require = createRequire(join(desktop, 'package.json'));
const owned = await mkdtemp(join(desktop, '.app-proxy-probe-run-'));
const childPath = relative(desktop, owned);
if (isAbsolute(childPath) || childPath.startsWith(`..${sep}`) || !childPath.startsWith('.app-proxy-probe-run-')) throw Error('Unsafe probe directory');
const evidence = join(repo, 'docs/audit/evidence/search-user-fix-proxy', `electron-${new Date().toISOString().replaceAll(/[^0-9TZ]/g, '')}`);
await mkdir(evidence, { recursive: true });
const sourceFiles = ['apps/desktop/src/main/AppNetwork.ts', 'apps/desktop/src/shared/appNetwork.ts', 'apps/desktop/tests/app-proxy-live.electron.ts'];
const digest = async file => createHash('sha256').update(await readFile(join(repo, file))).digest('hex');
const hashes = Object.fromEntries(await Promise.all(sourceFiles.map(async file => [file, await digest(file)])));
try {
  const entry = join(owned, 'main.cjs'), output = join(evidence, 'report.json'), data = join(owned, 'data'); await mkdir(data);
  await require('esbuild').build({ entryPoints: [join(desktop, 'tests/app-proxy-live.electron.ts')], outfile: entry, bundle: true,
    platform: 'node', format: 'cjs', target: 'node20', packages: 'external',
    alias: { '@multizen/types': join(repo, 'packages/types/src/index.ts'), '@multizen/settings-store': join(repo, 'packages/settings-store/src/index.ts') }, logLevel: 'warning' });
  const env = { ...process.env, MULTIZEN_APP_PROXY_PROBE_DATA: data, MULTIZEN_APP_PROXY_PROBE_REPORT: output };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), [entry], { cwd: desktop, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; child.stdout.on('data', data => { logs += data.toString(); }); child.stderr.on('data', data => { logs += data.toString(); });
  const timer = setTimeout(() => child.kill(), 90000);
  const code = await new Promise((yes, no) => { child.once('exit', yes); child.once('error', no); }); clearTimeout(timer);
  await writeFile(join(evidence, 'electron.log'), logs);
  const report = JSON.parse(await readFile(output, 'utf8'));
  const after = Object.fromEntries(await Promise.all(sourceFiles.map(async file => [file, await digest(file)])));
  report.sourceHashes = hashes; report.sourceUnchanged = sourceFiles.every(file => hashes[file] === after[file]);
  await writeFile(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ result: report.result, checks: report.checks.length, response: report.response, failure: report.failure, sourceUnchanged: report.sourceUnchanged, report: relative(repo, output).replaceAll('\\', '/') }));
  if (code !== 0 || report.result !== 'PASS' || !report.sourceUnchanged) process.exitCode = 1;
} finally {
  await rm(owned, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
