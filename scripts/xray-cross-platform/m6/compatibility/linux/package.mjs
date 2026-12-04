/** Read-only inventory of genuine old Linux A and its exact sandbox-helper delta. */
import assert from 'node:assert/strict';
import { open, lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, dirname, resolve, relative, sep, isAbsolute } from 'node:path';
import { hashBytes, hashFile, inside, inventoryHash } from '../posix/mac-package.mjs';
import { BASELINE_VERSION } from '../posix/contract.mjs';
import { EXECUTABLE_NAME, ELF_MACHINES } from './contract.mjs';

export function elfArchitecture(header) {
  if (header.length < 4 || !header.subarray(0, 4).equals(Buffer.from([0x7f, 69, 76, 70]))) return null;
  assert.ok(header.length >= 64 && header[4] === 2 && header[5] === 1 && header[6] === 1, 'NATIVE_ELF64_LITTLE_ENDIAN_REQUIRED');
  assert.ok([2, 3].includes(header.readUInt16LE(16)), 'EXECUTABLE_OR_SHARED_ELF_REQUIRED');
  const machine = header.readUInt16LE(18); return Object.keys(ELF_MACHINES).find(key => ELF_MACHINES[key] === machine) ?? 'unsupported-' + machine;
}
export async function linuxInventory(directory, target) {
  assert.ok(ELF_MACHINES[target]); assert.equal(await realpath(directory), resolve(directory)); const rows = [];
  async function visit(path) {
    const info = await lstat(path), name = relative(directory, path).split(sep).join('/') || '.';
    const row = { path: name, mode: info.mode & 0o7777, uid: info.uid, gid: info.gid };
    if (info.isSymbolicLink()) { const link = await readlink(path); assert.ok(!isAbsolute(link) && inside(directory, await realpath(path)), 'LINUX_PACKAGE_LINK_ESCAPE'); rows.push({ ...row, type: 'symlink', target: link }); }
    else if (info.isDirectory()) { rows.push({ ...row, type: 'directory' }); for (const child of (await readdir(path)).sort()) await visit(join(path, child)); }
    else {
      assert.ok(info.isFile() && info.nlink === 1, 'LINUX_PACKAGE_SPECIAL_OR_HARDLINK');
      const handle = await open(path, 'r'), bytes = Buffer.alloc(64); let count;
      try { count = (await handle.read(bytes, 0, 64, 0)).bytesRead; } finally { await handle.close(); }
      const architecture = elfArchitecture(bytes.subarray(0, count)); if (architecture) assert.equal(architecture, target, 'LINUX_PACKAGE_WRONG_ARCH:' + name);
      if (name.endsWith('.node')) assert.equal(architecture, target, 'LINUX_NATIVE_ADDON_NOT_ELF:' + name);
      rows.push({ ...row, type: 'file', bytes: info.size, sha256: await hashFile(path), architecture });
    }
  }
  await visit(directory); return rows.sort((a, b) => a.path.localeCompare(b.path));
}
export function assertHelperMetadataOnly(before, after) {
  assert.equal(before.length, after.length); const rows = new Map(after.map(row => [row.path, row]));
  for (const row of before) {
    const current = rows.get(row.path); assert.ok(current, 'BASELINE_PACKAGE_ENTRY_REMOVED');
    if (row.path !== 'chrome-sandbox') assert.deepEqual(current, row, 'NON_HELPER_PACKAGE_CHANGED:' + row.path);
    else { assert.equal(current.uid, 0); assert.equal(current.gid, 0); assert.equal(current.mode, 0o4755);
      assert.deepEqual({ ...current, uid: row.uid, gid: row.gid, mode: row.mode }, row, 'HELPER_CONTENT_CHANGED'); }
  }
}
export async function inspectLinuxPackage(directory, sourceDesktop, target) {
  const require = createRequire(join(sourceDesktop, 'package.json')), builderPath = require.resolve('app-builder-lib/package.json');
  assert.ok(inside(resolve(sourceDesktop, '../..'), await realpath(builderPath))); const builder = createRequire(builderPath);
  assert.equal(builder('./package.json').version, '25.1.8');
  const config = builder('js-yaml').load(await readFile(join(sourceDesktop, 'electron-builder.yml'), 'utf8'));
  assert.equal(config.appId, 'com.multizen.desktop'); assert.equal(config.electronVersion, '33.2.0');
  const asar = builder('@electron/asar'), resources = join(directory, 'resources'), asarPath = join(resources, 'app.asar');
  const metadata = JSON.parse(asar.extractFile(asarPath, 'package.json').toString());
  assert.equal(metadata.version, BASELINE_VERSION); assert.equal(metadata.name, '@multizen/desktop'); assert.equal(metadata.productName, 'MultiZen');
  assert.equal(String(metadata.main).replace(/^\.\//, ''), 'out/main/index.js');
  const mainSha256 = hashBytes(asar.extractFile(asarPath, 'out/main/index.js')); assert.equal(mainSha256, await hashFile(join(sourceDesktop, 'out/main/index.js')));
  assert.deepEqual((await readdir(join(resources, 'xray'))).sort(), ['LICENSE', 'NOTICE.txt', 'manifest.json']);
  for (const name of ['LICENSE', 'NOTICE.txt', 'manifest.json']) assert.equal(await hashFile(join(resources, 'xray', name)), await hashFile(join(sourceDesktop, 'resources/xray', name)));
  const executable = join(directory, EXECUTABLE_NAME), helper = join(directory, 'chrome-sandbox'), sqlite = join(resources, 'app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node');
  const rows = await linuxInventory(directory, target), main = rows.find(row => row.path === EXECUTABLE_NAME), sandbox = rows.find(row => row.path === 'chrome-sandbox');
  assert.equal(main?.architecture, target); assert.ok(main.mode & 0o111); assert.equal(sandbox?.architecture, target);
  return { executable, helper, sqlite, resources, inventory: rows, evidence: { platformKey: target, version: metadata.version, productName: metadata.productName,
    appId: config.appId, executableName: EXECUTABLE_NAME, executableSha256: await hashFile(executable), appAsarSha256: await hashFile(asarPath), mainSha256,
    packagedSqliteSha256: await hashFile(sqlite), helperSha256: await hashFile(helper), helperMetadata: sandbox,
    legacyXrayManifestSha256: await hashFile(join(resources, 'xray/manifest.json')), xrayNativeAssetsPresent: false, bundleInventorySha256: inventoryHash(rows),
    nativeElfFiles: rows.filter(row => row.architecture).map(({ path, sha256, architecture }) => ({ path, sha256, architecture })),
    scope: 'Genuine old-source Linux payload and native binary identities; does not establish GUI, keyring, sandbox runtime or compatibility acceptance.' } };
}
