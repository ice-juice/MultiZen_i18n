export type XrayPlatformKey = 'win32-x64' | 'darwin-arm64' | 'darwin-x64' | 'linux-x64' | 'linux-arm64';
export type XrayEntryProtocol = 'socks5' | 'http';
export type XraySigningMode = 'none' | 'ad-hoc' | 'developer-id';
export interface SourceAsset { url: string; archiveSha256: string; upstreamExecutableSha256: string; executable: 'xray.exe' | 'xray'; }
export interface SourceManifestV2 { schemaVersion: 2; version: string; source: string; sourceTag: string; license: 'MPL-2.0'; assets: Record<XrayPlatformKey, SourceAsset>; }
export interface TargetContract { coreFile: 'xray.exe' | 'xray'; hostFile: 'XrayHost.exe' | 'xray-host'; hostProtocolVersion: 1 | 2; entryProtocol: XrayEntryProtocol; }
export interface SelectedAsset extends SourceAsset { platformKey: XrayPlatformKey; version: string; archiveName: string; }
export interface RuntimeManifestV2 {
  schemaVersion: 2; platformKey: XrayPlatformKey; version: string; sourceCommit: string; sourceManifestSha256: string;
  core: { file: 'xray.exe' | 'xray'; sha256: string; upstreamSha256: string };
  host: { file: 'XrayHost.exe' | 'xray-host'; sha256: string; protocolVersion: 1 | 2 };
  entryProtocol: XrayEntryProtocol; signing: { mode: XraySigningMode };
}
export type RuntimeManifest = RuntimeManifestV2;
export interface LegacyWindowsManifest { version: string; platformKey: 'win32-x64'; coreFile: 'xray.exe'; coreSha256: string; hostFile: 'XrayHost.exe'; hostSha256: string; hostProtocolVersion: 1; entryProtocol: 'socks5'; }
export interface ExecutableFormat { format: 'PE' | 'Mach-O' | 'ELF'; bits: 64; architecture: 'x64' | 'arm64'; machine: number; }
export const PLATFORM_KEYS: readonly XrayPlatformKey[];
export class AssetContractError extends Error { readonly errorCode: string; constructor(errorCode: string, detail?: string); }
export function platformKey(platform: string, arch: string): XrayPlatformKey;
export function targetContract(key: XrayPlatformKey): TargetContract;
export function parseSourceManifest(value: unknown): SourceManifestV2;
export function selectAsset(manifest: SourceManifestV2, platform: string, arch: string): SelectedAsset;
export function parseRuntimeManifest(value: unknown, expectedTarget: XrayPlatformKey): RuntimeManifestV2;
export function parseLegacyWindowsManifests(value: unknown, hostIntegrity: unknown): LegacyWindowsManifest;
export function inspectExecutable(bytes: Uint8Array, target: XrayPlatformKey): ExecutableFormat;
