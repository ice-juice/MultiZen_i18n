import assert from 'node:assert/strict';

/** A recorded failure or a different package cannot qualify the current DMG. */
export function assertMacosPreflight(report, expected) {
  assert.equal(expected.exitCode, 0, 'Packaged smoke process failed');
  assert.equal(report.status, 'PASS_PACKAGED_MULTIZEN_SMOKE', 'Packaged preflight failed');
  assert.equal(report.error, undefined, 'Packaged smoke retained an error');
  assert.equal(report.platformKey, 'darwin-arm64', 'Wrong smoke platform');
  assert.equal(report.executableSha256, expected.executableSha256, 'Preflight ran a different application');
  assert.equal(report.runtimeManifest?.sourceCommit, expected.sourceCommit, 'Preflight source identity differs');
  assert.deepEqual(report.storageLaunch, { mockKeychain: false, passwordStorePresent: false }, 'Real OS storage required');
  const verified = report.checks?.find(check => check.name === 'actual application encrypted storage and local preflight pass');
  assert.equal(verified?.passed, true, 'Preflight result missing');
  for (const field of ['integrity', 'loopback', 'storage']) assert.equal(verified.preflight?.[field], true, `Missing ${field} evidence`);
  assert.equal(verified.preflight.platform, 'darwin-arm64');
  assert.equal(verified.runtime?.packaged, true, 'Packaged runtime required');
  assert.equal(report.checks?.some(check => check.name === 'normal application close exits successfully' && check.passed), true, 'Normal application exit not confirmed');
}
