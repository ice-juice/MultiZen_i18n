import { build } from 'esbuild';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
// Keep the bundle under the workspace for external npm module resolution.
const owned = await mkdtemp(join(root, '.proxy-test-'));
const childPath = relative(root, owned);
if (isAbsolute(childPath) || childPath.startsWith(`..${sep}`) || !childPath.startsWith('.proxy-test-')) throw new Error('Unsafe test workspace');
try {
  const data = join(owned, 'data');
  await mkdir(data);
  const entry = join(owned, 'main.cjs');
  await build({ entryPoints: [join(root, 'scripts/fixtures/app-proxy-electron.ts')], outfile: entry, bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'electron-updater', 'extract-zip'], logLevel: 'warning' });
  const env = { ...process.env, MULTIZEN_PROXY_TEST_DATA: data };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), [entry], { cwd: root, env, windowsHide: true, stdio: 'inherit' });
  const timer = setTimeout(() => child.kill(), 60000);
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve); });
  clearTimeout(timer);
  if (code !== 0) throw new Error(`Electron proxy acceptance failed (${code})`);
} finally {
  // Only this run's verified, isolated workspace is removed.
  await rm(owned, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
