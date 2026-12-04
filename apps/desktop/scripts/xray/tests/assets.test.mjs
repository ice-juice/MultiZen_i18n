import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { chmod, copyFile, link, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, connect } from 'node:net';
import { join, resolve } from 'node:path';
import { crc32 } from 'node:zlib';
import { AssetContractError, PLATFORM_KEYS, inspectExecutable, parseSourceManifest, parseRuntimeManifest,
  parseLegacyWindowsManifests, platformKey, selectAsset, targetContract } from '../../../src/shared/xray/asset-contract.mjs';
import { DESKTOP_ROOT, PROJECT_ROOT, extractCore, finalizeRuntimeManifest, prepareAssets,
  readRegularFile, safePath, sha256, verifyDirectory } from '../assets.mjs';

const runId = `test-${randomUUID()}`, testRoot = join(DESKTOP_ROOT, 'release/xray-staging', runId);
await mkdir(testRoot, { recursive: true });
const sourceBytes = await readFile(join(DESKTOP_ROOT, 'resources/xray/manifest.json'));
const source = parseSourceManifest(JSON.parse(sourceBytes));
const commit = 'a'.repeat(40), hash = '1'.repeat(64);
const code = expected => e => e?.errorCode === expected;
function runtime(key = 'win32-x64') {
  const c = targetContract(key);
  return { schemaVersion: 2, platformKey: key, version: source.version, sourceCommit: commit,
    sourceManifestSha256: hash, core: { file: c.coreFile, sha256: hash, upstreamSha256: hash },
    host: { file: c.hostFile, sha256: hash, protocolVersion: c.hostProtocolVersion }, entryProtocol: c.entryProtocol,
    signing: { mode: key.startsWith('darwin-') ? 'ad-hoc' : 'none' } };
}
function executable(key) {
  const data = Buffer.alloc(512);
  if (key === 'win32-x64') {
    data.writeUInt16LE(0x5a4d, 0); data.writeUInt32LE(64, 0x3c); data.writeUInt32LE(0x4550, 64);
    data.writeUInt16LE(0x8664, 68); data.writeUInt16LE(1, 70); data.writeUInt16LE(112, 84); data.writeUInt16LE(2, 86); data.writeUInt16LE(0x20b, 88);
  } else if (key.startsWith('darwin-')) {
    data.writeUInt32LE(0xfeedfacf, 0); data.writeUInt32LE(key.endsWith('arm64') ? 0x100000c : 0x1000007, 4);
    data.writeUInt32LE(2, 12); data.writeUInt32LE(1, 16); data.writeUInt32LE(8, 20); data.writeUInt32LE(8, 36);
  } else {
    data.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]); data.writeUInt16LE(2, 16); data.writeUInt16LE(key.endsWith('arm64') ? 183 : 62, 18);
    data.writeUInt32LE(1, 20); data.writeBigUInt64LE(64n, 32); data.writeUInt16LE(64, 52); data.writeUInt16LE(56, 54); data.writeUInt16LE(1, 56);
  }
  return data;
}
/** Small independently-authored stored ZIP fixtures; no archive writer dependency. */
function zip(entries) {
  const files = [], directory = []; let offset = 0;
  for (const { name, data = Buffer.from('core'), mode = 0o100755, size = data.length } of entries) {
    const filename = Buffer.from(name), local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(size, 22); local.writeUInt16LE(filename.length, 26);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE((3 << 8) | 20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc32(data), 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(size, 24);
    central.writeUInt16LE(filename.length, 28); central.writeUInt32LE((mode * 65536) >>> 0, 38); central.writeUInt32LE(offset, 42);
    files.push(local, filename, data); directory.push(central, filename); offset += local.length + filename.length + data.length;
  }
  const centralBytes = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, centralBytes, end]);
}
async function zipFile(name, entries) { const path = join(testRoot, `${name}.zip`); await writeFile(path, zip(entries)); return path; }
async function pack(dir, key, legacy = false) {
  await mkdir(dir, { recursive: true }); const c = targetContract(key), bytes = executable(key), m = runtime(key);
  m.core.sha256 = m.core.upstreamSha256 = m.host.sha256 = sha256(bytes);
  for (const file of [c.coreFile, c.hostFile]) await writeFile(join(dir, file), bytes, { mode: 0o755 });
  await writeFile(join(dir, 'LICENSE'), 'fixture license'); await writeFile(join(dir, 'NOTICE.txt'), 'fixture notice');
  if (legacy) {
    const old = { version: source.version, platform: 'win32', architecture: 'x64', url: source.assets['win32-x64'].url,
      archiveSha256: hash, executableSha256: sha256(bytes), source: `https://github.com/XTLS/Xray-core/tree/v${source.version}`, license: 'MPL-2.0' };
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(old)); await writeFile(join(dir, 'host-integrity.json'), JSON.stringify({ sha256: sha256(bytes) }));
  } else await writeFile(join(dir, 'manifest.runtime.json'), JSON.stringify(m));
  return m;
}

