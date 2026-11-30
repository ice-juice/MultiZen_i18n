import { build } from 'esbuild';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const owned = await mkdtemp(join(root, '.network-store-test-'));
const rel = relative(root, owned);
if (isAbsolute(rel) || rel.startsWith(`..${sep}`) || !rel.startsWith('.network-store-test-')) throw new Error('Unsafe test path');
try {
  const data = join(owned, 'data');
  await mkdir(data);
  const entry = join(owned, 'main.cjs');
  const fixture=process.argv.includes('--xray-network')?'xray-network-electron.ts':'network-store-electron.ts';
  await build({ entryPoints: [join(root, 'scripts/fixtures',fixture)], outfile: entry, bundle: true, platform: 'node', format: 'cjs', define:{'import.meta.url':JSON.stringify(pathToFileURL(join(root,'tests/fixtures/networkServers.ts')).href)},external: ['electron', 'better-sqlite3','electron-updater','extract-zip','camoufox-js','camoufox-js/*'], logLevel: 'warning' });
  const env = { ...process.env, MULTIZEN_NETWORK_STORE_TEST_DATA: data };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), [entry], { cwd: root, env, windowsHide: true, stdio: 'inherit' });
  const timer = setTimeout(() => child.kill(), 60000);
  let code;
  try { code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); }); }
  finally { clearTimeout(timer); }
  if (code !== 0) throw new Error(`Network store acceptance failed (${code})`);
} finally {
  await rm(owned, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
