/** Pure guards and the actual pinned builder target selector; no native build. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireNativeContext, ordinaryGitEntry, nativeBuilderArguments, derivedBuilderConfiguration, TARGETS, ROUNDTRIP } from './contract.mjs';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const require = createRequire(join(root, 'apps/desktop/package.json'));
const { computeArchToTargetNamesMap } = require('app-builder-lib/out/targets/targetFactory');
const { Platform } = require('app-builder-lib/out/core');
const { Arch } = require('builder-util');
assert.equal(require('app-builder-lib/package.json').version, '25.1.8');

const context = key => {
  const wanted = TARGETS[key];
  return { target: key, platform: wanted.platform, arch: wanted.arch, machine: wanted.machine, node: '22.23.5',
    environment: { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: wanted.runnerOS,
      RUNNER_ARCH: wanted.arch === 'arm64' ? 'ARM64' : 'X64', PRODUCT_PLATFORM: key, PRODUCT_PHASE: wanted.phase,
      GITHUB_SHA: 'a'.repeat(64), GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1' } };
};

test('only matching hosted native POSIX target and fixed Node can prepare A', () => {
  for (const key of Object.keys(TARGETS)) assert.equal(requireNativeContext(context(key)), TARGETS[key]);
  for (const patch of [{ platform: 'win32' }, { arch: 'arm64' }, { machine: 'arm64' }, { node: '24.0.0' }]) {
    assert.throws(() => requireNativeContext({ ...context('darwin-x64'), ...patch }));
  }
  const value = context('linux-arm64'); value.environment.RUNNER_ENVIRONMENT = 'self-hosted'; assert.throws(() => requireNativeContext(value));
});

test('native preparation refuses phase confusion and inherited runtime overrides', () => {
  for (const [key, replacement] of [['PRODUCT_PHASE', 'm5'], ['GITHUB_SHA', 'main'], ['NODE_OPTIONS', '--require arbitrary']]) {
    const value = context('darwin-arm64'); value.environment[key] = replacement; assert.throws(() => requireNativeContext(value));
  }
});

test('source export accepts regular Git blobs only and rejects escaping names', () => {
  ordinaryGitEntry('100644', 'apps/desktop/package.json'); ordinaryGitEntry('100755', 'scripts/tool.sh');
  for (const [mode, name] of [['120000', 'link'], ['160000', 'submodule'], ['100644', '../escape'], ['100644', '/absolute'], ['100644', 'C:/escape']]) {
    assert.throws(() => ordinaryGitEntry(mode, name));
  }
});

test('real builder 25.1.8 uses explicit dir target instead of old configured Linux x64 default', () => {
  const packager = { platformSpecificBuildOptions: { target: [{ target: 'AppImage', arch: ['x64'] }] } };
  const selected = computeArchToTargetNamesMap(new Map([[Arch.arm64, ['dir']]]), packager, Platform.LINUX);
  assert.deepEqual([...selected], [[Arch.arm64, ['dir']]]);
  const defaults = computeArchToTargetNamesMap(new Map([[Arch.arm64, []]]), packager, Platform.LINUX);
  assert.ok(defaults.has(Arch.x64), 'Non-explicit target still inherits the genuine old x64 target');
});

test('all four plans explicitly select native dir and never publish or repackage', () => {
  for (const key of Object.keys(TARGETS)) {
    const args = nativeBuilderArguments(key, '/owned/config.json');
    assert.ok(args.includes('--dir')); assert.ok(args.includes('--' + TARGETS[key].arch));
    assert.deepEqual(args.slice(-2), ['--publish', 'never']); assert.ok(!args.includes('repackage'));
  }
});

test('external config keeps old source configuration and uses only its own locked Electron', () => {
  const desktop = resolve('owned-baseline/apps/desktop');
  const input = { target: 'darwin-arm64', sourceDesktop: desktop, output: join(desktop, 'release/task'), electronDist: join(desktop, 'node_modules/electron/dist') };
  const config = derivedBuilderConfiguration(input);
  assert.equal(config.electronVersion, '33.4.11'); assert.equal(config.publish, null);
  assert.equal(config.extends, join(desktop, 'electron-builder.yml'));
  assert.deepEqual(config.mac, { identity: null });
  for (const forbidden of ['appId', 'productName', 'extraMetadata', 'linux', 'win']) assert.ok(!(forbidden in config));
  assert.throws(() => derivedBuilderConfiguration({ ...input, output: resolve('outside') }));
  assert.throws(() => derivedBuilderConfiguration({ ...input, electronDist: resolve('candidate-B/node_modules/electron/dist') }));
});

test('old builder identity dash is not an ad-hoc identity when the identity list is empty', async () => {
  const signing = require('app-builder-lib/out/codeSign/macCodeSign');
  const previous = signing.findIdentityRawResult;
  signing.findIdentityRawResult = Promise.resolve([]); // no security/keychain command is executed
  try { assert.equal(await signing.findIdentity('Developer ID Application', '-'), null); }
  finally { signing.findIdentityRawResult = previous; }
});

test('POSIX roundtrip requires the unsupported rollback and a final supported reopening', () => {
  assert.deepEqual(ROUNDTRIP.map(value => value.role), ['baseline', 'candidate', 'baseline', 'candidate']);
  assert.deepEqual(ROUNDTRIP.map(value => value.xraySupported), [false, true, false, true]);
  assert.equal(ROUNDTRIP[0].mayCreateXrayRoutes, false); assert.equal(ROUNDTRIP[2].mustPreserveEnabled, true);
});
