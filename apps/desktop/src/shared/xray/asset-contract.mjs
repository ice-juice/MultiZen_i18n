/** Shared build/runtime contract. Deliberately has no filesystem or Electron imports. */
export const PLATFORM_KEYS = Object.freeze(['win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']);
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const VERSION = /^\d{2}\.\d{1,2}\.\d{1,2}$/;
const ARCHIVE_NAMES = Object.freeze({
  'win32-x64': 'Xray-windows-64.zip', 'darwin-arm64': 'Xray-macos-arm64-v8a.zip',
  'darwin-x64': 'Xray-macos-64.zip', 'linux-x64': 'Xray-linux-64.zip',
  'linux-arm64': 'Xray-linux-arm64-v8a.zip',
});

export class AssetContractError extends Error {
  constructor(errorCode, detail = errorCode) { super(detail); this.name = 'AssetContractError'; this.errorCode = errorCode; }
}
function fail(code = 'XRAY_MANIFEST_INVALID') { throw new AssetContractError(code); }
function record(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail();
  const keys = Object.keys(value);
  if (keys.length !== fields.length || keys.some(key => !fields.includes(key)) || fields.some(key => !Object.hasOwn(value, key))) fail();
  return value;
}
function text(value, pattern) { if (typeof value !== 'string' || !pattern.test(value)) fail(); return value; }
function target(value) { if (!PLATFORM_KEYS.includes(value)) fail('XRAY_PLATFORM_UNSUPPORTED'); return value; }
export function platformKey(platform, arch) { return target(`${platform}-${arch}`); }
export function targetContract(key) {
  target(key);
  return key === 'win32-x64'
    ? { coreFile: 'xray.exe', hostFile: 'XrayHost.exe', hostProtocolVersion: 1, entryProtocol: 'socks5' }
    : { coreFile: 'xray', hostFile: 'xray-host', hostProtocolVersion: 2, entryProtocol: 'http' };
}
export function parseSourceManifest(input) {
  const value = record(input, ['schemaVersion', 'version', 'source', 'sourceTag', 'license', 'assets']);
  if (value.schemaVersion !== 2 || value.license !== 'MPL-2.0') fail();
  const version = text(value.version, VERSION);
  if (value.sourceTag !== `v${version}`) fail();
  text(value.source, /^https:\/\/github\.com\/XTLS\/Xray-core\/tree\/[0-9a-f]{40}$/);
  record(value.assets, PLATFORM_KEYS);
  const assets = {};
  for (const key of PLATFORM_KEYS) {
    const item = record(value.assets[key], ['url', 'archiveSha256', 'upstreamExecutableSha256', 'executable']);
    if (item.url !== `https://github.com/XTLS/Xray-core/releases/download/v${version}/${ARCHIVE_NAMES[key]}` || item.executable !== targetContract(key).coreFile) fail();
    assets[key] = { url: item.url, archiveSha256: text(item.archiveSha256, SHA256),
      upstreamExecutableSha256: text(item.upstreamExecutableSha256, SHA256), executable: item.executable };
  }
  return { schemaVersion: 2, version, source: value.source, sourceTag: value.sourceTag, license: 'MPL-2.0', assets };
}
export function selectAsset(manifest, platform, arch) {
  const clean = parseSourceManifest(manifest), key = platformKey(platform, arch);
  return { platformKey: key, version: clean.version, archiveName: ARCHIVE_NAMES[key], ...clean.assets[key] };
}
export function parseRuntimeManifest(input, expectedTarget) {
  target(expectedTarget);
  const value = record(input, ['schemaVersion', 'platformKey', 'version', 'sourceCommit', 'sourceManifestSha256', 'core', 'host', 'entryProtocol', 'signing']);
  if (value.schemaVersion !== 2) fail();
  target(value.platformKey);
  if (value.platformKey !== expectedTarget) fail('XRAY_ARCH_MISMATCH');
  const contract = targetContract(expectedTarget);
  record(value.core, ['file', 'sha256', 'upstreamSha256']);
  record(value.host, ['file', 'sha256', 'protocolVersion']);
  record(value.signing, ['mode']);
  if (value.core.file !== contract.coreFile || value.host.file !== contract.hostFile || value.host.protocolVersion !== contract.hostProtocolVersion || value.entryProtocol !== contract.entryProtocol) fail();
  if (!['none', 'ad-hoc', 'developer-id'].includes(value.signing.mode)) fail();
  if (expectedTarget.startsWith('darwin-') ? value.signing.mode === 'none' : value.signing.mode !== 'none') fail();
  return { schemaVersion: 2, platformKey: expectedTarget, version: text(value.version, VERSION),
    sourceCommit: text(value.sourceCommit, COMMIT), sourceManifestSha256: text(value.sourceManifestSha256, SHA256),
    core: { file: contract.coreFile, sha256: text(value.core.sha256, SHA256), upstreamSha256: text(value.core.upstreamSha256, SHA256) },
    host: { file: contract.hostFile, sha256: text(value.host.sha256, SHA256), protocolVersion: contract.hostProtocolVersion },
    entryProtocol: contract.entryProtocol, signing: { mode: value.signing.mode } };
}
export function parseLegacyWindowsManifests(input, hostInput) {
  const value = record(input, ['version', 'platform', 'architecture', 'url', 'archiveSha256', 'executableSha256', 'source', 'license']);
  record(hostInput, ['sha256']);
  const version = text(value.version, VERSION);
  if (value.platform !== 'win32' || value.architecture !== 'x64' || value.license !== 'MPL-2.0' || value.url !== `https://github.com/XTLS/Xray-core/releases/download/v${version}/Xray-windows-64.zip`) fail();
  if (value.source !== `https://github.com/XTLS/Xray-core/tree/v${version}` && !/^https:\/\/github\.com\/XTLS\/Xray-core\/tree\/[0-9a-f]{40}$/.test(value.source)) fail();
  text(value.archiveSha256, SHA256);
  return { version, platformKey: 'win32-x64', coreFile: 'xray.exe', coreSha256: text(value.executableSha256, SHA256),
    hostFile: 'XrayHost.exe', hostSha256: text(hostInput.sha256, SHA256), hostProtocolVersion: 1, entryProtocol: 'socks5' };
}

