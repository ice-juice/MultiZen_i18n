/** Verify an isolated Windows x64 NSIS artifact without installing it or
 * starting the application UI. The only payload execution is Electron's
 * RunAsNode mode, after its fuse has been checked, for in-memory SQLite. */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { parseRuntimeManifest, parseSourceManifest } from '../../apps/desktop/src/shared/xray/asset-contract.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const desktop = join(repo, 'apps/desktop');
const stageRoot = join(desktop, 'release/automation-staging');
const reportRoot = join(desktop, 'release/verification');
const require = createRequire(join(desktop, 'package.json'));
const asar = require('@electron/asar');
const yaml = require('js-yaml');
const id = randomUUID();
const report = { schemaVersion: 1, id, startedAt: new Date().toISOString(), result: 'FAIL', checks: [],
  boundaries: ['NSIS payload extraction; the installer is never executed or installed',
    'Only the extracted application executable runs, with ELECTRON_RUN_AS_NODE=1 and its RunAsNode fuse verified first',
    'No GUI, browser, real model request or application startup; SQLite databases exist only in memory',
    'No network request or workspace dependency mutation; paths in this report are relative to the repository or extracted payload'] };
let temporary;
let temporaryReal;
let temporaryParentReal;
let sourceBindingHash;
const sourceBinding = join(desktop, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node');

class VerificationError extends Error {
  constructor(code) { super(code); this.code = code; }
}
function check(condition, code) { if (!condition) throw new VerificationError(code); }
function portable(path) { return relative(repo, path).split(sep).join('/'); }
function equalPath(a, b) { return resolve(a).toLowerCase() === resolve(b).toLowerCase(); }
function within(root, path, allowEqual = false) {
  const part = relative(resolve(root), resolve(path));
  return (allowEqual || part.length > 0) && !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`);
}
function argument(name) {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  check(index + 1 < process.argv.length && !process.argv[index + 1].startsWith('--'), 'INVALID_ARGUMENT');
  return process.argv[index + 1];
}
function manifestPath(value) {
  check(typeof value === 'string' && value.length > 0, 'INVALID_MANIFEST_PATH');
  return isAbsolute(value) ? resolve(value) : resolve(repo, value);
}
async function ownedStagePath(stage, path) {
  check(within(stage, path), 'ARTIFACT_OUTSIDE_STAGE');
  const canonical = await realpath(path);
  check(within(stage, canonical), 'ARTIFACT_LINK_OUTSIDE_STAGE');
  check(!(await lstat(path)).isSymbolicLink(), 'ARTIFACT_IS_LINK');
  return canonical;
}
async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
function bufferHash(buffer) { return createHash('sha256').update(buffer).digest('hex'); }
async function machine(path) {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(64);
    check((await file.read(header, 0, header.length, 0)).bytesRead === header.length && header.toString('ascii', 0, 2) === 'MZ', 'INVALID_PE_HEADER');
    const offset = header.readUInt32LE(0x3c);
    check(offset >= 64 && offset < 1024 * 1024, 'INVALID_PE_OFFSET');
    const signature = Buffer.alloc(6);
    check((await file.read(signature, 0, signature.length, offset)).bytesRead === signature.length && signature.readUInt32LE(0) === 0x4550, 'INVALID_PE_SIGNATURE');
    return signature.readUInt16LE(4);
  } finally { await file.close(); }
}
async function files(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    check(!entry.isSymbolicLink() && !(await lstat(path)).isSymbolicLink(), 'EXTRACTED_LINK_REJECTED');
    check(within(temporaryReal, await realpath(path)), 'EXTRACTED_PATH_OUTSIDE_TEMP');
    if (entry.isDirectory()) result.push(...await files(path));
    else if (entry.isFile()) result.push(path);
    else throw new VerificationError('UNEXPECTED_EXTRACTED_FILE_TYPE');
  }
  return result;
}
function childEnvironment() {
  // Do not inherit NODE_OPTIONS, NODE_PATH, credentials, Electron overrides or
  // application startup settings. The payload only needs standard Windows paths.
  const env = {};
  for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC']) if (process.env[key]) env[key] = process.env[key];
  env.PATH = `${dirname(process.execPath)};${join(process.env.SystemRoot ?? 'C:/Windows', 'System32')}`;
  env.TEMP = temporary; env.TMP = temporary;
  env.USERPROFILE = join(temporary, 'user');
  env.LOCALAPPDATA = join(temporary, 'user/AppData/Local');
  env.APPDATA = join(temporary, 'user/AppData/Roaming');
  return env;
}
async function run(executable, args, options = {}) {
  return new Promise((done, reject) => {
    const child = spawn(executable, args, { cwd: temporary, windowsHide: true, shell: false,
      env: { ...childEnvironment(), ...options.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', finished = false, stopCode;
    const finish = (error, value) => {
      if (finished) return;
      finished = true; clearTimeout(timer);
      error ? reject(error) : done(value);
    };
    const timer = setTimeout(() => { stopCode = 'CHILD_TIMEOUT'; child.kill(); }, options.timeoutMs ?? 120_000);
    const capture = key => chunk => {
      if (key === 'stdout') stdout += chunk.toString('utf8'); else stderr += chunk.toString('utf8');
      if (stdout.length + stderr.length > (options.maxOutputBytes ?? 16 * 1024 * 1024)) { stopCode = 'CHILD_OUTPUT_LIMIT'; child.kill(); }
    };
    child.stdout.on('data', capture('stdout')); child.stderr.on('data', capture('stderr'));
    child.once('error', () => finish(new VerificationError('CHILD_START_FAILED')));
    child.once('close', code => finish(stopCode ? new VerificationError(stopCode) : undefined, { code, stdout, stderr }));
  });
}
function inspectArchiveListing(text) {
  const separator = /^-{10,}\s*$/m.exec(text);
  check(separator, 'ARCHIVE_LISTING_UNRECOGNIZED');
  const entries = text.slice(separator.index + separator[0].length);
  check(!/^(?:Symbolic Link|Hard Link)\s*=/m.test(entries), 'ARCHIVE_LINK_REJECTED');
  const paths = [...entries.matchAll(/^Path = (.+)\r?$/gm)].map(match => match[1].trim());
  check(paths.length > 0, 'ARCHIVE_EMPTY');
  for (const item of paths) {
    const slash = item.replace(/\\/g, '/');
    check(!slash.startsWith('/') && !/^[a-zA-Z]:/.test(slash) && !slash.includes('\0') && !slash.includes(':')
      && !slash.split('/').includes('..'), 'ARCHIVE_UNSAFE_PATH');
  }
  check(paths.some(path => path.replace(/\\/g, '/') === 'MultiZen.exe'), 'ARCHIVE_APPLICATION_MISSING');
  check(paths.some(path => path.replace(/\\/g, '/') === 'resources/app.asar'), 'ARCHIVE_ASAR_MISSING');
  return paths.length;
}
async function runAsNodeEnabled(executable) {
  // Electron fuse wire v1: sentinel, version byte, fuse count, ASCII states.
  // RunAsNode is fuse 0. Unknown/disabled wire means do not launch the EXE.
  const bytes = await readFile(executable);
  const sentinel = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');
  const offset = bytes.indexOf(sentinel);
  check(offset >= 0 && bytes.indexOf(sentinel, offset + sentinel.length) < 0, 'ELECTRON_FUSE_SENTINEL_INVALID');
  const start = offset + sentinel.length;
  check(bytes[start] === 1 && bytes[start + 1] >= 1 && bytes[start + 1] <= 64, 'ELECTRON_FUSE_WIRE_UNSUPPORTED');
  check(bytes[start + 2] === 0x31, 'ELECTRON_RUN_AS_NODE_DISABLED');
  return { wireVersion: 1, runAsNodeEnabled: true };
}

const smokeSource = String.raw`
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const marker = 'MULTIZEN_INSTALLER_VERIFY_RESULT=';
try {
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(process.arch, 'x64');
  const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  assert.equal(process.versions.electron, input.electronVersion);
  const denied = () => { throw new Error('NETWORK_OR_CHILD_PROCESS_FORBIDDEN'); };
  for (const [name, methods] of Object.entries({ 'node:net': ['connect', 'createConnection'], 'node:tls': ['connect'],
    'node:http': ['request', 'get'], 'node:https': ['request', 'get'], 'node:dns': ['lookup', 'resolve'],
    'node:child_process': ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] })) {
    const api = require(name); for (const method of methods) api[method] = denied;
  }
  globalThis.fetch = denied;
  const sqlite = [];
  for (const item of input.sqlite) {
    const moduleRoot = path.join(input.payload, item.moduleRoot);
    const native = path.join(input.payload, item.native);
    const metadata = JSON.parse(fs.readFileSync(path.join(moduleRoot, 'package.json'), 'utf8'));
    assert.equal(metadata.name, 'better-sqlite3'); assert.equal(metadata.version, item.version);
    const Database = require(moduleRoot);
    const db = new Database(':memory:', { nativeBinding: native });
    try {
      db.exec('CREATE TABLE fixture (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
      db.prepare('INSERT INTO fixture(value) VALUES (?)').run('中文SQLite验包');
      assert.equal(db.prepare('SELECT value FROM fixture WHERE id=1').pluck().get(), '中文SQLite验包');
      assert.throws(db.transaction(() => { db.prepare('INSERT INTO fixture(value) VALUES (?)').run('rollback'); throw new Error('ROLLBACK'); }));
      assert.equal(db.prepare('SELECT count(*) FROM fixture').pluck().get(), 1);
      sqlite.push({ module: item.moduleRoot, version: metadata.version, sqliteVersion: db.prepare('SELECT sqlite_version()').pluck().get(),
        unicodeRoundTrip: true, transactionRollback: true });
    } finally { db.close(); }
  }
  process.stdout.write(marker + JSON.stringify({ ok: true, electron: process.versions.electron, node: process.versions.node,
    modulesAbi: process.versions.modules, architecture: process.arch, sqlite, guiStarted: false, networkAllowed: false }) + '\n');
} catch {
  process.stdout.write(marker + JSON.stringify({ ok: false, code: 'SQLITE_RUNTIME_SMOKE_FAILED' }) + '\n');
  process.exitCode = 1;
}
`;

try {
  check(process.platform === 'win32' && process.arch === 'x64', 'WINDOWS_X64_REQUIRED');
  const suppliedManifest = argument('--manifest');
  const manifestFile = suppliedManifest ? resolve(suppliedManifest) : join(stageRoot, 'latest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  const expectedVersion = argument('--expected-version') ?? JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8')).version;
  check(typeof expectedVersion === 'string' && /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(expectedVersion), 'INVALID_EXPECTED_VERSION');
  check(manifest.version === expectedVersion, 'MANIFEST_VERSION_MISMATCH');
  check(manifest.installer && manifest.installer.architecture === 'x64' && Number.isSafeInteger(manifest.installer.bytes)
    && /^[a-f0-9]{64}$/.test(manifest.installer.sha256 ?? ''), 'INSTALLER_MANIFEST_REQUIRED');
  const stage = await realpath(manifestPath(manifest.stage));
  const stageRootReal = await realpath(stageRoot);
  check(within(stageRootReal, stage) && /^[a-f0-9-]{36}$/i.test(basename(stage)), 'STAGE_OUTSIDE_OWNED_ROOT');
  const output = await ownedStagePath(stage, manifestPath(manifest.output));
  const builtExe = await ownedStagePath(stage, manifestPath(manifest.executable));
  const builtPayload = dirname(builtExe);
  check(within(output, builtPayload), 'PAYLOAD_OUTSIDE_OUTPUT');
  const installer = await ownedStagePath(stage, manifestPath(manifest.installer.path));
  check(within(output, installer), 'INSTALLER_OUTSIDE_OUTPUT');
  check((await stat(installer)).size === manifest.installer.bytes, 'INSTALLER_SIZE_MISMATCH');
  check(await sha256(installer) === manifest.installer.sha256, 'INSTALLER_SHA256_MISMATCH');
  check(await sha256(builtExe) === manifest.executableSha256, 'BUILT_EXE_MANIFEST_MISMATCH');
  sourceBindingHash = await sha256(sourceBinding);
  report.version = expectedVersion;
  report.artifact = { file: portable(installer), bytes: manifest.installer.bytes, sha256: manifest.installer.sha256,
    installerPeMachine: `0x${(await machine(installer)).toString(16)}` };
  report.stage = portable(stage);
  report.checks.push('Installer SHA-256 and byte size match the build manifest');

  temporaryParentReal = await realpath(tmpdir());
  temporary = await mkdtemp(join(temporaryParentReal, 'multizen-installer-verify-'));
  temporaryReal = await realpath(temporary);
  check(within(temporaryParentReal, temporaryReal) && basename(temporaryReal).startsWith('multizen-installer-verify-'), 'UNSAFE_TEMPORARY_ROOT');
  for (const path of ['user/AppData/Local', 'user/AppData/Roaming', 'payload']) await mkdir(join(temporary, path), { recursive: true });
  const payload = join(temporary, 'payload');
  const sevenZip = join(desktop, 'node_modules/7zip-bin/win/x64/7za.exe');
  const listing = await run(sevenZip, ['l', '-slt', '-sccUTF-8', installer]);
  check(listing.code === 0 || listing.code === 1, 'ARCHIVE_LIST_FAILED');
  const listedEntries = inspectArchiveListing(listing.stdout);
  const extraction = await run(sevenZip, ['x', installer, `-o${payload}`, '-y', '-bso0', '-bsp0', '-sccUTF-8']);
  check(extraction.code === 0 || extraction.code === 1, 'ARCHIVE_EXTRACTION_FAILED');
  const extractedFiles = await files(payload);
  report.extraction = { listedEntries, extractedFiles: extractedFiles.length, listExitCode: listing.code, extractExitCode: extraction.code,
    warningPresent: !!listing.stderr.trim() || !!extraction.stderr.trim() };
  report.checks.push('NSIS embedded payload extracted into a verified temporary directory without running the installer');

  const payloadExe = join(payload, 'MultiZen.exe');
  const payloadAsar = join(payload, 'resources/app.asar');
  const builtAsar = join(builtPayload, 'resources/app.asar');
  const asarHash = await sha256(payloadAsar);
  check(await sha256(payloadExe) === manifest.executableSha256, 'PAYLOAD_EXE_MISMATCH');
  check(asarHash === await sha256(builtAsar), 'PAYLOAD_ASAR_MISMATCH');
  check(await machine(payloadExe) === 0x8664, 'APPLICATION_NOT_AMD64');
  const packageInfo = JSON.parse(asar.extractFile(payloadAsar, 'package.json').toString('utf8'));
  check(packageInfo.version === expectedVersion && packageInfo.name === '@multizen/desktop' && packageInfo.productName === 'MultiZen', 'PACKAGED_METADATA_MISMATCH');
  // @electron/asar's filesystem lookup splits on the host path separator.
  const packedSourceHash = bufferHash(asar.extractFile(payloadAsar, join('out', 'main', 'index.js')));
  check(packedSourceHash === manifest.sourceSha256, 'PACKAGED_MAIN_SOURCE_MISMATCH');
  report.payload = { executableSha256: manifest.executableSha256, asarSha256: asarHash, mainSourceSha256: packedSourceHash, architecture: 'AMD64' };
  report.checks.push('Payload EXE and ASAR equal the built application; packaged version and main bundle match the candidate');

  const updatePath = join(payload, 'resources/app-update.yml');
  const updateText = await readFile(updatePath, 'utf8');
  const update = yaml.load(updateText, { schema: yaml.JSON_SCHEMA });
  check(update?.provider === 'github' && update.owner === 'ice-juice' && update.repo === 'MultiZen_i18n', 'UPDATE_REPOSITORY_MISMATCH');
  check(await sha256(updatePath) === await sha256(join(builtPayload, 'resources/app-update.yml')), 'UPDATE_PAYLOAD_MISMATCH');
  report.update = { provider: update.provider, owner: update.owner, repo: update.repo };
  report.checks.push('Packaged updater targets ice-juice/MultiZen_i18n');

  const licensePath = join(payload, 'resources/LICENSE');
  const license = await readFile(licensePath, 'utf8');
  check(license.includes('MIT License') && license.includes('Copyright (c) 2023 oboshto')
    && license.includes('Copyright (c) 2026 ice-juice'), 'APPLICATION_LICENSE_NOTICE_MISSING');
  check(await sha256(licensePath) === await sha256(join(repo, 'LICENSE')), 'APPLICATION_LICENSE_MISMATCH');
  report.checks.push('Packaged MIT license preserves the original and current maintainer copyright notices');

  const xray = join(payload, 'resources/xray');
  const runtimePath = join(xray, 'manifest.runtime.json');
  const pin = parseRuntimeManifest(JSON.parse(await readFile(runtimePath, 'utf8')), 'win32-x64');
  const sourcePath = join(desktop, 'resources/xray/manifest.json');
  const sourcePin = parseSourceManifest(JSON.parse(await readFile(sourcePath, 'utf8')));
  check(pin.version === sourcePin.version && pin.sourceManifestSha256 === await sha256(sourcePath), 'XRAY_MANIFEST_MISMATCH');
  check(pin.core.sha256 === sourcePin.assets['win32-x64'].upstreamExecutableSha256 && pin.core.upstreamSha256 === pin.core.sha256, 'XRAY_UPSTREAM_HASH_MISMATCH');
  check(JSON.stringify((await readdir(xray)).sort()) === JSON.stringify(['LICENSE', 'NOTICE.txt', 'XrayHost.exe', 'manifest.runtime.json', 'xray.exe'].sort()), 'XRAY_PACKAGE_CONTENT_INVALID');
  for (const file of ['manifest.runtime.json', 'xray.exe', 'XrayHost.exe', 'LICENSE', 'NOTICE.txt']) {
    check(await sha256(join(xray, file)) === await sha256(join(builtPayload, 'resources/xray', file)), 'XRAY_PAYLOAD_MISMATCH');
  }
  check(await sha256(join(xray, 'xray.exe')) === pin.core.sha256, 'XRAY_BINARY_HASH_MISMATCH');
  check(await sha256(join(xray, 'XrayHost.exe')) === pin.host.sha256, 'XRAY_HOST_HASH_MISMATCH');
  check(await machine(join(xray, 'xray.exe')) === 0x8664 && await machine(join(xray, 'XrayHost.exe')) === 0x8664, 'XRAY_NOT_AMD64');
  check(/Mozilla Public License Version 2/.test(await readFile(join(xray, 'LICENSE'), 'utf8'))
    && /Corresponding source/.test(await readFile(join(xray, 'NOTICE.txt'), 'utf8')), 'XRAY_LICENSE_MISSING');
  check((await stat(join(payload, 'resources/tray/icon.ico'))).size > 0, 'TRAY_ICON_MISSING');
  report.xray = { version: pin.version, architecture: 'AMD64', sourceCommit: pin.sourceCommit,
    sourceManifestSha256: pin.sourceManifestSha256, executableSha256: pin.core.sha256, hostSha256: pin.host.sha256 };
  report.checks.push('Xray and its process host match pinned hashes and AMD64 headers; required notices and tray resource exist');

  const nativeFiles = extractedFiles.filter(path => path.endsWith('.node'));
  const listedNatives = asar.listPackage(payloadAsar).filter(path => path.endsWith('.node'))
    .map(path => path.replace(/^[\\/]+/, '').replace(/\\/g, '/'));
  for (const native of listedNatives)
    check(nativeFiles.some(path => relative(join(payload, 'resources/app.asar.unpacked'), path).split(sep).join('/') === native), 'ASAR_NATIVE_PAYLOAD_MISSING');
  check(nativeFiles.some(path => basename(path) === 'better_sqlite3.node'), 'SQLITE_NATIVE_MISSING');
  check(nativeFiles.some(path => basename(path).toLowerCase().includes('impit')), 'IMPIT_NATIVE_MISSING');
  const sqlite = [];
  report.nativeModules = [];
  for (const native of nativeFiles) {
    check(await machine(native) === 0x8664, 'NATIVE_MODULE_NOT_AMD64');
    const local = relative(payload, native);
    const hash = await sha256(native);
    check(hash === await sha256(join(builtPayload, local)), 'NATIVE_PAYLOAD_MISMATCH');
    report.nativeModules.push({ file: local.split(sep).join('/'), sha256: hash, architecture: 'AMD64' });
    if (basename(native) === 'better_sqlite3.node') {
      const moduleRoot = dirname(dirname(dirname(native)));
      const metadata = JSON.parse(await readFile(join(moduleRoot, 'package.json'), 'utf8'));
      check(metadata.name === 'better-sqlite3' && manifest.nativeModules.some(item => item.name === metadata.name && item.version === metadata.version && item.sha256 === hash), 'SQLITE_NATIVE_MANIFEST_MISMATCH');
      sqlite.push({ moduleRoot: relative(payload, moduleRoot).split(sep).join('/'), native: local.split(sep).join('/'), version: metadata.version });
    }
  }
  report.checks.push('Every extracted native module is AMD64 and equals the built payload; SQLite hashes match the stage manifest');

  report.electronFuses = await runAsNodeEnabled(payloadExe);
  const smokeFile = join(temporary, 'sqlite-smoke.cjs');
  const inputFile = join(temporary, 'sqlite-input.json');
  await writeFile(smokeFile, smokeSource, 'utf8');
  await writeFile(inputFile, JSON.stringify({ payload, electronVersion: manifest.electronVersion, sqlite }), 'utf8');
  const smoke = await run(payloadExe, [smokeFile, inputFile], { env: { ELECTRON_RUN_AS_NODE: '1' }, timeoutMs: 30_000, maxOutputBytes: 64 * 1024 });
  const lines = smoke.stdout.split(/\r?\n/).filter(line => line.startsWith('MULTIZEN_INSTALLER_VERIFY_RESULT='));
  check(smoke.code === 0 && lines.length === 1, 'SQLITE_RUNTIME_PROCESS_FAILED');
  const runtime = JSON.parse(lines[0].slice('MULTIZEN_INSTALLER_VERIFY_RESULT='.length));
  check(runtime.ok === true && runtime.electron === manifest.electronVersion && runtime.architecture === 'x64'
    && runtime.sqlite?.length === sqlite.length && runtime.guiStarted === false, 'SQLITE_RUNTIME_RESULT_INVALID');
  report.runtime = runtime;
  report.checks.push('Extracted Electron RunAsNode loads every packaged SQLite binding and passes in-memory Unicode and rollback checks');
  check(await sha256(sourceBinding) === sourceBindingHash, 'WORKSPACE_NATIVE_CHANGED');
  report.workspaceNativeBindingPreserved = true;
  report.result = 'PASS';
} catch (error) {
  report.result = 'FAIL';
  report.error = { code: error instanceof VerificationError ? error.code : 'VERIFICATION_FAILED' };
  process.exitCode = 1;
} finally {
  if (temporary) {
    try {
      const current = await realpath(temporary);
      check(equalPath(current, temporaryReal) && within(temporaryParentReal, current)
        && basename(current).startsWith('multizen-installer-verify-') && !(await lstat(temporary)).isSymbolicLink(), 'UNSAFE_CLEANUP_TARGET');
      await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      report.temporaryRemoved = true;
    } catch {
      report.result = 'FAIL'; report.cleanupError = { code: 'TEMPORARY_CLEANUP_FAILED' }; process.exitCode = 1;
    }
  }
  report.finishedAt = new Date().toISOString();
  await mkdir(reportRoot, { recursive: true });
  const reportPath = join(reportRoot, `installer-${report.version ?? 'unknown'}-${id}.json`);
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  await writeFile(join(reportRoot, 'latest.json'), JSON.stringify({ report: portable(reportPath), result: report.result,
    version: report.version, finishedAt: report.finishedAt }, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ result: report.result, version: report.version, report: portable(reportPath), error: report.error }));
}
