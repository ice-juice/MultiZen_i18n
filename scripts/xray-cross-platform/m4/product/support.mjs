/** Read-only candidate inspection and task-owned test state. No user profiles. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile, readdir, realpath, lstat, readlink, mkdir, cp } from 'node:fs/promises';
import { dirname, resolve, join, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { performance } from 'node:perf_hooks';

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
export const desktopRoot = join(projectRoot, 'apps/desktop');
export const taskRoot = join(projectRoot, 'scripts/xray-cross-platform');
const fail = code => Object.assign(new Error(code), { errorCode: code });
export function inside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}
export async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
export async function ordinaryFile(path) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw fail('PRODUCT_FILE_INVALID');
  return await realpath(path);
}
export async function runtimeVerifier(stage) {
  const { build } = await import(pathToFileURL(join(desktopRoot, 'node_modules/esbuild/lib/main.js')));
  const output = join(stage, 'runtime-verifier.cjs');
  await build({ entryPoints: [join(desktopRoot, 'src/main/xray/XrayAssetVerifier.ts')], bundle: true,
    platform: 'node', format: 'cjs', outfile: output, logLevel: 'warning' });
  return (await import(pathToFileURL(output))).verifyXrayAssets;
}
export async function inspectRuntime(directory, stage) {
  const canonical = await realpath(directory), verify = await runtimeVerifier(stage);
  const assets = await verify(canonical);
  if (assets.manifestSchemaVersion !== 2 || assets.platformKey !== process.platform + '-' + process.arch) throw fail('PRODUCT_SCHEMA2_NATIVE_REQUIRED');
  return { directory: canonical, assets, manifestSha256: await hashFile(join(canonical, 'manifest.runtime.json')) };
}
export async function readProcessObservation(execute, hostPath, argv, pid, timeoutMs) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) throw fail('PRODUCT_ROLE_INSPECTION_BUDGET_INVALID');
  const began = performance.now();
  let result;
  try { result = await execute(hostPath, argv, { timeout: timeoutMs, maxBuffer: 4096, windowsHide: true }); }
  catch (error) {
    throw Object.assign(fail('PRODUCT_ROLE_INSPECTION_FAILED'), { processInspection: {
      pid, timeoutMs, elapsedMs: Math.round(performance.now() - began), killed: error.killed === true,
      signal: typeof error.signal === 'string' && /^SIG[A-Z0-9]+$/.test(error.signal) ? error.signal : null,
      exitCode: Number.isInteger(error.code) ? error.code : null,
      stdoutBytes: Buffer.byteLength(error.stdout ?? ''), stderrBytes: Buffer.byteLength(error.stderr ?? ''),
    } });
  }
  if (performance.now() - began >= timeoutMs) throw fail('PRODUCT_ROLE_INSPECTION_DEADLINE');
  const observation = JSON.parse(result.stdout);
  if (observation.pid !== pid || !['same-running', 'same-stopped', 'missing', 'different', 'unknown'].includes(observation.status)) throw fail('PRODUCT_ROLE_OBSERVATION_INVALID');
  return observation;
}
export async function inspectProcess(assets, pid, start = '1', timeoutMs = 5000) {
  if (!Number.isInteger(pid) || pid <= 1) throw fail('PRODUCT_ROLE_PID_INVALID');
  const argv = assets.platformKey.startsWith('win32-') ? ['--inspect', String(pid), start] : ['inspect', '--pid', String(pid), '--start', start];
  return readProcessObservation(promisify(execFile), assets.hostPath, argv, pid, timeoutMs);
}
export async function captureProductCores(assets, states) {
  const records = [];
  for (const state of states.filter(value => value.pid && value.port)) {
    // Bootstrap a read-only observation from this product's reported child PID;
    // the returned actual start identity is saved for all later observations.
    const actual = await inspectProcess(assets, state.pid);
    if (!actual.start || !['same-running', 'different'].includes(actual.status)) throw fail('PRODUCT_ROLE_IDENTITY_UNOBSERVABLE');
    records.push({ pid: state.pid, start: actual.start, port: state.port, generation: state.generation });
  }
  return records;
}
export async function captureApplicationProcesses(application, candidate) {
  const parent = application.process().pid;
  if (!Number.isInteger(parent) || parent <= 1) throw fail('PRODUCT_APPLICATION_PID_INVALID');
  const first = await inspectProcess(candidate.runtime.assets, parent);
  if (!first.start || !['same-running', 'different'].includes(first.status)) throw fail('PRODUCT_APPLICATION_IDENTITY_UNOBSERVABLE');
  const records = [{ kind: process.platform === 'win32' ? 'launch-wrapper' : 'product-main', pid: parent, start: first.start }];
  if (process.platform === 'win32') {
    // Playwright launches Windows Electron through its own cmd.exe. Query only
    // that saved wrapper's immediate children; never enumerate by app name.
    const script = `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${parent}' | Select-Object ProcessId,ExecutablePath | ConvertTo-Json -Compress`;
    const result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 4000, maxBuffer: 8192, windowsHide: true });
    const rows = result.stdout.trim() ? JSON.parse(result.stdout) : [];
    for (const item of Array.isArray(rows) ? rows : [rows]) {
      if (!item.ExecutablePath || (await realpath(item.ExecutablePath)).toLowerCase() !== candidate.executable.toLowerCase()) continue;
      const observed = await inspectProcess(candidate.runtime.assets, item.ProcessId);
      if (!observed.start || !['same-running', 'different'].includes(observed.status)) throw fail('PRODUCT_APPLICATION_IDENTITY_UNOBSERVABLE');
      records.push({ kind: 'product-main', pid: item.ProcessId, start: observed.start });
    }
    if (!records.some(value => value.kind === 'product-main')) {
      // Some Playwright versions return the actual executable child directly.
      const spawnfile = application.process().spawnfile;
      if (spawnfile && (await realpath(spawnfile)).toLowerCase() === candidate.executable.toLowerCase()) records[0].kind = 'product-main';
      else throw fail('PRODUCT_APPLICATION_MAIN_UNOBSERVABLE');
    }
  }
  return records;
}
// ChildProcess retains the actual spawn vector even when the running process
// later rewrites /proc/cmdline. These two probes are independent of /proc.
export const linuxForbiddenElectronSwitches = Object.freeze([
  'no-sandbox', 'disable-setuid-sandbox', 'disable-seccomp-filter-sandbox',
  'disable-namespace-sandbox', 'disable-gpu-sandbox', 'no-zygote-sandbox',
]);
const portableLaunchText = value => value.replaceAll(projectRoot, '<repo>').replaceAll(projectRoot.split(sep).join('/'), '<repo>');
const launchDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export async function captureLinuxElectronLaunch(application, actors, { timeoutMs = 5000 } = {}) {
  const record = { schemaVersion: 1, status: 'OBSERVED_LINUX_ELECTRON_LAUNCH',
    scope: 'Original ChildProcess spawnargs and independent Electron CommandLine; no UI renderer sandbox claim',
    actor: actors.find(actor => actor.kind === 'product-main') ?? null,
    spawn: { source: 'ChildProcess.spawnargs', status: 'FAIL' },
    commandLine: { source: 'Electron.app.commandLine.hasSwitch', status: 'FAIL' } };
  try {
    const child = application.process(), args = child.spawnargs;
    if (!Array.isArray(args) || args.length < 3 || args.length > 256
        || args.some(arg => typeof arg !== 'string' || arg.length > 8192 || arg.includes('\0'))) throw fail('LINUX_SPAWN_ARGS_INVALID');
    const raw = JSON.stringify(args);
    if (Buffer.byteLength(raw) > 65536) throw fail('LINUX_SPAWN_ARGS_TOO_LARGE');
    const portable = args.map(portableLaunchText);
    record.spawn = { ...record.spawn, status: 'OBSERVED', pid: child.pid, complete: true,
      args: portable, sha256: launchDigest(portable), originalSha256: launchDigest(args), originalBytes: Buffer.byteLength(raw) };
  } catch (error) { record.spawn.errorCode = error.errorCode ?? 'LINUX_SPAWN_ARGS_UNOBSERVABLE'; }
  let timer;
  try {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) throw fail('LINUX_COMMAND_LINE_TIMEOUT_INVALID');
    const observation = await Promise.race([
      application.evaluate(({ app }, switches) => ({ pid: process.pid, platform: process.platform, executable: process.execPath,
        switches: Object.fromEntries(switches.map(name => [name, app.commandLine.hasSwitch(name)])) }), [...linuxForbiddenElectronSwitches]),
      new Promise((_, reject) => { timer = setTimeout(() => reject(fail('LINUX_COMMAND_LINE_TIMEOUT')), timeoutMs); }),
    ]);
    if (!observation || typeof observation.executable !== 'string' || observation.executable.length > 8192) throw fail('LINUX_COMMAND_LINE_INVALID');
    record.commandLine = { ...record.commandLine, status: 'OBSERVED', ...observation, executable: portableLaunchText(observation.executable), timeoutMs };
  } catch (error) { record.commandLine.errorCode = error.errorCode ?? 'LINUX_COMMAND_LINE_UNOBSERVABLE'; }
  finally { clearTimeout(timer); }
  return record;
}
export function assertLinuxElectronLaunch(record) {
  try {
    const { actor, spawn, commandLine } = record;
    if (!actor || actor.kind !== 'product-main' || !Number.isInteger(actor.pid) || actor.pid <= 1
        || !/^[1-9][0-9]*$/.test(actor.start)) throw fail('LINUX_LAUNCH_ACTOR_UNOBSERVABLE');
    if (spawn.source !== 'ChildProcess.spawnargs' || spawn.status !== 'OBSERVED' || spawn.complete !== true
        || spawn.pid !== actor.pid || !Array.isArray(spawn.args) || spawn.args.length < 3 || spawn.args.length > 256
        || spawn.args.some(arg => typeof arg !== 'string' || arg.length > 8192 || arg.includes('\0'))
        || spawn.sha256 !== launchDigest(spawn.args) || !/^[a-f0-9]{64}$/.test(spawn.originalSha256)
        || !Number.isInteger(spawn.originalBytes) || spawn.originalBytes < 1 || spawn.originalBytes > 65536) throw fail('LINUX_SPAWN_ARGS_UNOBSERVABLE');
    const flags = spawn.args.slice(1).map(arg => arg.split('=', 1)[0].replace(/^--?/, ''));
    if (!flags.includes('inspect') || !flags.includes('remote-debugging-port')) throw fail('LINUX_SPAWN_ARGS_INCOMPLETE');
    if (flags.some(flag => linuxForbiddenElectronSwitches.includes(flag))) throw fail('LINUX_SPAWN_SANDBOX_DISABLED');
    if (commandLine.source !== 'Electron.app.commandLine.hasSwitch' || commandLine.status !== 'OBSERVED'
        || commandLine.pid !== actor.pid || commandLine.platform !== 'linux'
        || !commandLine.executable || !commandLine.switches
        || Object.keys(commandLine.switches).length !== linuxForbiddenElectronSwitches.length
        || !linuxForbiddenElectronSwitches.every(name => commandLine.switches[name] === false)) throw fail('LINUX_COMMAND_LINE_UNOBSERVABLE_OR_DISABLED');
    record.status = 'PASS_LINUX_ELECTRON_LAUNCH';
    return record;
  } catch (error) { record.status = 'FAIL_LINUX_ELECTRON_LAUNCH'; record.errorCode = error.errorCode ?? 'LINUX_ELECTRON_LAUNCH_INVALID'; throw error; }
}
export async function waitApplicationProcessesStopped(assets, records) {
  const started = performance.now(), deadline = started + 5000;
  let observations = [];
  while (performance.now() < deadline) {
    observations = await Promise.all(records.map(async record => ({ ...record, observation: await inspectProcess(assets, record.pid, record.start, Math.max(1, Math.floor(deadline - performance.now()))) })));
    if (performance.now() >= deadline) break;
    if (observations.every(value => ['missing', 'different', 'same-stopped'].includes(value.observation.status)))
      return { confirmed: true, elapsedMs: Math.round(performance.now() - started), roles: observations };
    await new Promise(yes => setTimeout(yes, 20));
  }
  throw Object.assign(fail('PRODUCT_APPLICATION_CLEANUP_UNCONFIRMED'), { observations });
}
export async function terminateApplicationProcesses(assets, records) {
  for (const record of [...records].sort((a, b) => (a.kind === 'product-main' ? -1 : 1) - (b.kind === 'product-main' ? -1 : 1))) {
    const observed = await inspectProcess(assets, record.pid, record.start);
    if (observed.status === 'same-running') process.kill(record.pid, 'SIGKILL');
    else if (observed.status === 'unknown') throw fail('PRODUCT_APPLICATION_IDENTITY_UNOBSERVABLE');
  }
  return await waitApplicationProcessesStopped(assets, records);
}
async function bindable(port) {
  return await new Promise(yes => {
    const server = createServer();
    server.once('error', () => yes(false));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(error => yes(!error)));
  });
}
export async function waitProductCoresStopped(assets, records) {
  const started = performance.now(), deadline = started + 5000;
  let observed = [];
  while (performance.now() < deadline) {
    observed = await Promise.all(records.map(async record => ({ ...record,
      observation: await inspectProcess(assets, record.pid, record.start, Math.max(1, Math.floor(deadline - performance.now()))), portBindable: record.port ? await bindable(record.port) : null })));
    if (performance.now() >= deadline) break;
    if (observed.every(record => ['same-stopped', 'missing', 'different'].includes(record.observation.status) && (!record.port || record.portBindable)))
      return { confirmed: true, elapsedMs: Math.round(performance.now() - started), roles: observed };
    await new Promise(yes => setTimeout(yes, 20));
  }
  throw Object.assign(fail('PRODUCT_CORE_CLEANUP_UNCONFIRMED'), { observation: observed });
}
export async function inspectProduct(input, stage) {
  let executable = await realpath(resolve(input)), resources, bundle;
  const stat = await lstat(executable);
  if (stat.isDirectory() && executable.endsWith('.app')) {
    if (process.platform !== 'darwin') throw fail('PRODUCT_NATIVE_PLATFORM_REQUIRED');
    bundle = executable;
    const result = await promisify(execFile)('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleExecutable', join(bundle, 'Contents/Info.plist')], { timeout: 2000, maxBuffer: 4096 });
    const name = result.stdout.trim();
    if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') throw fail('PRODUCT_BUNDLE_EXECUTABLE_INVALID');
    executable = await ordinaryFile(join(bundle, 'Contents/MacOS', name));
    resources = join(bundle, 'Contents/Resources');
  } else {
    executable = await ordinaryFile(executable);
    if (process.platform === 'darwin') {
      if (dirname(executable).split(sep).at(-1) !== 'MacOS') throw fail('PRODUCT_MAC_BUNDLE_REQUIRED');
      bundle = resolve(dirname(executable), '../..');
      if (!bundle.endsWith('.app')) throw fail('PRODUCT_MAC_BUNDLE_REQUIRED');
      resources = join(bundle, 'Contents/Resources');
    } else {
      if (/\.AppImage$/i.test(executable)) throw fail('PRODUCT_UNPACKED_EXECUTABLE_REQUIRED');
      resources = join(dirname(executable), 'resources');
    }
  }
  resources = await realpath(resources);
  const asar = await ordinaryFile(join(resources, 'app.asar'));
  const runtime = await inspectRuntime(join(resources, 'xray'), stage);
  return { executable, resources, bundle, runtime,
    evidence: { platformKey: runtime.assets.platformKey, executableSha256: await hashFile(executable), appAsarSha256: await hashFile(asar),
      runtimeManifestSha256: runtime.manifestSha256, coreSha256: runtime.assets.coreSha256, hostSha256: runtime.assets.hostSha256,
      runtimeVersion: runtime.assets.version, entryProtocol: runtime.assets.entryProtocol,
      hostProtocolVersion: runtime.assets.hostProtocolVersion, scope: 'Actual unpacked product files; installation is separate' } };
}

const engineParts = ['chromium/cloakbrowser', 'camoufox'];
async function ownedCacheRoot(input) {
  const path = resolve(input), stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail('ENGINE_CACHE_DIRECTORY_INVALID');
  const canonical = await realpath(path);
  if (!inside(taskRoot, canonical) && !inside(join(desktopRoot, 'release/network-acceptance'), canonical)) throw fail('ENGINE_CACHE_NOT_OWNED_BY_TASK');
  return canonical;
}
export async function engineInventory(directory) {
  const records = [];
  async function visit(path, root) {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = join(path, entry.name), name = relative(directory, child).split(sep).join('/');
      if (entry.isSymbolicLink()) {
        if (!inside(root, await realpath(child))) throw fail('ENGINE_CACHE_LINK_ESCAPES');
        const target = await readlink(child);
        if (isAbsolute(target)) throw fail('ENGINE_CACHE_ABSOLUTE_LINK');
        records.push({ path: name, type: 'link', target });
      } else if (entry.isDirectory()) await visit(child, root);
      else if (entry.isFile()) records.push({ path: name, type: 'file', sha256: await hashFile(child) });
      else throw fail('ENGINE_CACHE_ENTRY_INVALID');
    }
  }
  for (const part of engineParts) {
    const path = join(directory, part), stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail('ENGINE_CACHE_ENGINE_DIRECTORY_INVALID');
    await visit(path, await realpath(path));
  }
  return records;
}
export async function sealOwnedEngineCache(directory, provenance) {
  const canonical = await ownedCacheRoot(directory);
  if (!provenance || typeof provenance !== 'object' || provenance.verified !== true || !provenance.source) throw fail('ENGINE_CACHE_PROVENANCE_REQUIRED');
  const files = await engineInventory(canonical);
  const record = { schemaVersion: 1, task: 'xray-cross-platform', platformKey: process.platform + '-' + process.arch,
    verification: 'owned-file-inventory-sha256', provenance, files };
  await writeFile(join(canonical, 'engine-cache.json'), JSON.stringify(record, null, 2) + '\n');
  return record;
}
export async function copyVerifiedEngines(source, destination) {
  const canonical = await ownedCacheRoot(source);
  const receipt = JSON.parse(await readFile(join(canonical, 'engine-cache.json'), 'utf8'));
  if (receipt.schemaVersion !== 1 || receipt.task !== 'xray-cross-platform' || receipt.platformKey !== process.platform + '-' + process.arch
    || receipt.provenance?.verified !== true || !Array.isArray(receipt.files) || !receipt.files.length) throw fail('ENGINE_CACHE_RECEIPT_INVALID');
  const observed = await engineInventory(canonical);
  if (JSON.stringify(observed) !== JSON.stringify(receipt.files)) throw fail('ENGINE_CACHE_INTEGRITY_FAILED');
  for (const part of engineParts) {
    await mkdir(dirname(join(destination, part)), { recursive: true });
    await cp(join(canonical, part), join(destination, part), { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
  }
  if (JSON.stringify(await engineInventory(destination)) !== JSON.stringify(receipt.files)) throw fail('ENGINE_COPY_INTEGRITY_FAILED');
  return { sourceReceiptSha256: await hashFile(join(canonical, 'engine-cache.json')), verifiedEntries: observed.length,
    verification: receipt.verification, provenance: receipt.provenance };
}
export async function firefoxPolicyDirectory(data) {
  const base = join(data, 'camoufox');
  if (process.platform !== 'darwin') return join(base, 'distribution');
  const bundles = (await readdir(base, { withFileTypes: true })).filter(entry => entry.isDirectory() && entry.name.endsWith('.app'));
  if (bundles.length !== 1) throw fail('CAMOUFOX_BUNDLE_AMBIGUOUS');
  return join(base, bundles[0].name, 'Contents/Resources/distribution');
}
