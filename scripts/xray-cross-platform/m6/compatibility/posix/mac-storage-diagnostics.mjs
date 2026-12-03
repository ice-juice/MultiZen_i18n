/** Bounded read-only evidence for a pending native storage call, never a bypass. */
import assert from 'node:assert/strict';
import { open, lstat, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeBounded } from '../../../../../apps/desktop/scripts/xray/build-support.mjs';
import { inspectProcess } from '../../../m4/product/support.mjs';
import { hashFile, hashBytes } from './mac-package.mjs';
import { childEnvironment } from './mac-baseline-ci.mjs';

const here = dirname(fileURLToPath(import.meta.url)), MAX_SAMPLE = 64 * 1024;
export const CRYPTO_SWITCHES = ['use-mock-keychain', 'password-store'];
export const SECURITY_READS = Object.freeze([['list-keychains', '-d', 'user'], ['default-keychain', '-d', 'user'], ['show-keychain-info']].map(args => Object.freeze(args)));
export function assertRealStorageLaunch(spawnargs, commandLine) {
  assert.ok(Array.isArray(spawnargs) && spawnargs.length >= 3 && spawnargs.length <= 256);
  for (const argument of spawnargs) {
    assert.ok(typeof argument === 'string' && argument.length <= 8192 && !argument.includes('\0'));
    assert.ok(!CRYPTO_SWITCHES.some(name => argument === '--' + name || argument.startsWith('--' + name + '=')), 'MOCK_OR_FORCED_PASSWORD_STORE_IN_SPAWN');
  }
  assert.deepEqual(commandLine, { mockKeychain: false, passwordStorePresent: false, passwordStoreValue: '' }, 'MOCK_OR_FORCED_PASSWORD_STORE_IN_RUNTIME');
}
export function summarizeSample(text) {
  const callGraph = text.split(/Binary Images:/i)[0];
  const symbols = ['SecKeychainFindGenericPassword', 'SecKeychainItem', 'SecItemCopyMatching', 'OSCrypt::', 'KeychainPassword', 'GetEncryptionKey'];
  return { keychainRelatedSymbolsInCallGraph: symbols.filter(symbol => callGraph.includes(symbol)),
    interpretation: 'Observed symbols only; neither ACL interaction nor another root cause is inferred solely from these matches.' };
}
async function boundedText(path) {
  const info = await lstat(path); assert.ok(info.isFile() && !info.isSymbolicLink() && info.nlink === 1); assert.equal(await realpath(path), path);
  const file = await open(path, 'r'), bytes = Buffer.alloc(Math.min(info.size, MAX_SAMPLE));
  try { const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    return { originalBytes: info.size, retainedBytes: bytesRead, truncated: info.size > bytesRead, text: bytes.subarray(0, bytesRead).toString('utf8'), retainedSha256: hashBytes(bytes.subarray(0, bytesRead)) }; }
  finally { await file.close(); }
}

