import { constants, type Stats } from "node:fs";
import { access, lstat, open, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import {
  inspectExecutable,
  parseLegacyWindowsManifests,
  parseRuntimeManifest,
} from "../../shared/xray/asset-contract.mjs";
import { resolveXrayPlatform, type XrayPlatformIdentity, type XrayPlatformKey } from "./XrayPlatform";

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_EXECUTABLE_BYTES = 128 * 1024 * 1024;
interface FileSnapshot { path: string; stat: Stats }

export interface VerifiedXrayAssets {
  platformKey: XrayPlatformKey;
  version: string;
  corePath: string;
  hostPath: string;
  entryProtocol: "http" | "socks5";
  hostProtocolVersion: number;
  manifestSchemaVersion: 1 | 2;
  coreSha256: string;
  hostSha256: string;
  integrity: true;
}

function failure(errorCode: string): Error & { errorCode: string } {
  // No path, manifest body or raw filesystem diagnostic escapes to a UI error.
  return Object.assign(new Error(errorCode), { errorCode });
}

function ioFailure(error: unknown): never {
  if (error && typeof error === "object" && "errorCode" in error) throw error;
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === "ENOENT" || code === "ENOTDIR") throw failure("XRAY_ASSET_MISSING");
  if (code === "EACCES" || code === "EPERM") throw failure("XRAY_ASSET_ACCESS_DENIED");
  if (code === "ELOOP") throw failure("XRAY_ASSET_PATH_INVALID");
  throw failure("XRAY_ASSET_READ_FAILED");
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
    && left.mode === right.mode && left.nlink === right.nlink;
}

async function canonicalDirectory(directory: string): Promise<string> {
  try {
    const resolved = resolve(directory);
    const observed = await lstat(resolved);
    if (!observed.isDirectory() || observed.isSymbolicLink()) throw failure("XRAY_ASSET_PATH_INVALID");
    return await realpath(resolved);
  } catch (error) {
    return ioFailure(error);
  }
}

async function runtimeManifestPresent(directory: string): Promise<boolean> {
  try {
    // lstat deliberately treats a dangling symlink as an existing, invalid v2 manifest.
    await lstat(join(directory, "manifest.runtime.json"));
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false;
    return ioFailure(error);
  }
}

async function readOwnedFile(
  directory: string,
  name: string,
  maximum: number,
  executablePlatform?: string,
): Promise<{ bytes: Buffer; path: string; stat: Stats }> {
  const path = join(directory, name);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const before = await lstat(path);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || await realpath(path) !== path) {
      throw failure("XRAY_ASSET_PATH_INVALID");
    }
    if (before.size < 1 || before.size > maximum) throw failure("XRAY_ASSET_SIZE_INVALID");
    if (executablePlatform && executablePlatform !== "win32") {
      if ((before.mode & 0o111) === 0 || (before.mode & 0o022) !== 0 || (before.mode & 0o6000) !== 0) {
        throw failure("XRAY_EXEC_PERMISSION_DENIED");
      }
      try {
        await access(path, constants.X_OK);
      } catch {
        throw failure("XRAY_EXEC_PERMISSION_DENIED");
      }
    }
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (!opened.isFile() || !sameFile(before, opened)) throw failure("XRAY_ASSET_CHANGED");
    // The extra byte detects growth without allowing a changing file to drive an unbounded read.
    const bounded = Buffer.allocUnsafe(before.size + 1);
    let used = 0;
    while (used < bounded.length) {
      const { bytesRead } = await handle.read(bounded, used, bounded.length - used, null);
      if (bytesRead === 0) break;
      used += bytesRead;
      if (used > before.size) throw failure("XRAY_ASSET_CHANGED");
    }
    if (used !== before.size) throw failure("XRAY_ASSET_CHANGED");
    const bytes = bounded.subarray(0, used);
    const after = await handle.stat();
    const current = await lstat(path);
    if (bytes.length !== before.size || !sameFile(opened, after) || !sameFile(after, current)
      || current.isSymbolicLink() || await realpath(path) !== path) {
      throw failure("XRAY_ASSET_CHANGED");
    }
    return { bytes, path, stat: after };
  } catch (error) {
    return ioFailure(error);
  } finally {
    try {
      await handle?.close();
    } catch (error) {
      ioFailure(error);
    }
  }
}