test('source lock equals all five reviewed M0 assets and selects only explicit supported targets', async () => {
  const lock = JSON.parse(await readFile(join(PROJECT_ROOT, 'scripts/xray-cross-platform/m0/asset-lock.json')));
  assert.deepEqual(source.assets, lock.assets); assert.equal(source.source, lock.source);
  for (const key of PLATFORM_KEYS) { const [platform, arch] = key.split('-'); assert.equal(selectAsset(source, platform, arch).platformKey, key); }
  assert.throws(() => platformKey('win32', 'arm64'), code('XRAY_PLATFORM_UNSUPPORTED'));
});
test('source schema rejects missing/unknown fields, noncanonical URL, placeholder or uppercase digest', () => {
  const changes = [m => delete m.sourceTag, m => m.future = true, m => delete m.assets['linux-arm64'],
    m => m.assets['win32-x64'].url += '?token=secret', m => m.assets['linux-x64'].upstreamExecutableSha256 = '<todo>',
    m => m.assets['darwin-arm64'].archiveSha256 = 'A'.repeat(64), m => m.assets['linux-x64'].executable = '../xray'];
  for (const change of changes) { const m = structuredClone(source); change(m); assert.throws(() => parseSourceManifest(m), code('XRAY_MANIFEST_INVALID')); }
});
test('runtime binds target, fixed filenames, entry protocol and host protocol with signing policy', () => {
  for (const key of PLATFORM_KEYS) assert.equal(parseRuntimeManifest(runtime(key), key).platformKey, key);
  assert.throws(() => parseRuntimeManifest(runtime(), 'linux-x64'), code('XRAY_ARCH_MISMATCH'));
  const cases = [m => m.host.file = '/tmp/host', m => m.host.protocolVersion = 2, m => m.entryProtocol = 'http',
    m => m.core.extra = 1, m => m.sourceCommit = 'latest', m => m.signing.mode = 'ad-hoc'];
  for (const change of cases) { const m = runtime(); change(m); assert.throws(() => parseRuntimeManifest(m, 'win32-x64'), code('XRAY_MANIFEST_INVALID')); }
  const m = runtime('darwin-x64'); m.signing.mode = 'none'; assert.throws(() => parseRuntimeManifest(m, 'darwin-x64'), code('XRAY_MANIFEST_INVALID'));
});
for (const key of PLATFORM_KEYS) test(`${key} minimal header accepted; truncation/magic/architecture boundaries reject`, () => {
  const bytes = executable(key); assert.equal(inspectExecutable(bytes, key).bits, 64);
  assert.throws(() => inspectExecutable(bytes.subarray(0, 16), key), code('XRAY_FORMAT_INVALID'));
  const bad = Buffer.from(bytes); bad[0] ^= 0xff; assert.throws(() => inspectExecutable(bad, key), code('XRAY_FORMAT_INVALID'));
  if (key === 'win32-x64') { bytes.writeUInt32LE(0xfffffffe, 0x3c); }
  else if (key.startsWith('darwin')) { bytes.writeUInt32LE(0xfffffffc, 36); }
  else { bytes.writeBigUInt64LE(0x1000000000000000n, 32); }
  assert.throws(() => inspectExecutable(bytes, key), code('XRAY_FORMAT_INVALID'));
  if (key !== 'win32-x64') assert.throws(() => inspectExecutable(executable(key), key.replace(key.endsWith('x64') ? 'x64' : 'arm64', key.endsWith('x64') ? 'arm64' : 'x64')), code('XRAY_ARCH_MISMATCH'));
});
test('extracts only exact core, validates archive hash, and leaves no extracted sibling files', async () => {
  const path = await zipFile('safe', [{ name: 'xray', data: Buffer.from('expected') }, { name: 'ignored.dat', data: Buffer.from('other') }]);
  assert.equal((await extractCore(path, 'xray', { expectedSha256: sha256(await readFile(path)) })).toString(), 'expected');
  assert.equal(existsSync(join(testRoot, 'ignored.dat')), false);
  await assert.rejects(extractCore(path, 'xray', { expectedSha256: '0'.repeat(64) }), code('XRAY_INTEGRITY_FAILED'));
});
for (const [label, entries] of [
  ['traversal', [{ name: 'xray' }, { name: '../escape' }]], ['absolute', [{ name: '/xray' }]],
  ['backslash', [{ name: 'xray' }, { name: 'nested\\bad' }]], ['duplicate', [{ name: 'xray' }, { name: 'xray' }]],
  ['case-collision', [{ name: 'xray' }, { name: 'XRAY' }]], ['symlink', [{ name: 'xray', mode: 0o120777 }]],
  ['symlink-sibling', [{ name: 'xray' }, { name: 'other', mode: 0o120777 }]], ['oversize', [{ name: 'xray', size: 128 * 1024 * 1024 + 1 }]],
  ['missing', [{ name: 'not-xray' }]], ['windows-device', [{ name: 'xray' }, { name: 'NUL.txt' }]],
]) test(`ZIP rejects ${label} without writing outside the archive`, async () => {
  await assert.rejects(extractCore(await zipFile(label, entries), 'xray'), code('XRAY_ARCHIVE_INVALID'));
});
test('bounded reads reject hardlinks, overlarge file, path escape and directory junctions', async () => {
  const dir = join(testRoot, 'reads'); await mkdir(dir); const path = join(dir, 'data'); await writeFile(path, 'bytes');
  await assert.rejects(readRegularFile(path, { maximum: 2 }), code('XRAY_PATH_INVALID'));
  await assert.rejects(safePath(dir, join(dir, '../escape'), { allowMissing: true }), code('XRAY_PATH_INVALID'));
  await link(path, join(dir, 'hardlink')); await assert.rejects(readRegularFile(path), code('XRAY_PATH_INVALID'));
  await symlink(dir, join(testRoot, 'junction'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(safePath(testRoot, join(testRoot, 'junction/data')), code('XRAY_PATH_INVALID'));
});
test('Windows legacy read requires explicit permission and never masks an existing corrupt v2', async () => {
  const dir = join(testRoot, 'legacy'); await pack(dir, 'win32-x64', true);
  await assert.rejects(verifyDirectory(dir, 'win32-x64'), code('XRAY_ASSET_MISSING'));
  assert.equal((await verifyDirectory(dir, 'win32-x64', { allowLegacyWindows: true })).manifestVersion, 1);
  await assert.rejects(verifyDirectory(dir, 'linux-x64', { allowLegacyWindows: true }), code('XRAY_ASSET_MISSING'));
  await writeFile(join(dir, 'manifest.runtime.json'), '{broken');
  await assert.rejects(verifyDirectory(dir, 'win32-x64', { allowLegacyWindows: true }), code('XRAY_MANIFEST_INVALID'));
});
test('runtime verifies hashes and exact package files; wrong platform and unwanted JSON fail', async () => {
  const dir = join(testRoot, 'valid-package'); await pack(dir, 'win32-x64');
  assert.equal((await verifyDirectory(dir, 'win32-x64')).entryProtocol, 'socks5');
  await assert.rejects(verifyDirectory(dir, 'linux-x64'), code('XRAY_ARCH_MISMATCH'));
  await writeFile(join(dir, 'xray.exe'), executable('linux-x64'));
  await assert.rejects(verifyDirectory(dir, 'win32-x64'), code('XRAY_INTEGRITY_FAILED'));
  const extra = join(testRoot, 'extra-package'); await pack(extra, 'win32-x64'); await writeFile(join(extra, 'development.json'), '{}');
  await assert.rejects(verifyDirectory(extra, 'win32-x64'), code('XRAY_PACKAGE_CONTENT_INVALID'));
});
test('POSIX executable mode rejects writable and setuid files', { skip: process.platform === 'win32' }, async () => {
  const path = join(testRoot, 'mode'); await writeFile(path, executable('linux-x64'), { mode: 0o755 });
  await chmod(path, 0o777); await assert.rejects(readRegularFile(path, { executable: true }), code('XRAY_EXEC_PERMISSION_DENIED'));
  await chmod(path, 0o4755); await assert.rejects(readRegularFile(path, { executable: true }), code('XRAY_EXEC_PERMISSION_DENIED'));
});
test('prepare rejects path/target mismatches and emits failure receipt on offline missing cache', async () => {
  await assert.rejects(prepareAssets({ target: 'win32-x64', stage: join(testRoot, 'linux-x64') }), code('XRAY_PATH_INVALID'));
  await assert.rejects(prepareAssets({ target: 'win32-arm64', stage: join(testRoot, 'win32-arm64') }), code('XRAY_PLATFORM_UNSUPPORTED'));
  const stage = join(DESKTOP_ROOT, 'release/xray-staging', `offline-${randomUUID()}`, 'linux-x64');
  await assert.rejects(prepareAssets({ target: 'linux-x64', stage, cache: join(PROJECT_ROOT, '.cache', `missing-${randomUUID()}`), offline: true, sourceCommit: commit }), code('XRAY_ASSET_MISSING'));
  const receipt = JSON.parse(await readFile(join(stage, 'prepare-receipt.json'))); assert.equal(receipt.status, 'FAIL'); assert.equal(existsSync(join(stage, 'package/xray/manifest.runtime.json')), false);
});
test('prepare never redownloads a mismatched cached archive or changes the source lock', async () => {
  const cache = join(PROJECT_ROOT, '.cache', `corrupt-${randomUUID()}`), a = source.assets['linux-x64'];
  const dir = join(cache, source.version, 'linux-x64', a.archiveSha256); await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'Xray-linux-64.zip'), 'wrong'); let requests = 0;
  await assert.rejects(prepareAssets({ target: 'linux-x64', stage: join(DESKTOP_ROOT, 'release/xray-staging', `corrupt-${randomUUID()}`, 'linux-x64'),
    cache, sourceCommit: commit, fetchImpl: async () => { requests++; throw Error('unexpected network'); } }), code('XRAY_INTEGRITY_FAILED'));
  assert.equal(requests, 0); assert.deepEqual(await readFile(join(DESKTOP_ROOT, 'resources/xray/manifest.json')), sourceBytes);
});
test('CLI requires explicit operation and target instead of guessing the host architecture', () => {
  const result = spawnSync(process.execPath, [join(DESKTOP_ROOT, 'scripts/prepare-xray.mjs')], { encoding: 'utf8', cwd: PROJECT_ROOT });
  assert.equal(result.status, 1); assert.equal(JSON.parse(result.stderr).errorCode, 'XRAY_ARGUMENT_INVALID');
});
test('bounded download retries a transport error, validates both hashes and leaves no partial asset', async () => {
  const bytes = executable('linux-x64'), archive = zip([{ name: 'xray', data: bytes }]);
  const localSource = structuredClone(source); localSource.assets['linux-x64'].archiveSha256 = sha256(archive); localSource.assets['linux-x64'].upstreamExecutableSha256 = sha256(bytes);
  const manifest = join(testRoot, 'download-source.json'); await writeFile(manifest, JSON.stringify(localSource));
  const stage = join(DESKTOP_ROOT, 'release/xray-staging', `download-${randomUUID()}`, 'linux-x64'), cache = join(PROJECT_ROOT, '.cache', `download-${randomUUID()}`);
  let attempts = 0;
  const receipt = await prepareAssets({ target: 'linux-x64', stage, cache, manifest, sourceCommit: commit,
    fetchImpl: async () => { if (++attempts === 1) throw new TypeError('synthetic transport failure'); return { ok: true, body: (async function* () { yield archive.subarray(0, 20); yield archive.subarray(20); })() }; } });
  assert.equal(attempts, 2); assert.equal(receipt.cacheHit, false);
  assert.deepEqual(await readFile(join(stage, 'upstream/xray')), bytes);
  assert.deepEqual(await readdir(join(cache, source.version, 'linux-x64', sha256(archive))), ['Xray-linux-64.zip']);
});
test('download hash failure never promotes an archive; HTTP 403 fails once with structured status', async () => {
  for (const mode of ['digest', 'http']) {
    const stage = join(DESKTOP_ROOT, 'release/xray-staging', `${mode}-${randomUUID()}`, 'linux-x64'), cache = join(PROJECT_ROOT, '.cache', `${mode}-${randomUUID()}`);
    let requests = 0;
    await assert.rejects(prepareAssets({ target: 'linux-x64', stage, cache, sourceCommit: commit,
      fetchImpl: async () => { requests++; return mode === 'digest'
        ? { ok: true, body: (async function* () { yield Buffer.from('invalid archive'); })() }
        : { ok: false, status: 403, body: { cancel: async () => {} } }; } }), code(mode === 'digest' ? 'XRAY_INTEGRITY_FAILED' : 'XRAY_DOWNLOAD_FAILED'));
    assert.equal(requests, 1);
    const failed = JSON.parse(await readFile(join(stage, 'prepare-receipt.json'))); assert.equal(failed.status, 'FAIL');
    if (mode === 'http') assert.equal(failed.statusCode, 403);
    assert.deepEqual(await readdir(join(cache, source.version, 'linux-x64', source.assets['linux-x64'].archiveSha256)), []);
    assert.equal(existsSync(join(stage, 'package/xray/manifest.runtime.json')), false);
  }
});
test('staging refuses a directory junction into another tree before writing any receipt', async () => {
  const real = join(testRoot, 'junction-target'); await mkdir(real);
  const redirect = join(DESKTOP_ROOT, 'release/xray-staging', `redirect-${randomUUID()}`);
  await symlink(real, redirect, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(prepareAssets({ target: 'linux-x64', stage: join(redirect, 'linux-x64'), offline: true }), code('XRAY_PATH_INVALID'));
  assert.deepEqual(await readdir(real), []);
});
test('developer-id finalize is explicitly unsupported and cannot be asserted through a display name', async () => {
  const stage = join(DESKTOP_ROOT, 'release/xray-staging', `developer-id-${randomUUID()}`, 'darwin-arm64');
  await mkdir(stage, { recursive: true });
  await assert.rejects(finalizeRuntimeManifest({ stage, hostProtocol: 2, entryProtocol: 'http', signingMode: 'developer-id' }),
    code('XRAY_SIGNING_MODE_UNSUPPORTED'));
  assert.deepEqual(await readdir(stage), []);
});

const requested = process.env.XRAY_TEST_TARGET;
if (requested) assert.ok(PLATFORM_KEYS.includes(requested), 'XRAY_TEST_TARGET must be an explicit supported target');
for (const key of requested ? [requested] : PLATFORM_KEYS) {
  const a = source.assets[key], archiveName = new URL(a.url).pathname.split('/').at(-1);
  const cachedInput = join(PROJECT_ROOT, '.xiaojiu/xray-cross-platform/assets', key, archiveName);
  if (requested) assert.ok(existsSync(cachedInput), 'Required target official archive is missing');
  test(`${key} real official archive prepares exact core into its isolated stage`, { skip: !existsSync(cachedInput), timeout: 120_000 }, async () => {
    const cache = join(PROJECT_ROOT, '.cache/xray-test', runId), dir = join(cache, source.version, key, a.archiveSha256);
    await mkdir(dir, { recursive: true }); await copyFile(cachedInput, join(dir, archiveName));
    const stage = join(testRoot, key), windowsNative = key === 'win32-x64' && process.platform === 'win32' && process.arch === 'x64';
    const receipt = await prepareAssets({ target: key, stage, cache, offline: true, sourceCommit: commit, buildWindowsHost: windowsNative });
    assert.equal(receipt.status, 'PREPARED'); assert.equal(receipt.cacheHit, true);
    const actual = await readFile(join(stage, 'upstream', a.executable)); assert.equal(sha256(actual), a.upstreamExecutableSha256);
    assert.equal(inspectExecutable(actual, key).bits, 64);
    assert.equal(existsSync(join(stage, 'package/xray/manifest.runtime.json')), false);
    await assert.rejects(prepareAssets({ target: key, stage, cache, offline: true, sourceCommit: commit }), e => e.code === 'EEXIST');
    if (!windowsNative) {
      assert.equal(receipt.host, null);
      await assert.rejects(finalizeRuntimeManifest({ stage, hostProtocol: targetContract(key).hostProtocolVersion,
        entryProtocol: targetContract(key).entryProtocol, signingMode: key.startsWith('darwin') ? 'ad-hoc' : 'none' }), e => e.code === 'ENOENT');
      assert.equal(existsSync(join(stage, 'package/xray/manifest.runtime.json')), false);
      if (key.startsWith('darwin')) {
        // Negative fixture only: a valid Mach-O header cannot establish a real signature.
        await writeFile(join(stage, 'package/xray/xray-host'), executable(key), { mode: 0o755 });
        await assert.rejects(finalizeRuntimeManifest({ stage, hostProtocol: 2, entryProtocol: 'http', signingMode: 'ad-hoc' }),
          code(process.platform === 'darwin' ? 'XRAY_SIGNATURE_INVALID' : 'XRAY_SIGNING_PLATFORM_MISMATCH'));
        assert.equal(existsSync(join(stage, 'package/xray/manifest.runtime.json')), false);
      }
      return;
    }
    assert.ok(receipt.host.sha256); const runtime = await finalizeRuntimeManifest({ stage, host: join(stage, 'host-build/XrayHost.exe'), hostProtocol: 1, entryProtocol: 'socks5' });
    assert.equal(runtime.core.sha256, a.upstreamExecutableSha256);
    assert.deepEqual((await readdir(join(stage, 'package/xray'))).sort(), ['LICENSE', 'NOTICE.txt', 'XrayHost.exe', 'manifest.runtime.json', 'xray.exe'].sort());
    const verified = await verifyDirectory(join(stage, 'package/xray'), key); assert.equal(verified.hostProtocolVersion, 1);
    const listener = createServer(); await new Promise(r => listener.listen(0, '127.0.0.1', r)); const port = listener.address().port; await new Promise(r => listener.close(r));
    const child = spawn(verified.hostPath, [verified.corePath, String(process.pid), String(port)], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP } });
    const closed = new Promise((r, reject) => { child.once('error', reject); child.once('exit', r); });
    try {
      const ready = new Promise((yes, no) => {
        let output = ''; const timer = setTimeout(() => no(Error('Owned host ready timeout')), 12_000);
        child.once('error', no); child.once('exit', () => { clearTimeout(timer); no(Error('Owned host early exit')); });
        child.stdout.on('data', b => { output += b; if (output.includes('\n')) { clearTimeout(timer); try { yes(JSON.parse(output.trim())); } catch (e) { no(e); } } });
      });
      child.stdin.write(`${JSON.stringify({ log: { loglevel: 'none' }, inbounds: [{ listen: '127.0.0.1', port, protocol: 'socks', settings: { auth: 'noauth', udp: false } }], outbounds: [{ protocol: 'blackhole' }] })}\n`);
      assert.equal((await ready).ready, true);
      await new Promise((yes, no) => {
        const socket = connect(port, '127.0.0.1'); socket.setTimeout(3000, () => { socket.destroy(); no(Error('Handshake timeout')); });
        socket.once('error', no); socket.once('connect', () => socket.write(Buffer.from([5, 1, 0])));
        socket.once('data', bytes => { socket.destroy(); try { assert.deepEqual([...bytes], [5, 0]); yes(); } catch (e) { no(e); } });
      });
      child.stdin.end();
      await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(Error('Host did not close')), 5000).unref())]);
    } finally { if (child.exitCode === null) child.kill(); await closed; }
  });
}