/** Reject unsupported executable formats before any spawn. Bounds are checked before every read. */
export function inspectExecutable(bytes, key) {
  target(key);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > 128 * 1024 * 1024) fail('XRAY_FORMAT_INVALID');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const bounds = (offset, length) => { if (!Number.isSafeInteger(offset) || offset < 0 || length < 0 || offset > bytes.length - length) fail('XRAY_FORMAT_INVALID'); };
  const u16 = offset => { bounds(offset, 2); return view.getUint16(offset, true); };
  const u32 = offset => { bounds(offset, 4); return view.getUint32(offset, true); };
  const u64 = offset => { bounds(offset, 8); const result = Number(view.getBigUint64(offset, true)); if (!Number.isSafeInteger(result)) fail('XRAY_FORMAT_INVALID'); return result; };
  const requireValue = condition => { if (!condition) fail('XRAY_FORMAT_INVALID'); };
  if (key === 'win32-x64') {
    bounds(0, 64); requireValue(u16(0) === 0x5a4d);
    const pe = u32(0x3c); bounds(pe, 24); requireValue(pe >= 64 && u32(pe) === 0x4550);
    if (u16(pe + 4) !== 0x8664) fail('XRAY_ARCH_MISMATCH');
    const optionalSize = u16(pe + 20), sections = u16(pe + 6);
    requireValue(optionalSize >= 112 && sections > 0 && (u16(pe + 22) & 2) !== 0);
    bounds(pe + 24, optionalSize); requireValue(u16(pe + 24) === 0x20b);
    bounds(pe + 24 + optionalSize, sections * 40);
    return { format: 'PE', bits: 64, architecture: 'x64', machine: 0x8664 };
  }
  const architecture = key.endsWith('-arm64') ? 'arm64' : 'x64';
  if (key.startsWith('darwin-')) {
    bounds(0, 32); requireValue(u32(0) === 0xfeedfacf);
    const machine = u32(4);
    if (machine !== (architecture === 'arm64' ? 0x100000c : 0x1000007)) fail('XRAY_ARCH_MISMATCH');
    requireValue(u32(12) === 2);
    const count = u32(16), size = u32(20); bounds(32, size);
    requireValue(count > 0 && count <= Math.floor(size / 8));
    let offset = 32;
    for (let i = 0; i < count; i++) {
      bounds(offset, 8); const commandSize = u32(offset + 4);
      requireValue(commandSize >= 8 && commandSize % 4 === 0 && offset + commandSize <= 32 + size);
      offset += commandSize;
    }
    requireValue(offset === 32 + size);
    return { format: 'Mach-O', bits: 64, architecture, machine };
  }
  bounds(0, 64); requireValue(u32(0) === 0x464c457f && bytes[4] === 2 && bytes[5] === 1 && bytes[6] === 1);
  const machine = u16(18);
  if (machine !== (architecture === 'arm64' ? 183 : 62)) fail('XRAY_ARCH_MISMATCH');
  requireValue([2, 3].includes(u16(16)) && u32(20) === 1 && u16(52) === 64);
  const phOffset = u64(32), phSize = u16(54), phCount = u16(56);
  requireValue(phCount > 0 && phSize >= 56); bounds(phOffset, phSize * phCount);
  for (let i = 0; i < phCount; i++) {
    const p = phOffset + i * phSize, fileOffset = u64(p + 8), fileSize = u64(p + 32);
    bounds(fileOffset, fileSize);
  }
  return { format: 'ELF', bits: 64, architecture, machine };
}
