import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  PLATFORM_KEYS,
  platformKey,
  targetContract,
} from "../../shared/xray/asset-contract.mjs";

export type XrayPlatformKey = (typeof PLATFORM_KEYS)[number];
export interface XrayPlatformIdentity {
  platform: string;
  arch: string;
}

export interface XrayPlatform {
  platformKey: XrayPlatformKey;
  platform: string;
  arch: string;
  coreFile: string;
  hostFile: string;
  hostProtocolVersion: number;
  entryProtocol: "socks5" | "http";
}

/** A supported contract is not evidence that assets, storage or a native host are ready. */
export function resolveXrayPlatform(
  identity: XrayPlatformIdentity = { platform: process.platform, arch: process.arch },
): XrayPlatform {
  const key = platformKey(identity.platform, identity.arch);
  return Object.freeze({
    platformKey: key,
    platform: identity.platform,
    arch: identity.arch,
    ...targetContract(key),
  });
}

export function xrayPlatformCapabilities(
  identity: XrayPlatformIdentity = { platform: process.platform, arch: process.arch },
  disabledPlatforms: readonly XrayPlatformKey[] = [],
): {
  platformKey: string;
  availability: "supported" | "unsupported" | "disabled";
  reasonCode?: string;
} {
  const key = `${identity.platform}-${identity.arch}`;
  if (!(PLATFORM_KEYS as readonly string[]).includes(key)) {
    return { platformKey: key, availability: "unsupported", reasonCode: "XRAY_PLATFORM_UNSUPPORTED" };
  }
  if ((disabledPlatforms as readonly string[]).includes(key)) {
    return { platformKey: key, availability: "disabled", reasonCode: "XRAY_PLATFORM_DISABLED" };
  }
  return { platformKey: key, availability: "supported" };
}

/** Callers provide application paths, never renderer-supplied paths or a download cache. */
export async function xrayResourceDirectory(options: {
  isPackaged: boolean;
  resourcesPath: string;
  appPath: string;
  preparedDirectory?: string;
}): Promise<string> {
  if (options.isPackaged) return join(options.resourcesPath, "xray");
  const fail = (code: string) => Object.assign(new Error(code), { errorCode: code });
  if (!options.preparedDirectory || !isAbsolute(options.preparedDirectory)) {
    throw fail("XRAY_PREPARED_DIRECTORY_REQUIRED");
  }
  const stagingRoot = resolve(options.appPath, "release", "xray-staging");
  const candidate = resolve(options.preparedDirectory);
  const parts = relative(stagingRoot, candidate).split(sep);
  if (parts.length !== 4 || !/^[A-Za-z0-9_-]{1,128}$/.test(parts[0]!)
    || !(PLATFORM_KEYS as readonly string[]).includes(parts[1]!)
    || parts[2] !== "package" || parts[3] !== "xray") {
    throw fail("XRAY_ASSET_PATH_INVALID");
  }
  try {
    const canonicalApp = await realpath(options.appPath);
    const expectedRoot = join(canonicalApp, "release", "xray-staging");
    if (await realpath(stagingRoot) !== expectedRoot) throw fail("XRAY_ASSET_PATH_INVALID");
    let current = stagingRoot;
    for (const part of ["", ...parts]) {
      current = part ? join(current, part) : current;
      const observed = await lstat(current);
      if (!observed.isDirectory() || observed.isSymbolicLink()) throw fail("XRAY_ASSET_PATH_INVALID");
    }
    const canonical = await realpath(candidate);
    if (canonical !== join(expectedRoot, ...parts)) throw fail("XRAY_ASSET_PATH_INVALID");
    return canonical;
  } catch (error) {
    if (error && typeof error === "object" && "errorCode" in error) throw error;
    throw fail("XRAY_PREPARED_DIRECTORY_UNAVAILABLE");
  }
}

/** Preserve only OS requirements; never pass model credentials or proxy/injection variables. */
export function xrayProcessEnvironment(
  identity: XrayPlatformIdentity = { platform: process.platform, arch: process.arch },
  environment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  resolveXrayPlatform(identity);
  const names = identity.platform === "win32"
    ? ["SystemRoot", "WINDIR", "TEMP", "TMP"]
    : ["TMPDIR"];
  const result: NodeJS.ProcessEnv = {};
  for (const name of names) {
    const value = environment[name];
    if (typeof value === "string" && value.length > 0 && !value.includes("\0")) result[name] = value;
  }
  return result;
}
