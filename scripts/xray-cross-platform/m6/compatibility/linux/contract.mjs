/** Linux A preparation and future same-session admission; no OS mutations. */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { hashBytes } from '../posix/mac-package.mjs';
import { requireNativeContext } from '../posix/contract.mjs';

export const EXECUTABLE_NAME = '@multizendesktop';
export const ELF_MACHINES = { 'linux-x64': 62, 'linux-arm64': 183 };
export function preparationContext(input) {
  const wanted = requireNativeContext(input), env = input.environment;
  assert.equal(wanted.platform, 'linux'); assert.ok(Number.isInteger(input.uid) && input.uid > 0, 'ORDINARY_NATIVE_RUNNER_REQUIRED');
  assert.equal(env.GITHUB_JOB, 'linux-product'); assert.equal(env.GITHUB_REPOSITORY, 'ice-juice/MultiZen_i18n'); assert.equal(env.GITHUB_SERVER_URL, 'https://github.com');
  assert.equal(input.ubuntuId, 'ubuntu'); assert.equal(input.ubuntuVersion, wanted.arch === 'x64' ? '22.04' : '24.04');
  assert.ok(!env.XRAY_M5_SESSION_ID, 'BUILD_A_BEFORE_ENTERING_PRIVATE_DESKTOP_SESSION');
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'XRAY_ENGINE_GITHUB_TOKEN']) assert.ok(!env[key], 'NO_FETCH_TOKEN_IN_OLD_SOURCE_BUILD');
  return wanted;
}
export function validateM5Preparation(proof, runtime, ctx) {
  assert.equal(proof.status, 'PASS_M5_PREPARED_RUNTIME');
  for (const key of ['sourceCommit', 'platformKey', 'runId', 'runAttempt']) assert.equal(proof[key], ctx[key]);
  assert.equal(runtime.result, 'PASS'); assert.equal(runtime.electronVersion, '33.4.11'); assert.equal(runtime.buildNode.platform, 'linux');
  assert.equal(runtime.buildNode.arch, ctx.arch); assert.equal(runtime.buildNode.version, 'v22.23.5');
  assert.equal(runtime.electronSha256, proof.privateInputs.electronSha256); assert.equal(runtime.lockSha256, proof.privateInputs.privateLockSha256);
  assert.equal(runtime.linuxSandboxHelper.sha256, proof.privateInputs.helper.sha256);
  assert.equal(proof.privateInputs.helper.uid, 0); assert.equal(proof.privateInputs.helper.gid, 0); assert.equal(proof.privateInputs.helper.mode, '0o4755');
}
export function assertFutureSession(context, environment, preparedSha256, workspace) {
  assert.equal(context.status, 'READY_PRIVATE_DESKTOP_SESSION'); assert.match(context.sessionId, /^desktop-[a-f0-9]{32}$/);
  assert.equal(context.sessionId, environment.XRAY_M5_SESSION_ID); assert.equal(context.preparedProofSha256, preparedSha256);
  assert.ok(environment.DBUS_SESSION_BUS_ADDRESS); assert.equal(context.dbusAddressSha256, hashBytes(environment.DBUS_SESSION_BUS_ADDRESS));
  assert.equal(context.display, environment.DISPLAY); assert.ok(context.display);
  const directory = join(workspace, 'scripts/xray-cross-platform/m5/linux/.runtime', context.sessionId);
  for (const [key, name] of [['XDG_DATA_HOME', 'data'], ['XDG_CONFIG_HOME', 'config'], ['XDG_CACHE_HOME', 'cache'], ['XDG_RUNTIME_DIR', 'runtime']]) assert.equal(environment[key], join(directory, name));
  assert.equal(context.storage.result, 'PASS'); assert.equal(context.storage.safeStorage.available, true);
  assert.notEqual(context.storage.safeStorage.backend, 'basic_text'); assert.equal(context.storage.safeStorage.roundTrip, true);
  assert.equal(context.storage.nativeSqlite.result, 'PASS'); assert.equal(context.storage.runtime.modules, '130');
  return { sessionId: context.sessionId, dbusAddressSha256: context.dbusAddressSha256, display: context.display,
    scope: 'Receipt/environment continuity only; live Secret Service, actual A/B traffic and scoped policy cleanup still require runtime proof.' };
}
