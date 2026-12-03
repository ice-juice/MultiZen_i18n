import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { assertRealStorageLaunch, summarizeSample, SECURITY_READS } from './mac-storage-diagnostics.mjs';

const normal = ['/owned/MultiZen', '--inspect=0', '--remote-debugging-port=0'];
const switches = { mockKeychain: false, passwordStorePresent: false, passwordStoreValue: '' };
test('both original argv and runtime command line must exclude mock/forced password stores', () => {
  assertRealStorageLaunch(normal, switches);
  for (const argument of ['--use-mock-keychain', '--use-mock-keychain=false', '--password-store=basic', '--password-store=gnome-libsecret']) assert.throws(() => assertRealStorageLaunch([...normal, argument], switches));
  for (const patch of [{ mockKeychain: true }, { passwordStorePresent: true }, { passwordStoreValue: 'basic' }]) assert.throws(() => assertRealStorageLaunch(normal, { ...switches, ...patch }));
});
test('binary-image names alone do not diagnose a blocked keychain call', () => {
  assert.deepEqual(summarizeSample('Call graph:\n mach_msg\nBinary Images:\nKeychainPassword_OSCrypt::').keychainRelatedSymbolsInCallGraph, []);
  assert.deepEqual(summarizeSample('Call graph:\n SecKeychainFindGenericPassword\n OSCrypt::GetEncryptionKey').keychainRelatedSymbolsInCallGraph,
    ['SecKeychainFindGenericPassword', 'OSCrypt::', 'GetEncryptionKey']);
});
test('security diagnostics have only the three approved configuration reads', () => {
  assert.deepEqual(SECURITY_READS, [['list-keychains', '-d', 'user'], ['default-keychain', '-d', 'user'], ['show-keychain-info']]);
});
test('native metadata observer uses no image capture, UI automation or authorization request API', async () => {
  const source = await readFile(new URL('./mac-auth-windows.c', import.meta.url), 'utf8');
  assert.ok(source.includes('CGWindowListCopyWindowInfo')); assert.ok(source.includes('security_owner(owner)'));
  for (const forbidden of ['CGWindowListCreateImage(', 'CGRequestScreenCaptureAccess(', 'AXUIElement', 'SecKeychain', 'CGEventPost(', 'system(']) assert.ok(!source.includes(forbidden));
});
