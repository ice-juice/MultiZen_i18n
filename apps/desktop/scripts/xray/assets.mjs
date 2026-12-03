import { constants } from 'node:fs';
import { access, copyFile, lstat, mkdir, open, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import yauzl from 'yauzl';
import { AssetContractError, PLATFORM_KEYS, inspectExecutable, parseLegacyWindowsManifests,
  parseRuntimeManifest, parseSourceManifest, targetContract } from '../../src/shared/xray/asset-contract.mjs';

export const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const PROJECT_ROOT = resolve(DESKTOP_ROOT, '../..');
const MAX_BINARY = 128 * 1024 * 1024, MAX_MANIFEST = 64 * 1024;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function error(code, detail) { throw new AssetContractError(code, detail); }
function inside(root, value) { const part = relative(resolve(root), resolve(value)); return part !== '' && !part.startsWith(`..${sep}`) && part !== '..' && !isAbsolute(part); }
function targetCheck(key) { if (!PLATFORM_KEYS.includes(key)) error('XRAY_PLATFORM_UNSUPPORTED'); return targetContract(key); }
export async function safePath(root, path, { allowMissing = false } = {}) {
  const base = resolve(root), candidate = resolve(path);
  if (candidate !== base && !inside(base, candidate)) error('XRAY_PATH_INVALID');
  if ((await lstat(base)).isSymbolicLink()) error('XRAY_PATH_INVALID');
  let cursor = base;
  for (const component of relative(base, candidate).split(sep).filter(Boolean)) {
    cursor = join(cursor, component);
    try { if ((await lstat(cursor)).isSymbolicLink()) error('XRAY_PATH_INVALID'); }
    catch (e) { if (e.code === 'ENOENT' && allowMissing) return candidate; throw e; }
  }
  const canonicalRoot = await realpath(base), canonical = await realpath(candidate);
  if (canonical !== canonicalRoot && !inside(canonicalRoot, canonical)) error('XRAY_PATH_INVALID');
  return candidate;
}
export async function readRegularFile(path, { root = dirname(path), maximum = MAX_BINARY, executable = false } = {}) {
  await safePath(root, path);
  const initial = await lstat(path);
  if (!initial.isFile() || initial.nlink !== 1 || initial.size > maximum || initial.size < 1) error('XRAY_PATH_INVALID');
  if (executable && process.platform !== 'win32') {
    if (!(initial.mode & 0o111) || (initial.mode & 0o6022)) error('XRAY_EXEC_PERMISSION_DENIED');
    try { await access(path, constants.X_OK); } catch { error('XRAY_EXEC_PERMISSION_DENIED'); }
  }
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.dev !== initial.dev || before.ino !== initial.ino || before.size !== initial.size || before.nlink !== 1) error('XRAY_ASSET_CHANGED');
    const bytes = Buffer.alloc(before.size + 1); let position = 0;
    while (position < bytes.length) {
      const { bytesRead } = await handle.read(bytes, position, bytes.length - position, position);
      if (!bytesRead) break;
      position += bytesRead;
    }
    const after = await handle.stat(), current = await lstat(path);
    if (position !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino) error('XRAY_ASSET_CHANGED');
    return bytes.subarray(0, position);
  } finally { await handle.close(); }
}
async function jsonFile(path, root) {
  try { return JSON.parse((await readRegularFile(path, { root, maximum: MAX_MANIFEST })).toString('utf8')); }
  catch (e) { if (e.errorCode || e.code === 'ENOENT') throw e; error('XRAY_MANIFEST_INVALID'); }
}
async function atomicJson(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  await rename(temp, path);
}
async function run(file, args, { cwd, timeout = 60_000, env = process.env } = {}) {
  return new Promise((yes, no) => {
    const child = spawn(file, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let bytes = 0, stdout = '', stderr = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeout);
    const collect = (chunk, isError) => { bytes += chunk.length; if (bytes > 64 * 1024) { child.kill('SIGKILL'); return; } if (isError) stderr += chunk; else stdout += chunk; };
    child.stdout.on('data', b => collect(b, false)); child.stderr.on('data', b => collect(b, true));
    child.once('error', e => { clearTimeout(timer); no(e); });
    child.once('close', code => { clearTimeout(timer); if (code !== 0 || timedOut || bytes > 64 * 1024) no(new AssetContractError('XRAY_BUILD_FAILED', `Build child failed (${timedOut ? 'timeout' : code})`)); else yes({ stdout, stderr }); });
  });
}

