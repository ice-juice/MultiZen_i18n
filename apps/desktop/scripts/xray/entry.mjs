/** All development and package scripts enter here; target and resources stay bound. */
import { spawn } from 'node:child_process';
import { cp, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DESKTOP_ROOT, PROJECT_ROOT, safePath, sha256, verifyDirectory } from './assets.mjs';
import { buildFailure, checkedCommand, nativeTarget, prepareRuntime } from './runtime-preparation.mjs';
import { executeBounded } from './build-support.mjs';
import { withNativeWorkspaceGuard } from './workspace-native.mjs';

export function entryOptions(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, strict: true, options: {
    target: { type: 'string' }, platform: { type: 'string' }, config: { type: 'string' }, output: { type: 'string' },
    publish: { type: 'string', default: 'never' }, offline: { type: 'boolean', default: false },
    dir: { type: 'boolean', default: false }, 'skip-build': { type: 'boolean', default: false }, prepackaged: { type: 'string' },
  } });
  if (positionals.length !== 1 || !['dev', 'preview', 'package', 'repackage'].includes(positionals[0]) || !values.target) throw buildFailure('XRAY_ARGUMENT_INVALID');
  if (!['never', 'always', 'onTag', 'onTagOrDraft'].includes(values.publish)) throw buildFailure('XRAY_ARGUMENT_INVALID');
  const command = positionals[0], target = nativeTarget(values.target, values.platform);
  if (['dev', 'preview'].includes(command) && (values.config || values.output || values.prepackaged || values.dir || values['skip-build'] || values.publish !== 'never')) throw buildFailure('XRAY_ARGUMENT_INVALID');
  if (command === 'repackage' && (target !== 'win32-x64' || !values.prepackaged || !values.config)) throw buildFailure('XRAY_ARGUMENT_INVALID');
  if (command !== 'repackage' && values.prepackaged) throw buildFailure('XRAY_ARGUMENT_INVALID');
  return { ...values, command, target };
}
async function runNode(script, args, env) {
  await new Promise((yes, no) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: DESKTOP_ROOT, env, stdio: 'inherit', windowsHide: true });
    const interrupt = signal => { child.kill(signal); };
    const onInt = () => interrupt('SIGINT'), onTerm = () => interrupt('SIGTERM');
    process.on('SIGINT', onInt); process.on('SIGTERM', onTerm);
    const cleanup = () => { process.off('SIGINT', onInt); process.off('SIGTERM', onTerm); };
    child.once('error', error => { cleanup(); no(error); });
    child.once('close', (code, signal) => { cleanup(); code === 0 ? yes() : no(Object.assign(buildFailure('XRAY_ENTRY_CHILD_FAILED'), { childExitCode: code, signal })); });
  });
}
async function stageApplication(runRoot) {
  const app = join(runRoot, 'app'), sourceModules = join(DESKTOP_ROOT, 'node_modules');
  const nativeFiles = await nativeWorkspaceSnapshot(process.platform === 'win32');
  await mkdir(app);
  const metadata = JSON.parse(await readFile(join(DESKTOP_ROOT, 'package.json'), 'utf8'));
  metadata.dependencies = Object.fromEntries(Object.entries(metadata.dependencies ?? {}).filter(([name]) => !name.startsWith('@multizen/')));
  delete metadata.devDependencies; delete metadata.scripts;
  await writeFile(join(app, 'package.json'), `${JSON.stringify(metadata, null, 2)}\n`, { flag: 'wx' });
  await cp(join(DESKTOP_ROOT, 'out'), join(app, 'out'), { recursive: true, errorOnExist: true, force: false });
  if (process.platform === 'win32') {
    const copied = await executeBounded(join(process.env.SystemRoot ?? 'C:/Windows', 'System32/robocopy.exe'),
      [sourceModules, join(app, 'node_modules'), '/E', '/XJ', '/MT:16', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/XD', '@multizen', '.bin', '.cache'],
      { timeout: 600000, maxOutputBytes: 256 * 1024 });
    await writeFile(join(runRoot, 'dependency-copy.json'), `${JSON.stringify({ tool: 'robocopy', exitCode: copied.code, timedOut: copied.timedOut, closeConfirmed: copied.closeConfirmed,
      scope: 'Copies only into this new isolated app; excludes junctions, workspace packages and command links' }, null, 2)}\n`, { flag: 'wx' });
    if (copied.timedOut || copied.overflow || !copied.closeConfirmed || copied.code === null || copied.code < 0 || copied.code >= 8) throw buildFailure('XRAY_DEPENDENCY_COPY_FAILED');
  } else await cp(sourceModules, join(app, 'node_modules'), { recursive: true, dereference: true, errorOnExist: true, force: false,
    filter: async source => {
      const parts = relative(sourceModules, source).split(sep);
      if (parts.some(part => ['@multizen', '.bin', '.cache'].includes(part))) return false;
      const stat = await lstat(source);
      if (stat.isSymbolicLink()) {
        const canonical = await realpath(source), suffix = relative(PROJECT_ROOT, canonical);
        if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith(`..${sep}`)) throw buildFailure('XRAY_DEPENDENCY_LINK_EXTERNAL');
      }
      return true;
    } });
  return { app, nativeFiles };
}
async function nativeWorkspaceSnapshot(rejectLinks = false) {
  const source = join(DESKTOP_ROOT, 'node_modules'), actual = [], pending = [source];
  while (pending.length) {
    const batch = pending.splice(0, 24);
    await Promise.all(batch.map(async directory => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (['@multizen', '.bin', '.cache'].includes(entry.name)) continue;
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) { if (rejectLinks) throw buildFailure('XRAY_DEPENDENCY_LINK_UNSUPPORTED'); continue; }
        if (entry.isDirectory()) pending.push(path);
        else if (entry.isFile() && entry.name.endsWith('.node')) actual.push({ path, sha256: sha256(await readFile(path)) });
      }
    }));
  }
  return actual;
}
export async function launchDevelopment({ command, prepared, environment, script = join(DESKTOP_ROOT, 'node_modules/electron-vite/bin/electron-vite.js') }) {
  if (!['dev', 'preview'].includes(command) || prepared.status !== 'VERIFIED_RUNTIME') throw buildFailure('XRAY_PACKAGE_PREPARATION_MISSING');
  const childEnvironment = { ...environment, MULTIZEN_XRAY_PREPARED_DIRECTORY: prepared.directory };
  await runNode(script, [command, ...(command === 'dev' ? ['--watch'] : [])], childEnvironment);
}
export async function runEntry(argv) {
  const options = entryOptions(argv), runId = `entry-${randomUUID()}`, runRoot = join(DESKTOP_ROOT, 'release/xray-staging', runId);
  const stage = join(runRoot, options.target);
  const env = { ...process.env, USE_HARD_LINKS: 'false', PATH: `${dirname(process.execPath)}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}` };
  delete env.MULTIZEN_XRAY_PREPARED_DIRECTORY;
  if (options.command === 'dev' || options.command === 'preview') {
    const prepared = await prepareRuntime({ target: options.target, stage, offline: options.offline });
    await launchDevelopment({ command: options.command, prepared, environment: env });
    return;
  }
  const builder = join(DESKTOP_ROOT, 'node_modules/electron-builder/cli.js');
  const platformFlag = options.target.startsWith('darwin-') ? '--mac' : options.target.startsWith('linux-') ? '--linux' : '--win';
  const archFlag = `--${options.target.split('-')[1]}`;
  const base = options.config ? resolve(options.config) : join(DESKTOP_ROOT, 'electron-builder.yml');
  await safePath(PROJECT_ROOT, base);
  if (options.command === 'repackage') {
    const application = resolve(options.prepackaged);
    await safePath(DESKTOP_ROOT, application); await verifyDirectory(join(application, 'resources/xray'), options.target);
    await runNode(builder, ['--config', base, platformFlag, archFlag, '--prepackaged', application, '--publish', options.publish], env);
    await verifyDirectory(join(application, 'resources/xray'), options.target);
    return;
  }
  const output = options.output ? resolve(options.output) : join(DESKTOP_ROOT, 'release/xray-packages', runId, options.target);
  const outputPart = relative(join(DESKTOP_ROOT, 'release'), output);
  if (!outputPart || isAbsolute(outputPart) || outputPart === '..' || outputPart.startsWith(`..${sep}`)) throw buildFailure('XRAY_PACKAGE_STAGING_REQUIRED');
  await safePath(DESKTOP_ROOT, output, { allowMissing: true });
  await mkdir(runRoot, { recursive: true, mode: 0o700 });
  const guarded = await withNativeWorkspaceGuard(PROJECT_ROOT, [runRoot, output], runRoot, async () => {
  if (!options['skip-build']) await runNode(join(DESKTOP_ROOT, 'node_modules/electron-vite/bin/electron-vite.js'), ['build'], env);
  const application = options['skip-build'] ? null : await stageApplication(runRoot);
  if (application) await runNode(join(DESKTOP_ROOT, 'scripts/xray/rebuild-stage.mjs'), ['--app', application.app, '--target', options.target, '--receipt', join(runRoot, 'native-rebuild.json')], env);
  const hook = join(DESKTOP_ROOT, 'scripts/xray/packaging-hooks.mjs');
  const config = join(runRoot, 'builder.json');
  await writeFile(config, `${JSON.stringify({ extends: base, npmRebuild: false, nodeGypRebuild: false, directories: { output, ...(application ? { app: application.app } : {}) }, beforePack: hook, afterPack: hook, afterSign: hook,
    ...(options.target.startsWith('darwin-') ? { mac: { sign: hook, identity: '-', hardenedRuntime: false, notarize: false } } : {}) }, null, 2)}\n`, { flag: 'wx' });
  Object.assign(env, { MULTIZEN_XRAY_BUILD_TARGET: options.target, MULTIZEN_XRAY_BUILD_RUN: runId, MULTIZEN_XRAY_PACKAGE_OUTPUT: output,
    MULTIZEN_XRAY_OFFLINE: options.offline ? '1' : '0' });
  await runNode(builder, ['--config', config, platformFlag, archFlag, ...(options.dir ? ['--dir'] : []), '--publish', options.publish], env);
  const receipt = JSON.parse(await readFile(join(stage, 'package-receipt.json'), 'utf8'));
  if (receipt.status !== 'VERIFIED_PACKAGE_RESOURCES' || receipt.platformKey !== options.target) throw buildFailure('XRAY_PACKAGE_VERIFICATION_MISSING');
  const actual = resolve(PROJECT_ROOT, receipt.resourceDirectory);
  await safePath(PROJECT_ROOT, actual); await verifyDirectory(actual, options.target);
  if (options.target.startsWith('darwin-')) await checkedCommand('/usr/bin/codesign', ['--verify', '--deep', '--strict', resolve(actual, '../../..')],
    { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, timeout: 30000 });
  return application;
  });
  const application = guarded.result;
  await writeFile(join(runRoot, 'entry-receipt.json'), `${JSON.stringify({ status: 'PASS_PACKAGE_ENTRY', target: options.target, isolatedApp: application ? relative(PROJECT_ROOT, application.app).split(sep).join('/') : 'caller-supplied-validated-stage',
    nativeRebuild: application ? 'native-rebuild.json' : 'caller-prepared', workspaceNativeGuard: 'workspace-native-guard.json', workspaceNativeFilesCompared: guarded.count, publish: options.publish }, null, 2)}\n`, { flag: 'wx' });
  console.log(JSON.stringify({ status: 'PASS_PACKAGE_RESOURCES', target: options.target, output: relative(PROJECT_ROOT, output).split(sep).join('/'),
    receipt: relative(PROJECT_ROOT, join(stage, 'package-receipt.json')).split(sep).join('/'), publish: options.publish,
    scope: 'Native packaged resources and signature verification; product runtime acceptance is separate' }));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runEntry(process.argv.slice(2)); }
  catch (error) { console.error(JSON.stringify({ status: 'FAIL', errorCode: error.errorCode ?? 'XRAY_ENTRY_FAILED', errorType: error.name, childExitCode: error.childExitCode })); process.exitCode = Number.isInteger(error.childExitCode) && error.childExitCode > 0 ? error.childExitCode : 1; }
}
