/** Local fixtures test native-package refusal rules; no Mac acceptance claimed. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, link } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { machArchitectures, inventory, assertSigningOnly, dependencyExecutable, oldBuilderDependencies } from './mac-package.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const desktop = fileURLToPath(new URL('../../../../../apps/desktop/', import.meta.url));
const require = createRequire(join(desktop, 'package.json'));
function thin(cpu, little = true, bit64 = true) {
  const bytes = Buffer.alloc(32), write = little ? (value, offset) => bytes.writeUInt32LE(value, offset) : (value, offset) => bytes.writeUInt32BE(value, offset);
  write(bit64 ? 0xfeedfacf : 0xfeedface, 0); write(cpu, 4); return bytes;
}
function fat(cpus, little = false, bit64 = false) {
  const stride = bit64 ? 32 : 20, bytes = Buffer.alloc(8 + cpus.length * stride);
  const write = little ? (value, offset) => bytes.writeUInt32LE(value, offset) : (value, offset) => bytes.writeUInt32BE(value, offset);
  write(bit64 ? 0xcafebabf : 0xcafebabe, 0); write(cpus.length, 4);
  cpus.forEach((cpu, index) => write(cpu, 8 + index * stride)); return bytes;
}

test('Mach-O inspection distinguishes thin and universal CPU architectures in either byte order', () => {
  for (const little of [true, false]) {
    assert.deepEqual(machArchitectures(thin(0x01000007, little)), ['x64']);
    assert.deepEqual(machArchitectures(thin(0x0100000c, little)), ['arm64']);
    assert.deepEqual(machArchitectures(thin(7, little, false)), ['unsupported-7']);
    for (const bit64 of [true, false]) assert.deepEqual(machArchitectures(fat([0x01000007, 0x0100000c], little, bit64)), ['arm64', 'x64']);
  }
  assert.deepEqual(machArchitectures(Buffer.from('ordinary resource')), []);
});

test('truncated and impossible universal headers are refused', () => {
  const normal = fat([0x01000007, 0x0100000c]);
  assert.throws(() => machArchitectures(normal.subarray(0, normal.length - 1)), /INVALID_FAT_MACHO/);
  for (const count of [0, 33, 0xffffffff]) {
    const invalid = Buffer.from(normal); invalid.writeUInt32BE(count, 4);
    assert.throws(() => machArchitectures(invalid), /INVALID_FAT_MACHO/);
  }
});

test('package inventory rejects wrong architecture, non-Mach-O addons and hard links', async () => {
  const fixture = await mkdtemp(join(here, '.fixture-'));
  try {
    const bundle = join(fixture, 'A.app'); await mkdir(bundle);
    const addon = join(bundle, 'sqlite.node'); await writeFile(addon, thin(0x01000007));
    assert.equal((await inventory(bundle, 'x64')).length, 2);
    await assert.rejects(inventory(bundle, 'arm64'), /BASELINE_MACHO_WRONG_ARCH/);
    await writeFile(addon, Buffer.from('MZ non-native addon'));
    await assert.rejects(inventory(bundle, 'x64'), /BASELINE_NATIVE_ADDON_NOT_MACHO/);
    await writeFile(addon, thin(0x01000007)); await link(addon, join(bundle, 'alias.node'));
    await assert.rejects(inventory(bundle, 'x64'), /BASELINE_SPECIAL_OR_HARDLINK_FILE/);
  } finally { await rm(fixture, { recursive: true, force: true }); }
});

const payload = [
  { path: '.', type: 'directory', executeBits: 0o111 },
  { path: 'Contents/MacOS/MultiZen', type: 'file', executeBits: 0o111, bytes: 100, sha256: 'a', architectures: ['arm64'] },
  { path: 'Contents/Resources/app.asar', type: 'file', executeBits: 0, bytes: 300, sha256: 'b', architectures: [] },
  { path: 'Contents/Info.plist', type: 'file', executeBits: 0, bytes: 200, sha256: 'c', architectures: [] },
  { path: 'Contents/Frameworks/Current', type: 'symlink', executeBits: 0o111, target: 'A' },
];

test('file-level sealing audit allows identified Mach-O and CodeResources changes while preserving other payloads', () => {
  const after = structuredClone(payload); after[1].bytes = 120; after[1].sha256 = 'signed';
  after.push({ path: 'Contents/_CodeSignature', type: 'directory', executeBits: 0o111 },
    { path: 'Contents/_CodeSignature/CodeResources', type: 'file', executeBits: 0, bytes: 9, sha256: 'seal', architectures: [] });
  assertSigningOnly(payload, after);
});

test('sealing refuses ASAR/plist, architecture, permissions, symlink and added payload changes', () => {
  for (const mutate of [rows => { rows[2].sha256 = 'patched'; }, rows => { rows[3].sha256 = 'patched'; },
    rows => { rows[1].architectures = ['x64']; }, rows => { rows[1].executeBits = 0; },
    rows => { rows[4].target = 'B'; }, rows => rows.splice(2, 1),
    rows => rows.push({ path: 'Contents/Resources/xray/xray', type: 'file' })]) {
    const after = structuredClone(payload); mutate(after); assert.throws(() => assertSigningOnly(payload, after));
  }
});

test('old package metadata resolves the actual CLI even when exports forbids the direct path', async () => {
  assert.throws(() => require.resolve('electron-vite/bin/electron-vite.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  assert.equal(await dependencyExecutable(desktop, 'electron-vite', 'electron-vite'), join(dirname(require.resolve('electron-vite/package.json')), 'bin/electron-vite.js'));
  assert.equal(await dependencyExecutable(desktop, 'electron-builder', 'electron-builder'), require.resolve('electron-builder/cli.js'));
  const builder = await oldBuilderDependencies(desktop);
  assert.equal(typeof builder('plist').parse, 'function'); assert.equal(typeof builder('@electron/asar').extractFile, 'function');
  assert.equal(typeof builder('@electron/osx-sign').signAsync, 'function');
});
