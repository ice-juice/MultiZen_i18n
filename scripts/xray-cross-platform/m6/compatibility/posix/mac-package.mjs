/** Owned Mac A inventory, native binary inspection and explicit ad-hoc sealing. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, dirname, relative, resolve, isAbsolute, sep } from 'node:path';
import { machine } from 'node:os';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { reserveReceipt } from '../../../../../apps/desktop/scripts/xray/build-support.mjs';
import { BASELINE, BASELINE_VERSION, LOCKED_ELECTRON, requireNativeContext } from './contract.mjs';

export const hashBytes = value => createHash('sha256').update(value).digest('hex');
export async function hashFile(path) { const hash = createHash('sha256'); for await (const bytes of createReadStream(path)) hash.update(bytes); return hash.digest('hex'); }
export const inside = (root, path) => { const value = relative(resolve(root), resolve(path)); return !isAbsolute(value) && value !== '..' && !value.startsWith('..' + sep); };
export const inventoryHash = rows => hashBytes(JSON.stringify(rows));

/** Follow the old dependency's declared executable, without bypassing exports. */
export async function dependencyExecutable(desktop, packageName, binaryName) {
  const require = createRequire(join(desktop, 'package.json'));
  const metadataPath = require.resolve(packageName + '/package.json'), metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
  const bin = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.[binaryName];
  assert.equal(typeof bin, 'string', 'BASELINE_DEPENDENCY_EXECUTABLE_MISSING');
  const folder = dirname(metadataPath), executable = resolve(folder, bin);
  assert.ok(inside(folder, executable) && inside(resolve(desktop, '../..'), await realpath(executable)), 'BASELINE_DEPENDENCY_EXECUTABLE_ESCAPE');
  assert.ok((await lstat(executable)).isFile());
  return executable;
}

/** Resolve transitive packaging tools from their own pinned package owner. */
export async function oldBuilderDependencies(desktop) {
  const require = createRequire(join(desktop, 'package.json'));
  const builderPath = require.resolve('app-builder-lib/package.json'), builder = createRequire(builderPath);
  assert.ok(inside(resolve(desktop, '../..'), await realpath(builderPath)));
  assert.equal(JSON.parse(await readFile(builderPath, 'utf8')).version, '25.1.8');
  for (const name of ['plist', '@electron/asar', '@electron/osx-sign']) {
    assert.ok(inside(resolve(desktop, '../..'), await realpath(builder.resolve(name))), 'BASELINE_PACKAGING_DEPENDENCY_ESCAPE');
  }
  assert.equal(builder('@electron/osx-sign/package.json').version, '1.3.1');
  return builder;
}

export function machArchitectures(header) {
  if (header.length < 8) return [];
  const cpu = value => ({ 0x01000007: 'x64', 0x0100000c: 'arm64' })[value] ?? 'unsupported-' + value;
  const little = header.readUInt32LE(0);
  if ([0xfeedface, 0xfeedfacf].includes(little)) return [cpu(header.readUInt32LE(4))];
  const magic = header.readUInt32BE(0);
  if ([0xfeedface, 0xfeedfacf].includes(magic)) return [cpu(header.readUInt32BE(4))];
  if (![0xcafebabe, 0xcafebabf, 0xbebafeca, 0xbfbafeca].includes(magic)) return [];
  const read = [0xbebafeca, 0xbfbafeca].includes(magic) ? offset => header.readUInt32LE(offset) : offset => header.readUInt32BE(offset);
  const count = read(4), stride = [0xcafebabf, 0xbfbafeca].includes(magic) ? 32 : 20;
  assert.ok(count >= 1 && count <= 32 && header.length >= 8 + count * stride, 'INVALID_FAT_MACHO');
  return [...new Set(Array.from({ length: count }, (_, i) => cpu(read(8 + i * stride))))].sort();
}

