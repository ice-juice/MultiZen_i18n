/** Linux package/CI fixtures only; no native build or privilege operation. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, link, readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { preparationContext, validateM5Preparation, assertFutureSession, EXECUTABLE_NAME } from './contract.mjs';
import { elfArchitecture, linuxInventory, assertHelperMetadataOnly } from './package.mjs';
import { collect } from './baseline-ci.mjs';
import { hashBytes } from '../posix/mac-package.mjs';
import { nativeBuilderArguments, derivedBuilderConfiguration } from '../posix/contract.mjs';

const here = dirname(fileURLToPath(import.meta.url)), require = createRequire(fileURLToPath(new URL('../../../../../apps/desktop/package.json', import.meta.url)));
const ctx = { sourceCommit: 'a'.repeat(64), platformKey: 'linux-arm64', runId: '123', runAttempt: '1', arch: 'arm64' };
const native = () => ({ target: 'linux-arm64', platform: 'linux', arch: 'arm64', machine: 'aarch64', node: '22.23.5', uid: 1001,
  ubuntuId: 'ubuntu', ubuntuVersion: '24.04', environment: { GITHUB_ACTIONS: 'true', RUNNER_OS: 'Linux', RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_ARCH: 'ARM64',
    PRODUCT_PLATFORM: 'linux-arm64', PRODUCT_PHASE: 'm5', GITHUB_JOB: 'linux-product', GITHUB_REPOSITORY: 'ice-juice/MultiZen_i18n', GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_SHA: ctx.sourceCommit, GITHUB_RUN_ID: ctx.runId, GITHUB_RUN_ATTEMPT: ctx.runAttempt } });
async function fixture(t) { const path = await mkdtemp(join(here, '.fixture-')); t.after(() => rm(path, { recursive: true, force: true })); return path; }
function elf(machine, type = 3) { const value = Buffer.alloc(64); value.set([0x7f, 69, 76, 70, 2, 1, 1]); value.writeUInt16LE(type, 16); value.writeUInt16LE(machine, 18); return value; }

test('preparation accepts native declared Ubuntu and rejects emulation, root, session reuse and token inheritance', () => {
  preparationContext(native());
  for (const patch of [{ platform: 'darwin' }, { machine: 'x86_64' }, { uid: 0 }, { ubuntuVersion: '22.04' }, { node: '24.0.0' }]) assert.throws(() => preparationContext({ ...native(), ...patch }));
  for (const patch of [{ XRAY_M5_SESSION_ID: 'already-running' }, { GH_TOKEN: 'secret' }, { GITHUB_JOB: 'product' }, { PRODUCT_PHASE: 'm4' }]) {
    const value = native(); Object.assign(value.environment, patch); assert.throws(() => preparationContext(value));
  }
});
test('real old builder keeps the scoped package executable name and explicit native dir selection', () => {
  const { AppInfo } = require('app-builder-lib/out/appInfo.js'); assert.equal(require('app-builder-lib/package.json').version, '25.1.8');
  const info = new AppInfo({ metadata: { name: '@multizen/desktop', productName: 'MultiZen', version: '0.4.6' }, config: { appId: 'com.multizen.desktop' } });
  assert.equal(info.sanitizedName.toLowerCase(), EXECUTABLE_NAME); assert.equal(info.id, 'com.multizen.desktop');
  const { computeArchToTargetNamesMap } = require('app-builder-lib/out/targets/targetFactory'), { Platform } = require('app-builder-lib/out/core'), { Arch } = require('builder-util');
  assert.deepEqual([...computeArchToTargetNamesMap(new Map([[Arch.arm64, ['dir']]]), { platformSpecificBuildOptions: { target: [{ target: 'AppImage', arch: ['x64'] }] } }, Platform.LINUX)], [[Arch.arm64, ['dir']]]);
  const desktop = resolve('owned/source/apps/desktop'), config = derivedBuilderConfiguration({ target: 'linux-arm64', sourceDesktop: desktop, output: join(desktop, 'release/m6-native-a'), electronDist: join(desktop, 'node_modules/electron/dist') });
  assert.equal(config.electronVersion, '33.4.11'); assert.ok(!config.linux && !config.extraResources && !config.extraMetadata);
  assert.deepEqual(nativeBuilderArguments('linux-arm64', '/owned/task.json').slice(2), ['--linux', '--arm64', '--dir', '--publish', 'never']);
});
test('ELF inspection rejects wrong class, byte order, object type and truncated native headers', () => {
  assert.equal(elfArchitecture(elf(62)), 'linux-x64'); assert.equal(elfArchitecture(elf(183)), 'linux-arm64'); assert.equal(elfArchitecture(Buffer.from('resource')), null);
  for (const altered of [elf(62).subarray(0, 20), elf(62, 1), (() => { const value = elf(62); value[4] = 1; return value; })(), (() => { const value = elf(62); value[5] = 2; return value; })()]) assert.throws(() => elfArchitecture(altered));
});
test('actual file inventory refuses wrong architecture, non-ELF native modules and hardlinks', async t => {
  const directory = await fixture(t), addon = join(directory, 'binding.node'); await writeFile(addon, elf(62));
  assert.equal((await linuxInventory(directory, 'linux-x64')).length, 2); await assert.rejects(linuxInventory(directory, 'linux-arm64'));
  await writeFile(addon, 'not ELF'); await assert.rejects(linuxInventory(directory, 'linux-x64'));
  await writeFile(addon, elf(62)); await link(addon, join(directory, 'alias.node')); await assert.rejects(linuxInventory(directory, 'linux-x64'));
});
test('only the known helper ownership/mode may change, never payload bytes or another file', () => {
  const before = [{ path: 'chrome-sandbox', type: 'file', uid: 1001, gid: 1001, mode: 0o755, sha256: 'official', bytes: 64, architecture: 'linux-arm64' },
    { path: 'resources/app.asar', type: 'file', uid: 1001, gid: 1001, mode: 0o644, sha256: 'original', bytes: 100 }];
  const after = structuredClone(before); Object.assign(after[0], { uid: 0, gid: 0, mode: 0o4755 }); assertHelperMetadataOnly(before, after);
  for (const mutate of [v => { v[0].sha256 = 'patched'; }, v => { v[1].uid = 0; }, v => { v[0].mode = 0o7777; }, v => v.pop()]) { const copy = structuredClone(after); mutate(copy); assert.throws(() => assertHelperMetadataOnly(before, copy)); }
});
test('M5 private runtime proof must belong to this current job and exact official Electron', () => {
  const proof = { ...ctx, status: 'PASS_M5_PREPARED_RUNTIME', privateInputs: { electronSha256: 'electron', privateLockSha256: 'lock', helper: { sha256: 'helper', uid: 0, gid: 0, mode: '0o4755' } } };
  const runtime = { result: 'PASS', electronVersion: '33.4.11', buildNode: { version: 'v22.23.5', platform: 'linux', arch: 'arm64' }, electronSha256: 'electron', lockSha256: 'lock', linuxSandboxHelper: { sha256: 'helper' } };
  validateM5Preparation(proof, runtime, ctx); assert.throws(() => validateM5Preparation({ ...proof, runId: 'other' }, runtime, ctx)); assert.throws(() => validateM5Preparation(proof, { ...runtime, electronVersion: '33.2.0' }, ctx));
});
test('future integration binds the existing D-Bus/display/XDG/keyring context without granting runtime acceptance', () => {
  const workspace = resolve('workspace'), sessionId = 'desktop-' + 'a'.repeat(32), directory = join(workspace, 'scripts/xray-cross-platform/m5/linux/.runtime', sessionId);
  const environment = { XRAY_M5_SESSION_ID: sessionId, DBUS_SESSION_BUS_ADDRESS: 'unix:path=owned-private-bus', DISPLAY: ':99' };
  for (const [key, name] of [['XDG_DATA_HOME', 'data'], ['XDG_CONFIG_HOME', 'config'], ['XDG_CACHE_HOME', 'cache'], ['XDG_RUNTIME_DIR', 'runtime']]) environment[key] = join(directory, name);
  const context = { status: 'READY_PRIVATE_DESKTOP_SESSION', sessionId, preparedProofSha256: 'prepared', dbusAddressSha256: hashBytes(environment.DBUS_SESSION_BUS_ADDRESS), display: ':99',
    storage: { result: 'PASS', safeStorage: { available: true, backend: 'gnome_libsecret', roundTrip: true }, nativeSqlite: { result: 'PASS' }, runtime: { modules: '130' } } };
  assert.equal(assertFutureSession(context, environment, 'prepared', workspace).sessionId, sessionId);
  for (const patch of [{ DISPLAY: ':100' }, { DBUS_SESSION_BUS_ADDRESS: 'other-bus' }, { XDG_DATA_HOME: 'other-keyring' }, { XRAY_M5_SESSION_ID: 'another-session' }]) assert.throws(() => assertFutureSession(context, { ...environment, ...patch }, 'prepared', workspace));
  context.storage.safeStorage.backend = 'basic_text'; assert.throws(() => assertFutureSession(context, environment, 'prepared', workspace));
});
test('bounded evidence collection keeps failure reports but refuses package payloads', async t => {
  const directory = await fixture(t), raw = join(directory, 'raw'); await mkdir(raw);
  await writeFile(join(raw, 'environment.json'), JSON.stringify({ ...ctx, sourceSha256: { 'source.mjs': 'hash' } })); await writeFile(join(raw, 'baseline-build.json'), '{"status":"FAIL"}');
  const output = join(directory, 'upload'), value = await collect(raw, output, ctx); assert.equal(value.packagesUploaded, false); assert.equal(value.compatibilityResult, 'NOT_EXECUTED');
  assert.deepEqual(await readFile(join(raw, 'environment.json')), await readFile(join(output, 'environment.json')));
  await writeFile(join(raw, 'package.AppImage'), 'binary fixture'); const rejected = join(directory, 'rejected'); await assert.rejects(collect(raw, rejected, ctx)); assert.deepEqual(await readdir(rejected), []);
});
