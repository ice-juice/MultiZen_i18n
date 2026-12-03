import { spawnSync } from 'node:child_process';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { targetContract } from '../../src/shared/xray/asset-contract.mjs';
import { DESKTOP_ROOT, PROJECT_ROOT, readRegularFile, safePath, sha256, verifyDirectory } from './assets.mjs';
import { buildFailure, checkedCommand, nativeTarget, prepareRuntime, runtimeManifest, signXrayInner } from './runtime-preparation.mjs';

const states = new Map();
const archName = value => ({ 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' }[value]);
export function contextTarget(context) {
  const target = `${context.electronPlatformName}-${archName(context.arch)}`;
  targetContract(target);
  if (process.env.MULTIZEN_XRAY_BUILD_TARGET !== target) throw buildFailure('XRAY_BUILD_TARGET_MISMATCH');
  nativeTarget(target); return target;
}
export function selectResources(existing, prepared, target) {
  const contract = targetContract(target);
  if (existing != null && !Array.isArray(existing)) throw buildFailure('XRAY_PACKAGE_RESOURCE_CONFIG_INVALID');
  const retained = (existing ?? []).filter(entry => {
    if (typeof entry === 'string') {
      if (/(?:^|[\\/])xray(?:[\\/]|$)/i.test(entry)) throw buildFailure('XRAY_PACKAGE_RESOURCE_CONFIG_INVALID');
      return true;
    }
    if (!entry || typeof entry !== 'object') throw buildFailure('XRAY_PACKAGE_RESOURCE_CONFIG_INVALID');
    const to = String(entry.to ?? '').replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');
    if (to === 'xray') return false;
    if (to.startsWith('xray/') || /(?:^|[\\/])xray(?:[\\/]|$)/i.test(String(entry.from ?? ''))) throw buildFailure('XRAY_PACKAGE_RESOURCE_CONFIG_INVALID');
    return true;
  });
  return [...retained, { from: prepared, to: 'xray', filter: [contract.coreFile, contract.hostFile, 'manifest.runtime.json', 'LICENSE', 'NOTICE.txt'] }];
}
function resources(context) {
  return context.electronPlatformName === 'darwin'
    ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents/Resources/xray')
    : join(context.appOutDir, 'resources/xray');
}
function stateFor(directory) {
  const state = states.get(resolve(directory));
  if (!state) throw buildFailure('XRAY_PACKAGE_PREPARATION_MISSING');
  return state;
}
async function report(state, status) {
  const value = { schemaVersion: 1, status, platformKey: state.target, sourceCommit: state.prepared.sourceCommit,
    sourceManifestSha256: state.prepared.sourceManifestSha256, resourceDirectory: relative(PROJECT_ROOT, state.actual).split(sep).join('/'),
    signingMode: state.target.startsWith('darwin-') ? 'ad-hoc' : 'none', finishedAtUtc: new Date().toISOString(),
    ...(status === 'VERIFIED_PACKAGE_RESOURCES' ? { runtime: await runtimeManifest(state.actual) } : {}) };
  await writeFile(join(state.stage, 'package-receipt.json'), `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}
export async function assertIsolatedApplication(appDirectory) {
  const app = resolve(appDirectory), suffix = relative(join(DESKTOP_ROOT, 'release'), app);
  if (!suffix || suffix === '..' || suffix.startsWith(`..${sep}`) || resolve(DESKTOP_ROOT, 'release', suffix) !== app) throw buildFailure('XRAY_PACKAGE_APP_NOT_ISOLATED');
  await safePath(DESKTOP_ROOT, app);
  const metadata = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));
  if (Object.keys(metadata.dependencies ?? {}).some(name => name.startsWith('@multizen/'))) throw buildFailure('XRAY_WORKSPACE_LINKS_UNSAFE');
  try { if ((await readdir(join(app, 'node_modules/@multizen'))).length) throw buildFailure('XRAY_WORKSPACE_LINKS_UNSAFE'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
export async function beforePack(context) {
  const target = contextTarget(context), run = process.env.MULTIZEN_XRAY_BUILD_RUN;
  if (!run || !/^[A-Za-z0-9_-]{1,128}$/.test(run)) throw buildFailure('XRAY_PACKAGE_STAGING_REQUIRED');
  const appDirectory = context.packager.info?.appDir;
  if (typeof appDirectory !== 'string') throw buildFailure('XRAY_PACKAGE_APP_NOT_ISOLATED');
  await assertIsolatedApplication(appDirectory);
  const output = resolve(context.appOutDir), declaredOutput = process.env.MULTIZEN_XRAY_PACKAGE_OUTPUT;
  if (!declaredOutput || !output.startsWith(resolve(declaredOutput) + sep)) throw buildFailure('XRAY_PACKAGE_STAGING_REQUIRED');
  await safePath(DESKTOP_ROOT, output, { allowMissing: true });
  try { await lstat(output); throw buildFailure('XRAY_PACKAGE_OUTPUT_EXISTS'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const stage = join(DESKTOP_ROOT, 'release/xray-staging', run, target);
  const prepared = await prepareRuntime({ target, stage, purpose: 'package', offline: process.env.MULTIZEN_XRAY_OFFLINE === '1' });
  context.packager.config.extraResources = selectResources(context.packager.config.extraResources, prepared.directory, target);
  const state = { ...prepared, actual: resources(context), outerCallbackCount: 0, signed: false };
  states.set(resolve(state.actual), state);
}
export async function afterPack(context) {
  const state = stateFor(resources(context));
  if (contextTarget(context) !== state.target) throw buildFailure('XRAY_BUILD_TARGET_MISMATCH');
  await safePath(PROJECT_ROOT, state.actual);
  if (state.target.startsWith('darwin-')) {
    // Before any signing, the copied bytes must equal the privately prepared bytes.
    const contract = targetContract(state.target);
    for (const name of [contract.coreFile, contract.hostFile, 'LICENSE', 'NOTICE.txt']) {
      if (sha256(await readRegularFile(join(state.actual, name), { root: state.actual })) !== sha256(await readRegularFile(join(state.directory, name), { root: state.directory }))) throw buildFailure('XRAY_PACKAGE_COPY_CHANGED');
    }
  } else {
    await verifyDirectory(state.actual, state.target); await report(state, 'VERIFIED_PACKAGE_RESOURCES');
  }
}

/** Synchronous callback: electron/osx-sign signs children first and outer app last. */
export function finalizingOptionsForFile({ app, original, finalize, state }) {
  return file => {
    if (resolve(file) === resolve(app)) {
      if (++state.outerCallbackCount !== 1) throw buildFailure('XRAY_OUTER_SIGN_ORDER_INVALID');
      finalize();
    }
    return { ...(original?.(file) ?? {}), timestamp: 'none' };
  };
}
export async function sign(options, packager) {
  if (process.platform !== 'darwin' || typeof packager.doSign !== 'function') throw buildFailure('XRAY_SIGNING_PLATFORM_MISMATCH');
  const app = resolve(options.app), actual = join(app, 'Contents/Resources/xray'), state = stateFor(actual);
  if (state.signed || !state.target.startsWith('darwin-')) throw buildFailure('XRAY_OUTER_SIGN_ORDER_INVALID');
  await signXrayInner(actual, state.target);
  const contract = targetContract(state.target), sealedXray = new Set([resolve(actual, contract.coreFile), resolve(actual, contract.hostFile)]);
  const oldIgnore = options.ignore;
  const ignore = file => {
    if (resolve(file) === app) return false;
    if (sealedXray.has(resolve(file))) return true;
    if (typeof oldIgnore === 'function') return oldIgnore(file);
    if (oldIgnore) throw buildFailure('XRAY_SIGNING_OPTIONS_INVALID');
    return false;
  };
  const finalize = () => {
    const result = spawnSync(process.execPath, [join(DESKTOP_ROOT, 'scripts/prepare-xray.mjs'), 'finalize', '--stage', state.stage, '--directory', actual,
      '--host-protocol', '2', '--entry-protocol', 'http', '--signing-mode', 'ad-hoc'],
    { cwd: PROJECT_ROOT, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, timeout: 60000, maxBuffer: 65536, encoding: 'utf8', windowsHide: true });
    if (result.error || result.status !== 0) throw buildFailure('XRAY_MANIFEST_FINALIZATION_FAILED');
  };
  await packager.doSign({ ...options, identity: '-', identityValidation: false, strictVerify: undefined, preAutoEntitlements: false,
    preEmbedProvisioningProfile: false, ignore, optionsForFile: finalizingOptionsForFile({ app, original: options.optionsForFile, finalize, state }) },
  { ...packager.platformSpecificBuildOptions, sign: null });
  if (state.outerCallbackCount !== 1) throw buildFailure('XRAY_OUTER_SIGN_ORDER_INVALID');
  await verifyDirectory(actual, state.target);
  await checkedCommand('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { timeout: 30000, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } });
  state.signed = true;
}
export async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const state = stateFor(resources(context));
  if (!state.signed || state.outerCallbackCount !== 1) throw buildFailure('XRAY_OUTER_SIGN_ORDER_INVALID');
  await verifyDirectory(state.actual, state.target);
  await checkedCommand('/usr/bin/codesign', ['--verify', '--deep', '--strict', resolve(state.actual, '../../..')],
    { timeout: 30000, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } });
  // The report is outside the .app; afterSign never changes a sealed resource.
  await report(state, 'VERIFIED_PACKAGE_RESOURCES');
}