function zipName(name) {
  if (typeof name !== 'string' || !name || name.includes('\\') || name.startsWith('/') || /[\x00-\x1f<>:"|?*]/.test(name)) error('XRAY_ARCHIVE_INVALID');
  const parts = name.replace(/\/$/, '').split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(p))) error('XRAY_ARCHIVE_INVALID');
  return name.toLowerCase();
}
/** Enumerate the entire central directory; materialize only the exact core. */
export async function extractCore(archive, member, { expectedSha256 } = {}) {
  if (!['xray', 'xray.exe'].includes(member)) error('XRAY_ARCHIVE_INVALID');
  const archiveBytes = await readRegularFile(archive);
  if (expectedSha256 && sha256(archiveBytes) !== expectedSha256) error('XRAY_INTEGRITY_FAILED');
  return new Promise((yes, no) => {
    yauzl.fromBuffer(archiveBytes, { lazyEntries: true, decodeStrings: true, validateEntrySizes: true, strictFileNames: true }, (openError, zip) => {
      if (openError) { no(new AssetContractError('XRAY_ARCHIVE_INVALID')); return; }
      let settled = false, core, count = 0, total = 0; const names = new Set();
      const reject = e => { if (settled) return; settled = true; zip.close(); no(e.errorCode ? e : new AssetContractError('XRAY_ARCHIVE_INVALID')); };
      zip.on('error', reject);
      zip.on('end', () => { if (settled) return; if (!core) { reject(new AssetContractError('XRAY_ARCHIVE_INVALID')); return; } settled = true; zip.close(); yes(core); });
      zip.on('entry', entry => {
        try {
          if (++count > 2048 || !Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0 || entry.uncompressedSize > MAX_BINARY) error('XRAY_ARCHIVE_INVALID');
          total += entry.uncompressedSize; if (total > 512 * 1024 * 1024) error('XRAY_ARCHIVE_INVALID');
          const name = zipName(entry.fileName), mode = (entry.externalFileAttributes >>> 16) & 0xffff, kind = mode & 0o170000;
          if (names.has(name) || (entry.generalPurposeBitFlag & 1) || ![0, 8].includes(entry.compressionMethod) || ![0, 0o100000, 0o040000].includes(kind)) error('XRAY_ARCHIVE_INVALID');
          names.add(name);
          if (entry.fileName !== member) { zip.readEntry(); return; }
          if (kind === 0o040000 || entry.uncompressedSize === 0) error('XRAY_ARCHIVE_INVALID');
          zip.openReadStream(entry, (streamError, stream) => {
            if (streamError) { reject(streamError); return; }
            const chunks = []; let size = 0;
            stream.on('error', reject);
            stream.on('data', chunk => { size += chunk.length; if (size > MAX_BINARY || size > entry.uncompressedSize) { stream.destroy(); reject(new AssetContractError('XRAY_ARCHIVE_INVALID')); } else chunks.push(chunk); });
            stream.on('end', () => { if (settled) return; if (size !== entry.uncompressedSize) { reject(new AssetContractError('XRAY_ARCHIVE_INVALID')); return; } core = Buffer.concat(chunks); zip.readEntry(); });
          });
        } catch (e) { reject(e); }
      });
      zip.readEntry();
    });
  });
}
async function download(url, expected, destination, { offline = false, fetchImpl = fetch } = {}) {
  try {
    const cached = await readRegularFile(destination);
    if (sha256(cached) !== expected) error('XRAY_INTEGRITY_FAILED');
    return { cacheHit: true };
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (offline) error('XRAY_ASSET_MISSING');
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(180_000), redirect: 'follow' });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const e = new AssetContractError('XRAY_DOWNLOAD_FAILED'); e.statusCode = response.status; throw e;
      }
      if (!response.body) error('XRAY_DOWNLOAD_FAILED');
      const chunks = []; let size = 0;
      for await (const chunk of response.body) { size += chunk.length; if (size > MAX_BINARY) error('XRAY_ARCHIVE_INVALID'); chunks.push(chunk); }
      const data = Buffer.concat(chunks);
      if (sha256(data) !== expected) error('XRAY_INTEGRITY_FAILED');
      const temp = `${destination}.${randomUUID()}.part`;
      await writeFile(temp, data, { flag: 'wx', mode: 0o600 });
      await rename(temp, destination);
      return { cacheHit: false };
    } catch (e) {
      last = e;
      if (e.errorCode && e.errorCode !== 'XRAY_DOWNLOAD_FAILED') throw e;
      if (e.statusCode && e.statusCode < 500 && e.statusCode !== 429) throw e;
    }
  }
  if (last?.errorCode) throw last;
  error('XRAY_DOWNLOAD_FAILED');
}
function receiptValue(value) {
  if (!value || value.schemaVersion !== 1 || value.status !== 'PREPARED' || !PLATFORM_KEYS.includes(value.target)) error('XRAY_MANIFEST_INVALID');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.sourceCommit) || !/^[0-9a-f]{64}$/.test(value.sourceManifestSha256)) error('XRAY_MANIFEST_INVALID');
  return value;
}

