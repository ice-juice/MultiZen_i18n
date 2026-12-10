import assert from 'node:assert/strict';
import test from 'node:test';
import { assertMacosPreflight } from './macos-artifact-contract.mjs';

const expected = { exitCode: 0, sourceCommit: 'a'.repeat(64), executableSha256: 'b'.repeat(64) };
const fixture = () => ({ status: 'PASS_PACKAGED_MULTIZEN_SMOKE', platformKey: 'darwin-arm64',
  executableSha256: expected.executableSha256, runtimeManifest: { sourceCommit: expected.sourceCommit },
  storageLaunch: { mockKeychain: false, passwordStorePresent: false }, checks: [
    { name: 'actual application encrypted storage and local preflight pass', passed: true,
      preflight: { platform: 'darwin-arm64', integrity: true, loopback: true, storage: true }, runtime: { packaged: true } },
    { name: 'normal application close exits successfully', passed: true },
  ] });
test('accepts only the exact packaged app with real storage and normal close', () => {
  assert.doesNotThrow(() => assertMacosPreflight(fixture(), expected));
});
for (const [name, change] of [
  ['historical preflight failure', r => { r.status = 'FAIL'; r.error = { message: 'XRAY_PREFLIGHT_FAILED' }; }],
  ['different package', r => { r.executableSha256 = 'c'.repeat(64); }],
  ['old source', r => { r.runtimeManifest.sourceCommit = 'c'.repeat(64); }],
  ['Windows-only pass', r => { r.platformKey = 'win32-x64'; }],
  ['mock Keychain', r => { r.storageLaunch.mockKeychain = true; }],
  ['forced password store', r => { r.storageLaunch.passwordStorePresent = true; }],
  ['missing storage check', r => { delete r.checks[0].preflight.storage; }],
  ['unconfirmed application exit', r => { r.checks.pop(); }],
  ['unpackaged application', r => { r.checks[0].runtime.packaged = false; }],
  ['PASS with retained error', r => { r.error = { message: 'failed' }; }],
]) test(`rejects ${name}`, () => {
  const report = fixture(); change(report);
  assert.throws(() => assertMacosPreflight(report, expected));
});
test('rejects a failed process even when its partial report says PASS', () => {
  assert.throws(() => assertMacosPreflight(fixture(), { ...expected, exitCode: 1 }));
});