export async function inventory(bundle, arch) {
  assert.equal(await realpath(bundle), resolve(bundle), 'BASELINE_BUNDLE_ALIAS');
  const rows = [];
  async function visit(path) {
    const metadata = await lstat(path), name = relative(bundle, path).split(sep).join('/') || '.';
    const row = { path: name, executeBits: metadata.mode & 0o111 };
    if (metadata.isSymbolicLink()) {
      const link = await readlink(path); assert.ok(!isAbsolute(link) && inside(bundle, await realpath(path)), 'BASELINE_LINK_ESCAPE');
      rows.push({ ...row, type: 'symlink', target: link });
    } else if (metadata.isDirectory()) {
      rows.push({ ...row, type: 'directory' });
      for (const entry of (await readdir(path)).sort()) await visit(join(path, entry));
    } else {
      assert.ok(metadata.isFile() && metadata.nlink === 1, 'BASELINE_SPECIAL_OR_HARDLINK_FILE');
      const file = await open(path, 'r'), header = Buffer.alloc(1032); let read;
      try { read = await file.read(header, 0, header.length, 0); } finally { await file.close(); }
      const architectures = machArchitectures(header.subarray(0, read.bytesRead));
      if (architectures.length) assert.ok(architectures.includes(arch), 'BASELINE_MACHO_WRONG_ARCH:' + name);
      if (name.endsWith('.node')) assert.ok(architectures.length, 'BASELINE_NATIVE_ADDON_NOT_MACHO:' + name);
      rows.push({ ...row, type: 'file', bytes: metadata.size, sha256: await hashFile(path), architectures });
    }
  }
  await visit(bundle); return rows.sort((a, b) => a.path.localeCompare(b.path));
}

export function assertSigningOnly(before, after) {
  const signature = name => name.split('/').includes('_CodeSignature');
  const old = new Map(before.map(row => [row.path, row]));
  const current = new Map(after.map(row => [row.path, row]));
  for (const [name, row] of old) {
    if (signature(name)) continue;
    const next = current.get(name); assert.ok(next, 'SIGNING_REMOVED_PAYLOAD:' + name);
    if (row.architectures?.length) {
      assert.equal(next.type, row.type); assert.equal(next.executeBits, row.executeBits); assert.deepEqual(next.architectures, row.architectures);
    } else assert.deepEqual(next, row, 'SIGNING_CHANGED_NON_MACHO_PAYLOAD:' + name);
  }
  for (const name of current.keys()) assert.ok(old.has(name) || signature(name), 'SIGNING_ADDED_NON_SIGNATURE_FILE:' + name);
}

