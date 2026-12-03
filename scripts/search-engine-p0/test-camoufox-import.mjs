import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const desktop = join(root, 'apps/desktop'), require = createRequire(join(desktop, 'package.json'));
const arg = name => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
if (!arg('--camoufox-root') || !arg('--source-profile')) throw Error('Pass --camoufox-root and --source-profile, both exact task-owned fixture paths');
const originalRoot = resolve(arg('--camoufox-root')), sourceProfile = resolve(arg('--source-profile'));
const runtime = join(desktop, '.search-rebuild-tests');
await mkdir(runtime, { recursive: true }); await writeFile(join(runtime, '.gitignore'), '*\n');
const data = await mkdtemp(join(runtime, 'run-')), entry = join(data, 'host.mjs'), config = join(data, 'config.json');
const sourceHashes = {};
await require('esbuild').build({
  entryPoints: [join(desktop, 'tests/search-camoufox-import.electron.ts')], outfile: entry,
  bundle: true, platform: 'node', format: 'esm', target: 'node20', packages: 'external',
  alias: {
    '@multizen/types': join(root, 'packages/types/src/index.ts'),
    '@multizen/profile-manager': join(root, 'packages/profile-manager/src/index.ts'),
    '@multizen/cdp-driver': join(root, 'packages/cdp-driver/src/index.ts'),
    '@multizen/browser-automation/execution': join(root, 'packages/browser-automation/src/execution/index.ts'),
    '@multizen/settings-store': join(root, 'packages/settings-store/src/index.ts'),
  },
  plugins: [{ name: 'source-evidence', setup(build) {
    build.onLoad({ filter: /\.tsx?$/ }, async ({ path }) => {
      const contents = await readFile(path, 'utf8');
      sourceHashes[path.slice(root.length + 1).replaceAll('\\', '/')] = createHash('sha256').update(contents).digest('hex');
      return { contents, loader: path.endsWith('.tsx') ? 'tsx' : 'ts' };
    });
  } }], logLevel: 'warning',
});
async function hashes(directory, prefix = '') {
  const result = {};
  for (const entry of (await readdir(join(directory, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const file = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(result, await hashes(directory, file));
    else if (entry.isFile()) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(join(directory, file), { highWaterMark: 4 * 1024 * 1024 })) hash.update(chunk);
      result[file] = hash.digest('hex');
    } else throw Error(`Fixture contains unsupported entry: ${file}`);
  }
  return result;
}
console.log('STAGE capture complete original engine and source-profile baselines');
const baseline = { original: await hashes(originalRoot), profile: await hashes(sourceProfile) };
await writeFile(join(data, 'source-baseline.json'), JSON.stringify(baseline, null, 2));
await writeFile(config, JSON.stringify({ data, originalRoot, sourceProfile, candidatesRoot: join(data, 'candidates') }));
const env = { ...process.env, MULTIZEN_SEARCH_IMPORT_CONFIG: config, CAMOUFOX_INSTALL_DIR: originalRoot, MULTIZEN_SEARCH_DIAGNOSTICS: '1' };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(require('electron'), [entry], { cwd: desktop, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
const clean = text => text.split(root).join('<project>').split(process.env.USERPROFILE ?? '__missing__').join('<user>');
let output = '';
child.stdout.on('data', chunk => { const text = clean(chunk.toString()); output += text; process.stdout.write(text); });
child.stderr.on('data', chunk => { const text = clean(chunk.toString()); output += text; if (/Error|error|App threw/.test(text)) process.stderr.write(text.slice(0, 2000)); });
const timeout = setTimeout(() => child.kill(), 900000);
const code = await new Promise((yes, no) => { child.once('exit', yes); child.once('error', no); });
clearTimeout(timeout);
await writeFile(join(data, 'host.log'), output);
const report = JSON.parse(await readFile(join(data, 'report.json'), 'utf8'));
report.sourceHashes = sourceHashes;
report.sourceUnchangedDuringRun = (await Promise.all(Object.entries(sourceHashes).map(async ([file, hash]) => createHash('sha256').update(await readFile(join(root, file))).digest('hex') === hash))).every(Boolean);
report.originalEngineUnchanged = JSON.stringify(baseline.original) === JSON.stringify(await hashes(originalRoot));
report.sourceProfileUnchanged = JSON.stringify(baseline.profile) === JSON.stringify(await hashes(sourceProfile));
report.originalEngineFiles = Object.keys(baseline.original).length;
report.runtimeDirectory = data.slice(root.length + 1).replaceAll('\\', '/');
const finalPath = join(root, 'scripts/search-engine-p0/camoufox-import-report.json');
await writeFile(finalPath, clean(JSON.stringify(report, null, 2)) + '\n');
console.log(JSON.stringify({ report: finalPath, result: report.result, checks: report.checks.length, failures: report.failures, sourceUnchangedDuringRun: report.sourceUnchangedDuringRun, originalEngineUnchanged: report.originalEngineUnchanged, sourceProfileUnchanged: report.sourceProfileUnchanged }, null, 2));
process.exitCode = code || (report.result === 'PASS' && report.sourceUnchangedDuringRun && report.originalEngineUnchanged && report.sourceProfileUnchanged ? 0 : 1);