export async function prepareAssets({ target, stage, cache = join(PROJECT_ROOT, '.cache/xray'),
  manifest = join(DESKTOP_ROOT, 'resources/xray/manifest.json'), offline = false,
  sourceCommit, fetchImpl = fetch, buildWindowsHost = true } = {}) {
  const contract = targetCheck(target), stageRoot = join(DESKTOP_ROOT, 'release/xray-staging');
  if (!stage || !inside(stageRoot, stage)) error('XRAY_PATH_INVALID');
  const stageParts = relative(stageRoot, resolve(stage)).split(sep);
  if (stageParts.length !== 2 || !/^[a-zA-Z0-9_-]+$/.test(stageParts[0]) || stageParts[1] !== target) error('XRAY_PATH_INVALID');
  if (!inside(PROJECT_ROOT, cache)) error('XRAY_PATH_INVALID');
  await safePath(PROJECT_ROOT, stage, { allowMissing: true }); await safePath(PROJECT_ROOT, cache, { allowMissing: true });
  await mkdir(dirname(resolve(stage)), { recursive: true }); await mkdir(stage, { mode: 0o700 });
  const receiptPath = join(stage, 'prepare-receipt.json'); let phase = 'manifest';
  await atomicJson(receiptPath, { schemaVersion: 1, status: 'PREPARING', target });
  try {
    const raw = await readRegularFile(manifest, { root: PROJECT_ROOT, maximum: MAX_MANIFEST });
    let source; try { source = parseSourceManifest(JSON.parse(raw.toString('utf8'))); } catch (e) { if (e.errorCode) throw e; error('XRAY_MANIFEST_INVALID'); }
    const asset = source.assets[target];
    if (!sourceCommit) sourceCommit = (await run('git', ['rev-parse', 'HEAD'], { cwd: PROJECT_ROOT })).stdout.trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sourceCommit)) error('XRAY_MANIFEST_INVALID');
    const archiveDir = join(cache, source.version, target, asset.archiveSha256), archiveName = new URL(asset.url).pathname.split('/').at(-1), archive = join(archiveDir, archiveName);
    await safePath(PROJECT_ROOT, archive, { allowMissing: true }); await mkdir(archiveDir, { recursive: true, mode: 0o700 });
    phase = 'archive'; const downloaded = await download(asset.url, asset.archiveSha256, archive, { offline, fetchImpl });
    phase = 'extract'; const bytes = await extractCore(archive, contract.coreFile, { expectedSha256: asset.archiveSha256 });
    if (sha256(bytes) !== asset.upstreamExecutableSha256) error('XRAY_INTEGRITY_FAILED');
    const format = inspectExecutable(bytes, target);
    await mkdir(join(stage, 'upstream')); await mkdir(join(stage, 'package/xray'), { recursive: true });
    await writeFile(join(stage, 'upstream', contract.coreFile), bytes, { flag: 'wx', mode: 0o755 });
    await writeFile(join(stage, 'package/xray', contract.coreFile), bytes, { flag: 'wx', mode: 0o755 });
    await writeFile(join(stage, 'source-manifest.json'), raw, { flag: 'wx', mode: 0o600 });
    for (const filename of ['LICENSE', 'NOTICE.txt']) await copyFile(join(DESKTOP_ROOT, 'resources/xray', filename), join(stage, 'package/xray', filename), constants.COPYFILE_EXCL);
    let host = null;
    if (target === 'win32-x64' && buildWindowsHost) {
      if (process.platform !== 'win32' || process.arch !== 'x64') error('XRAY_HOST_BUILD_PLATFORM_MISMATCH');
      phase = 'host-build'; await mkdir(join(stage, 'host-build'));
      const compiler = join(process.env.WINDIR ?? 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
      const output = join(resolve(stage), 'host-build/XrayHost.exe'), sourcePath = join(DESKTOP_ROOT, 'resources/xray/XrayHost.cs');
      await run(compiler, ['/nologo', '/target:exe', '/platform:x64', '/optimize+', `/out:${output}`, sourcePath], { cwd: stage,
        env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: process.env.TEMP, TMP: process.env.TMP } });
      const hostBytes = await readRegularFile(output, { root: stage }); inspectExecutable(hostBytes, target);
      await copyFile(output, join(stage, 'package/xray/XrayHost.exe'), constants.COPYFILE_EXCL);
      host = { file: 'host-build/XrayHost.exe', sha256: sha256(hostBytes), sourceSha256: sha256(await readRegularFile(sourcePath)), protocolVersion: 1 };
    }
    const receipt = { schemaVersion: 1, status: 'PREPARED', target, version: source.version, sourceCommit,
      sourceManifestSha256: sha256(raw), asset: { ...asset }, format, host, cacheHit: downloaded.cacheHit,
      buildNode: process.versions.node, runtimeManifestWritten: false };
    await atomicJson(receiptPath, receipt); return receipt;
  } catch (e) {
    await atomicJson(receiptPath, { schemaVersion: 1, status: 'FAIL', target, phase, errorCode: e.errorCode ?? 'XRAY_PREPARE_FAILED', statusCode: e.statusCode ?? null });
    throw e;
  }
}