export async function inspectMacPackage(bundle, sourceDesktop, arch) {
  const require = await oldBuilderDependencies(sourceDesktop);
  const plist = require('plist'), asar = require('@electron/asar');
  const info = plist.parse(await readFile(join(bundle, 'Contents/Info.plist'), 'utf8'));
  assert.equal(info.CFBundleIdentifier, 'com.multizen.desktop'); assert.equal(info.CFBundleShortVersionString, BASELINE_VERSION);
  assert.equal(info.CFBundleExecutable, 'MultiZen');
  const resources = join(bundle, 'Contents/Resources'), executable = join(bundle, 'Contents/MacOS', info.CFBundleExecutable);
  const asarPath = join(resources, 'app.asar'), packaged = JSON.parse(asar.extractFile(asarPath, 'package.json').toString());
  assert.equal(packaged.version, BASELINE_VERSION); assert.equal(packaged.productName, 'MultiZen');
  const main = String(packaged.main).replace(/^\.\//, ''); assert.equal(main, 'out/main/index.js');
  const mainSha256 = hashBytes(asar.extractFile(asarPath, main));
  assert.equal(mainSha256, await hashFile(join(sourceDesktop, 'out/main/index.js')), 'BASELINE_PACKAGED_MAIN_CHANGED');
  assert.deepEqual((await readdir(join(resources, 'xray'))).sort(), ['LICENSE', 'NOTICE.txt', 'manifest.json'], 'BASELINE_POSIX_XRAY_RESOURCE_SET_CHANGED');
  assert.equal(await hashFile(join(resources, 'xray/manifest.json')), await hashFile(join(sourceDesktop, 'resources/xray/manifest.json')));
  const sqlite = join(resources, 'app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node');
  const rows = await inventory(bundle, arch);
  assert.ok(rows.find(row => row.path === 'Contents/MacOS/MultiZen')?.architectures.includes(arch));
  return { executable, resources, sqlite, inventory: rows, evidence: { platformKey: 'darwin-' + arch, version: packaged.version,
    appId: info.CFBundleIdentifier, productName: packaged.productName, executableSha256: await hashFile(executable),
    appAsarSha256: await hashFile(asarPath), mainSha256, packagedSqliteSha256: await hashFile(sqlite),
    legacyXrayManifestSha256: await hashFile(join(resources, 'xray/manifest.json')), xrayNativeAssetsPresent: false,
    bundleInventorySha256: inventoryHash(rows), nativeMachOFiles: rows.filter(row => row.architectures?.length).map(row => ({ path: row.path, sha256: row.sha256, architectures: row.architectures })),
    scope: 'Complete genuine-source Mac application bytes; legacy POSIX Xray is unsupported and has no native core/host. Not a runtime or compatibility PASS.' } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ strict: true, options: { target: { type: 'string' }, desktop: { type: 'string' }, app: { type: 'string' }, receipt: { type: 'string' } } });
  requireNativeContext({ target: values.target, platform: process.platform, arch: process.arch, machine: machine(), node: process.versions.node, environment: process.env });
  assert.ok(values.target.startsWith('darwin-'));
  const desktop = await realpath(resolve(values.desktop)), bundle = await realpath(resolve(values.app));
  const source = resolve(desktop, '../..'), run = dirname(source), owner = JSON.parse(await readFile(join(run, 'owner.json'), 'utf8'));
  assert.equal(owner.baselineSourceCommit, BASELINE); assert.equal(owner.sourceDirectory, source);
  assert.equal(owner.verificationSourceCommit, process.env.GITHUB_SHA); assert.equal(owner.target, values.target);
  assert.equal(owner.kind, 'M6_PRIVATE_MAC_BASELINE'); assert.equal(owner.runId, process.env.GITHUB_RUN_ID);
  assert.equal(owner.runAttempt, process.env.GITHUB_RUN_ATTEMPT);
  assert.ok(inside(await realpath(process.env.RUNNER_TEMP), run) && /^m6-mac-a-/.test(relative(dirname(run), run)));
  assert.ok(inside(join(desktop, 'release'), bundle) && bundle.endsWith('.app'));
  const receipt = resolve(values.receipt); assert.equal(dirname(receipt), run);
  const require = await oldBuilderDependencies(desktop);
  const reservation = await reserveReceipt(receipt);
  const report = { status: 'RUNNING', identity: '-', tool: '@electron/osx-sign@1.3.1', developerIdTrusted: false,
    deltaAudit: 'File-level only: changes permitted in identified Mach-O files and _CodeSignature entries; ASAR/main/plist and other resources remain byte-identical. Mach-O code regions are not normalized or compared.' };
  try {
    await reservation.write(report);
    const before = await inspectMacPackage(bundle, desktop, process.arch); report.before = before.evidence; await reservation.write(report);
    const { signAsync } = require('@electron/osx-sign');
    await signAsync({ app: bundle, platform: 'darwin', version: LOCKED_ELECTRON, identity: '-', identityValidation: false,
      preAutoEntitlements: false, preEmbedProvisioningProfile: false,
      optionsForFile: () => ({ hardenedRuntime: false, timestamp: 'none' }) });
    const after = await inspectMacPackage(bundle, desktop, process.arch); assertSigningOnly(before.inventory, after.inventory);
    assert.equal(before.evidence.appAsarSha256, after.evidence.appAsarSha256); assert.equal(before.evidence.mainSha256, after.evidence.mainSha256);
    Object.assign(report, { status: 'ADHOC_SEALED_PENDING_NATIVE_VERIFY', after: after.evidence, sourceOrAsarPatched: false });
    await reservation.write(report);
  } catch (error) {
    report.status = 'FAIL_ADHOC_SEAL'; report.error = error.message; await reservation.write(report); throw error;
  } finally { await reservation.close(); }
}