export async function createStorageDiagnostics(run, redact) {
  assert.equal(process.platform, 'darwin'); assert.equal(await realpath(run), run);
  const source = join(here, 'mac-auth-windows.c'), binary = join(run, 'mac-auth-window-observer');
  const helper = { sourceSha256: await hashFile(source), status: 'NOT_COMPILED' };
  const execute = (command, args, timeout = 4000, maxOutputBytes = 32768) => executeBounded(command, args,
    { cwd: run, env: childEnvironment(process.env), timeout, closeGrace: 1000, maxOutputBytes });
  const compact = result => ({ exitCode: result.code, timedOut: result.timedOut, overflow: result.overflow, closeConfirmed: result.closeConfirmed });
  const ok = result => result.code === 0 && !result.timedOut && !result.overflow && result.closeConfirmed;
  try {
    const built = await execute('cc', ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', source, '-framework', 'CoreGraphics', '-framework', 'CoreFoundation', '-o', binary], 30000);
    Object.assign(helper, compact(built), { status: ok(built) ? 'COMPILED_READ_ONLY_HELPER' : 'UNAVAILABLE', compilerDiagnostic: redact(built.stderr.slice(-4096)) });
    if (ok(built)) helper.binarySha256 = await hashFile(binary);
  } catch (error) { helper.status = 'UNAVAILABLE'; helper.error = redact(error.message); }
  async function windows(pid = 0) {
    if (helper.status !== 'COMPILED_READ_ONLY_HELPER') return { status: 'UNAVAILABLE', helper };
    try { assert.equal(await hashFile(binary), helper.binarySha256); const value = await execute(binary, [String(pid)]);
      if (!ok(value)) return { status: 'UNAVAILABLE', ...compact(value), helper };
      const metadata = JSON.parse(value.stdout); assert.equal(metadata.targetPid, pid); assert.equal(metadata.screenshotsTaken, false); assert.equal(metadata.authorizationRequested, false);
      return { ...metadata, windows: metadata.windows.map(row => ({ ...row, title: redact(row.title) })), helper };
    } catch (error) { return { status: 'UNAVAILABLE', error: redact(error.message), helper }; }
  }
  async function security() {
    const rows = [];
    for (const args of SECURITY_READS) try { const value = await execute('/usr/bin/security', args, 3000, 16384);
      rows.push({ args, ...compact(value), stdout: redact(value.stdout.slice(0, 4096)), stderr: redact(value.stderr.slice(0, 4096)), keychainItemsRead: false, configurationChanged: false }); }
    catch (error) { rows.push({ args, status: 'UNAVAILABLE', error: redact(error.message), keychainItemsRead: false, configurationChanged: false }); }
    return rows;
  }
  return { helper,
    async beforeLaunch() { return { windows: await windows(), keychainConfiguration: await security(), capturedBeforeApplicationLaunch: true }; },
    async blocked({ actor, assets, executable, processDetails, name }) {
      const result = { status: 'READ_ONLY_DIAGNOSTICS', cause: 'UNRESOLVED', nativeCallRetried: false, keychainItemsRead: false,
        configurationChanged: false, heapMemoryCaptured: false, systemWindowActions: false, sample: { status: 'NOT_RUN' } };
      try {
        assert.ok(actor && actor.pid > 1 && /^[1-9][0-9]*$/.test(actor.start));
        const before = await inspectProcess(assets, actor.pid, actor.start); assert.equal(before.status, 'same-running');
        const details = await processDetails(actor.pid); assert.equal(await realpath(details.executable), executable);
        result.identityBefore = { ...actor, observation: before, executable };
        const samplePath = join(run, name + '-storage-sample.txt'); await assert.rejects(lstat(samplePath), { code: 'ENOENT' });
        const sampled = await execute('/usr/bin/sample', [String(actor.pid), '1', '10', '-file', samplePath], 7000, 16384);
        result.sample = { status: ok(sampled) ? 'OBSERVED' : 'UNAVAILABLE', ...compact(sampled), durationSeconds: 1, intervalMilliseconds: 10,
          stdout: redact(sampled.stdout.slice(0, 2048)), stderr: redact(sampled.stderr.slice(0, 2048)) };
        if (ok(sampled)) {
          const text = await boundedText(samplePath), retained = redact(text.text);
          Object.assign(result.sample, { ...text, text: retained, rawExcerptSha256: text.retainedSha256, rawExcerptBytes: text.retainedBytes,
            retainedSha256: hashBytes(retained), retainedBytes: Buffer.byteLength(retained), ...summarizeSample(retained) });
        }
        result.identityAfter = await inspectProcess(assets, actor.pid, actor.start);
        assert.equal(result.identityAfter.status, 'same-running', 'SAMPLED_ACTOR_IDENTITY_CHANGED');
        const afterDetails = await processDetails(actor.pid); assert.equal(await realpath(afterDetails.executable), executable);
        result.sample.actorIdentityVerifiedBeforeAndAfter = true;
      } catch (error) { result.sample.actorIdentityVerifiedBeforeAndAfter = false; result.sample.identityError = redact(error.message); }
      result.windows = await windows(actor?.pid ?? 0); result.keychainConfiguration = await security();
      return result;
    },
  };
}
