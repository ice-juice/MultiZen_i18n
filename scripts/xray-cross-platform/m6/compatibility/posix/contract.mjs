/** Pure POSIX genuine-baseline build and roundtrip contracts. */
import assert from 'node:assert/strict';
import { join, resolve, relative, isAbsolute } from 'node:path';

export const BASELINE = '6ff86bcc19811531477c9e3edd3fbfb38cb40ca69e7bfe8b93ae56d6250a06ee';
export const BASELINE_VERSION = '0.4.6';
export const LOCKED_ELECTRON = '33.4.11';
export const TARGETS = Object.freeze({
  'darwin-arm64': { platform: 'darwin', arch: 'arm64', machine: 'arm64', runnerOS: 'macOS', phase: 'm4' },
  'darwin-x64': { platform: 'darwin', arch: 'x64', machine: 'x86_64', runnerOS: 'macOS', phase: 'm4' },
  'linux-x64': { platform: 'linux', arch: 'x64', machine: 'x86_64', runnerOS: 'Linux', phase: 'm5' },
  'linux-arm64': { platform: 'linux', arch: 'arm64', machine: 'aarch64', runnerOS: 'Linux', phase: 'm5' },
});

export function requireNativeContext({ target, platform, arch, machine, node, environment }) {
  const wanted = TARGETS[target]; assert.ok(wanted, 'POSIX_NATIVE_TARGET_REQUIRED');
  assert.equal(platform, wanted.platform); assert.equal(arch, wanted.arch); assert.equal(machine, wanted.machine);
  assert.equal(node, '22.23.5'); assert.equal(environment.GITHUB_ACTIONS, 'true');
  assert.equal(environment.RUNNER_ENVIRONMENT, 'github-hosted'); assert.equal(environment.RUNNER_OS, wanted.runnerOS);
  assert.equal(environment.RUNNER_ARCH, arch === 'arm64' ? 'ARM64' : 'X64');
  assert.equal(environment.PRODUCT_PLATFORM, target); assert.equal(environment.PRODUCT_PHASE, wanted.phase);
  assert.match(environment.GITHUB_SHA ?? '', /^[a-f0-9]{64}$/);
  for (const name of ['GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT']) assert.match(environment[name] ?? '', /^[1-9][0-9]*$/);
  assert.ok(!environment.ELECTRON_RUN_AS_NODE && !environment.ELECTRON_RENDERER_URL && !environment.NODE_OPTIONS);
  return wanted;
}

export function ordinaryGitEntry(mode, name) {
  assert.ok(['100644', '100755'].includes(mode), 'REGULAR_BASELINE_SOURCE_ONLY');
  assert.ok(name && !name.startsWith('/') && !/[\\:\0]/.test(name)
    && name.split('/').every(part => part && part !== '.' && part !== '..'), 'UNSAFE_BASELINE_GIT_PATH');
}

export function nativeBuilderArguments(target, configuration) {
  const wanted = TARGETS[target]; assert.ok(wanted, 'POSIX_NATIVE_TARGET_REQUIRED');
  // An explicit dir target makes builder 25.1.8 use this native CLI target map
  // directly, instead of appending the old Linux config's default x64 target.
  return ['--config', configuration, wanted.platform === 'darwin' ? '--mac' : '--linux', '--' + wanted.arch, '--dir', '--publish', 'never'];
}

export function derivedBuilderConfiguration({ target, sourceDesktop, output, electronDist }) {
  assert.ok(TARGETS[target], 'POSIX_NATIVE_TARGET_REQUIRED');
  for (const path of [sourceDesktop, output, electronDist]) assert.ok(isAbsolute(path), 'ABSOLUTE_OWNED_BUILD_PATH_REQUIRED');
  const location = relative(resolve(sourceDesktop, 'release'), resolve(output));
  assert.ok(location && !location.startsWith('..') && !isAbsolute(location), 'OUTPUT_MUST_STAY_IN_PRIVATE_BASELINE_RELEASE');
  assert.equal(resolve(electronDist), resolve(sourceDesktop, 'node_modules/electron/dist'), 'BASELINE_MUST_USE_ITS_OWN_LOCKED_ELECTRON');
  return { extends: join(sourceDesktop, 'electron-builder.yml'), electronVersion: LOCKED_ELECTRON,
    electronDist, publish: null, directories: { output }, npmRebuild: true,
    // Builder 25.1.8 treats the old '-' as a certificate search qualifier.
    // Signing is a separately bounded ad-hoc operation on A's output only.
    ...(target.startsWith('darwin-') ? { mac: { identity: null } } : {}) };
}

export const ROUNDTRIP = Object.freeze([
  { name: 'A-create-unsupported', role: 'baseline', xraySupported: false, mayCreateXrayRoutes: false },
  { name: 'B-enable-and-save', role: 'candidate', xraySupported: true, mayCreateXrayRoutes: true },
  { name: 'A-unsupported-rollback', role: 'baseline', xraySupported: false, mustPreserveEnabled: true },
  { name: 'B-restore-and-authenticate', role: 'candidate', xraySupported: true, mustPreserveEnabled: true },
]);
