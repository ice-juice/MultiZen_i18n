/** Standard Electron rebuild with an explicit stage-only search boundary. */
import { createRequire } from 'node:module';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DESKTOP_ROOT, PROJECT_ROOT, safePath, sha256 } from './assets.mjs';
import { buildFailure, nativeTarget } from './runtime-preparation.mjs';

const require = createRequire(join(DESKTOP_ROOT, 'package.json'));
export async function discoverNativeModules(appDirectory) {
  const app = resolve(appDirectory), pending = [join(app, 'node_modules')], modules = [];
  while (pending.length) {
    const directory = pending.pop();
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      if (entry.name === '.bin') continue;
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw buildFailure('XRAY_DEPENDENCY_LINK_UNSUPPORTED');
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('@')) { pending.push(path); continue; }
      try {
        const binding = await lstat(join(path, 'binding.gyp'));
        if (!binding.isFile() || binding.isSymbolicLink()) throw buildFailure('XRAY_DEPENDENCY_LINK_UNSUPPORTED');
        const metadata = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'));
        if (typeof metadata.name !== 'string' || typeof metadata.version !== 'string') throw buildFailure('XRAY_NATIVE_MODULE_INVALID');
        modules.push({ name: metadata.name, version: metadata.version, onlyName: entry.name, path: relative(app, path).split(sep).join('/') });
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      try { const nested = await lstat(join(path, 'node_modules')); if (nested.isSymbolicLink()) throw buildFailure('XRAY_DEPENDENCY_LINK_UNSUPPORTED'); if (nested.isDirectory()) pending.push(join(path, 'node_modules')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  return modules;
}
export function isolatedRebuildOptions(appDirectory, target, onlyModules) {
  const app = resolve(appDirectory);
  return { buildPath: app, projectRootPath: app, electronVersion: '33.4.11', platform: target.split('-')[0], arch: target.split('-')[1],
    onlyModules: [...new Set(onlyModules)], mode: 'sequential', force: true, disablePreGypCopy: true, useCache: false,
    cachePath: join(dirname(app), 'electron-rebuild-cache'), buildFromSource: false };
}
async function main() {
  const { values } = parseArgs({ strict: true, options: { app: { type: 'string' }, target: { type: 'string' }, receipt: { type: 'string' } } });
  if (!values.app || !values.target || !values.receipt) throw buildFailure('XRAY_ARGUMENT_INVALID');
  const target = nativeTarget(values.target), app = resolve(values.app), receipt = resolve(values.receipt);
  await safePath(DESKTOP_ROOT, app); await safePath(PROJECT_ROOT, receipt, { allowMissing: true });
  if (!app.startsWith(join(DESKTOP_ROOT, 'release') + sep)) throw buildFailure('XRAY_PACKAGE_APP_NOT_ISOLATED');
  const metadata = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));
  if (Object.keys(metadata.dependencies ?? {}).some(name => name.startsWith('@multizen/'))) throw buildFailure('XRAY_WORKSPACE_LINKS_UNSAFE');
  const modules = await discoverNativeModules(app), events = [];
  const options = isolatedRebuildOptions(app, target, modules.map(module => module.onlyName));
  if (modules.length) {
    const { rebuild } = require('@electron/rebuild');
    const pending = rebuild(options);
    pending.lifecycle.on('module-found', name => { events.push({ event: 'module-found', name }); console.log(`Rebuilding isolated native module: ${name}`); });
    pending.lifecycle.on('module-done', name => events.push({ event: 'module-done', name }));
    await pending;
  }
  const files = [];
  for (const module of modules) {
    const root = join(app, module.path);
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) if (entry.isFile() && entry.name.endsWith('.node')) {
      const path = join(entry.parentPath ?? entry.path, entry.name);
      files.push({ file: relative(app, path).split(sep).join('/'), sha256: sha256(await readFile(path)) });
    }
  }
  const result = { schemaVersion: 1, status: 'PASS_ISOLATED_ELECTRON_REBUILD', target, electronVersion: '33.4.11', expectedAbi: require('node-abi').getAbi('33.4.11', 'electron'),
    rebuilderVersion: JSON.parse(await readFile(require.resolve('@electron/rebuild/package.json'), 'utf8')).version,
    buildPath: relative(PROJECT_ROOT, app).split(sep).join('/'), projectRootPath: relative(PROJECT_ROOT, app).split(sep).join('/'),
    onlyModules: options.onlyModules, modules, events, nativeFiles: files };
  await writeFile(receipt, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
  console.log(JSON.stringify({ status: result.status, target, modules: modules.length, nativeFiles: files.length }));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch (error) { console.error(JSON.stringify({ status: 'FAIL', errorCode: error.errorCode ?? 'XRAY_NATIVE_REBUILD_FAILED', errorType: error.name, message: String(error.message).replaceAll(PROJECT_ROOT, '<project>').slice(0, 1500) })); process.exitCode = 1; }
}