/** Called AFTER final inner signing, BEFORE the outer app seal. Never invokes codesign. */
export async function finalizeRuntimeManifest({ stage, directory = join(stage, 'package/xray'), host,
  hostProtocol, entryProtocol, signingMode = 'none' } = {}) {
  // Developer ID is a separate distribution enhancement. A certificate display
  // name is not an Apple trust-chain proof; refuse until that validation ships.
  if (signingMode === 'developer-id') error('XRAY_SIGNING_MODE_UNSUPPORTED');
  await safePath(PROJECT_ROOT, stage); await safePath(PROJECT_ROOT, directory);
  const receipt = receiptValue(await jsonFile(join(stage, 'prepare-receipt.json'), stage));
  const sourceRaw = await readRegularFile(join(stage, 'source-manifest.json'), { root: stage, maximum: MAX_MANIFEST });
  if (sha256(sourceRaw) !== receipt.sourceManifestSha256) error('XRAY_INTEGRITY_FAILED');
  const source = parseSourceManifest(JSON.parse(sourceRaw.toString('utf8'))), target = receipt.target, contract = targetCheck(target), asset = source.assets[target];
  if (source.version !== receipt.version || JSON.stringify(asset) !== JSON.stringify(receipt.asset)) error('XRAY_MANIFEST_INVALID');
  if (hostProtocol !== contract.hostProtocolVersion || entryProtocol !== contract.entryProtocol) error('XRAY_MANIFEST_INVALID');
  if (host && resolve(host) !== resolve(directory, contract.hostFile)) {
    const hostBytes = await readRegularFile(host, { root: PROJECT_ROOT, executable: process.platform !== 'win32' });
    inspectExecutable(hostBytes, target);
    try {
      const existing = await readRegularFile(join(directory, contract.hostFile), { root: directory, executable: true });
      if (sha256(existing) !== sha256(hostBytes)) error('XRAY_HOST_STAGING_CONFLICT');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      await writeFile(join(directory, contract.hostFile), hostBytes, { flag: 'wx', mode: 0o755 });
    }
  }
  const original = await readRegularFile(join(stage, 'upstream', contract.coreFile), { root: stage });
  if (sha256(original) !== asset.upstreamExecutableSha256) error('XRAY_INTEGRITY_FAILED');
  const coreBytes = await readRegularFile(join(directory, contract.coreFile), { root: directory, executable: true });
  const hostBytes = await readRegularFile(join(directory, contract.hostFile), { root: directory, executable: true });
  inspectExecutable(coreBytes, target); inspectExecutable(hostBytes, target);
  if (!target.startsWith('darwin-') && sha256(coreBytes) !== asset.upstreamExecutableSha256) error('XRAY_INTEGRITY_FAILED');
  const runtime = parseRuntimeManifest({ schemaVersion: 2, platformKey: target, version: source.version,
    sourceCommit: receipt.sourceCommit, sourceManifestSha256: receipt.sourceManifestSha256,
    core: { file: contract.coreFile, sha256: sha256(coreBytes), upstreamSha256: asset.upstreamExecutableSha256 },
    host: { file: contract.hostFile, sha256: sha256(hostBytes), protocolVersion: hostProtocol },
    entryProtocol, signing: { mode: signingMode } }, target);
  if (target.startsWith('darwin-')) {
    if (process.platform !== 'darwin') error('XRAY_SIGNING_PLATFORM_MISMATCH');
    const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
    for (const item of [runtime.core, runtime.host]) {
      const path = join(directory, item.file);
      try {
        await run('/usr/bin/codesign', ['--verify', '--strict', path], { cwd: directory, env });
        const description = await run('/usr/bin/codesign', ['--display', '--verbose=2', path], { cwd: directory, env });
        const adhoc = /(?:^|\n)Signature=adhoc(?:\r?\n|$)/.test(description.stderr);
        if (signingMode !== 'ad-hoc' || !adhoc) error('XRAY_SIGNATURE_INVALID');
        if (sha256(await readRegularFile(path, { root: directory, executable: true })) !== item.sha256) error('XRAY_ASSET_CHANGED');
      } catch (e) { if (e.errorCode === 'XRAY_ASSET_CHANGED') throw e; error('XRAY_SIGNATURE_INVALID'); }
    }
  }
  const runtimePath = join(directory, 'manifest.runtime.json');
  await safePath(PROJECT_ROOT, runtimePath, { allowMissing: true });
  await atomicJson(runtimePath, runtime);
  return runtime;
}