async function readJson(directory: string, name: string, snapshots: FileSnapshot[]): Promise<unknown> {
  const read = await readOwnedFile(directory, name, MAX_MANIFEST_BYTES);
  snapshots.push({ path: read.path, stat: read.stat });
  try {
    return JSON.parse(read.bytes.toString("utf8")) as unknown;
  } catch {
    throw failure("XRAY_MANIFEST_INVALID");
  }
}

async function verifyExecutable(directory: string, file: string, expected: string, key: XrayPlatformKey, snapshots: FileSnapshot[]) {
  const read = await readOwnedFile(directory, file, MAX_EXECUTABLE_BYTES, key.split("-")[0]);
  if (createHash("sha256").update(read.bytes).digest("hex") !== expected) {
    throw failure("XRAY_INTEGRITY_FAILED");
  }
  inspectExecutable(read.bytes, key);
  snapshots.push({ path: read.path, stat: read.stat });
  return read.path;
}

/** Read-only startup verification. Actual launch and native host semantics are later gates. */
export async function verifyXrayAssets(
  directory: string,
  identity: XrayPlatformIdentity = { platform: process.platform, arch: process.arch },
): Promise<VerifiedXrayAssets> {
  const target = resolveXrayPlatform(identity);
  const canonical = await canonicalDirectory(directory);
  let directoryIdentity: Stats;
  try {
    directoryIdentity = await lstat(canonical);
  } catch (error) {
    return ioFailure(error);
  }
  const snapshots: FileSnapshot[] = [];
  const v2Present = await runtimeManifestPresent(canonical);
  let normalized: {
    version: string;
    coreFile: string;
    coreSha256: string;
    hostFile: string;
    hostSha256: string;
    hostProtocolVersion: number;
    entryProtocol: "http" | "socks5";
  };
  if (v2Present) {
    const manifest = parseRuntimeManifest(await readJson(canonical, "manifest.runtime.json", snapshots), target.platformKey);
    normalized = {
      version: manifest.version,
      coreFile: manifest.core.file,
      coreSha256: manifest.core.sha256,
      hostFile: manifest.host.file,
      hostSha256: manifest.host.sha256,
      hostProtocolVersion: manifest.host.protocolVersion,
      entryProtocol: manifest.entryProtocol,
    };
  } else {
    if (target.platformKey !== "win32-x64") throw failure("XRAY_ASSET_MISSING");
    normalized = parseLegacyWindowsManifests(
      await readJson(canonical, "manifest.json", snapshots),
      await readJson(canonical, "host-integrity.json", snapshots),
    );
    // If a v2 manifest appeared during legacy reads, refuse this mixed snapshot.
    if (await runtimeManifestPresent(canonical)) throw failure("XRAY_ASSET_CHANGED");
  }
  const corePath = await verifyExecutable(canonical, normalized.coreFile, normalized.coreSha256, target.platformKey, snapshots);
  const hostPath = await verifyExecutable(canonical, normalized.hostFile, normalized.hostSha256, target.platformKey, snapshots);
  try {
    const directoryAfter = await lstat(canonical);
    if (directoryAfter.isSymbolicLink() || !sameFile(directoryIdentity, directoryAfter) || await realpath(canonical) !== canonical) {
      throw failure("XRAY_ASSET_CHANGED");
    }
    for (const snapshot of snapshots) {
      const current = await lstat(snapshot.path);
      if (!sameFile(snapshot.stat, current) || current.isSymbolicLink() || await realpath(snapshot.path) !== snapshot.path) {
        throw failure("XRAY_ASSET_CHANGED");
      }
    }
    if (!v2Present && await runtimeManifestPresent(canonical)) throw failure("XRAY_ASSET_CHANGED");
  } catch (error) {
    ioFailure(error);
  }
  return Object.freeze({
    platformKey: target.platformKey,
    version: normalized.version,
    corePath,
    hostPath,
    entryProtocol: normalized.entryProtocol,
    hostProtocolVersion: normalized.hostProtocolVersion,
    manifestSchemaVersion: v2Present ? 2 : 1,
    coreSha256: normalized.coreSha256,
    hostSha256: normalized.hostSha256,
    integrity: true,
  });
}