export async function verifyDirectory(directory, target, { allowLegacyWindows = false } = {}) {
  targetCheck(target); await safePath(PROJECT_ROOT, directory);
  let runtime, legacy = false;
  try { await lstat(join(directory, 'manifest.runtime.json')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; if (!(target === 'win32-x64' && allowLegacyWindows)) error('XRAY_ASSET_MISSING'); legacy = true; }
  if (legacy) {
    const old = parseLegacyWindowsManifests(await jsonFile(join(directory, 'manifest.json'), directory), await jsonFile(join(directory, 'host-integrity.json'), directory));
    runtime = { version: old.version, platformKey: target, core: { file: old.coreFile, sha256: old.coreSha256 }, host: { file: old.hostFile, sha256: old.hostSha256, protocolVersion: 1 }, entryProtocol: 'socks5' };
  } else runtime = parseRuntimeManifest(await jsonFile(join(directory, 'manifest.runtime.json'), directory), target);
  const expectedFiles = [runtime.core.file, runtime.host.file, 'LICENSE', 'NOTICE.txt', ...(legacy ? ['manifest.json', 'host-integrity.json'] : ['manifest.runtime.json'])].sort();
  if (JSON.stringify((await readdir(directory)).sort()) !== JSON.stringify(expectedFiles)) error('XRAY_PACKAGE_CONTENT_INVALID');
  for (const file of ['LICENSE', 'NOTICE.txt']) await readRegularFile(join(directory, file), { root: directory, maximum: 1024 * 1024 });
  for (const item of [runtime.core, runtime.host]) {
    const bytes = await readRegularFile(join(directory, item.file), { root: directory, executable: true });
    if (sha256(bytes) !== item.sha256) error('XRAY_INTEGRITY_FAILED'); inspectExecutable(bytes, target);
  }
  return { manifestVersion: legacy ? 1 : 2, platformKey: target, version: runtime.version,
    corePath: join(resolve(directory), runtime.core.file), hostPath: join(resolve(directory), runtime.host.file),
    hostProtocolVersion: runtime.host.protocolVersion, entryProtocol: runtime.entryProtocol, integrity: true };
}
