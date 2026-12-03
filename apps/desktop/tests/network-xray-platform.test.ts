import { afterEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  resolveXrayPlatform,
  xrayPlatformCapabilities,
  xrayProcessEnvironment,
  xrayResourceDirectory,
} from "../src/main/xray/XrayPlatform";

const owned: string[] = [];
afterEach(async () => { for (const directory of owned.splice(0)) await rm(directory, { recursive: true, force: true }); });

describe("Xray platform contracts", () => {
  it.each([
    ["win32", "x64", "xray.exe", "XrayHost.exe", "socks5", 1],
    ["darwin", "arm64", "xray", "xray-host", "http", 2],
    ["darwin", "x64", "xray", "xray-host", "http", 2],
    ["linux", "x64", "xray", "xray-host", "http", 2],
    ["linux", "arm64", "xray", "xray-host", "http", 2],
  ] as const)("selects explicit %s/%s without falling back to host architecture", (platform, arch, coreFile, hostFile, entryProtocol, hostProtocolVersion) => {
    const result = resolveXrayPlatform({ platform, arch });
    expect(result).toMatchObject({ platformKey: `${platform}-${arch}`, coreFile, hostFile, entryProtocol, hostProtocolVersion });
    expect(Object.isFrozen(result)).toBe(true);
    expect(xrayPlatformCapabilities({ platform, arch })).toEqual({ platformKey: `${platform}-${arch}`, availability: "supported" });
  });

  it.each([["win32", "arm64"], ["linux", "ia32"], ["darwin", "universal"], ["freebsd", "x64"]])(
    "rejects unsupported %s/%s instead of selecting a compatible binary",
    (platform, arch) => {
      expect(() => resolveXrayPlatform({ platform: platform!, arch: arch! })).toThrowError(expect.objectContaining({ errorCode: "XRAY_PLATFORM_UNSUPPORTED" }));
      expect(xrayPlatformCapabilities({ platform: platform!, arch: arch! })).toEqual({ platformKey: `${platform}-${arch}`, availability: "unsupported", reasonCode: "XRAY_PLATFORM_UNSUPPORTED" });
    },
  );

  it("represents an explicitly disabled platform independently of support and preflight", () => {
    expect(xrayPlatformCapabilities({ platform: "linux", arch: "arm64" }, ["linux-arm64"]))
      .toEqual({ platformKey: "linux-arm64", availability: "disabled", reasonCode: "XRAY_PLATFORM_DISABLED" });
    expect(xrayPlatformCapabilities({ platform: "linux", arch: "x64" }, ["linux-arm64"]))
      .toEqual({ platformKey: "linux-x64", availability: "supported" });
  });

  it("uses only packaged resources and requires an explicit prepared development stage", async () => {
    const paths = { resourcesPath: join("fixture", "Application Resources"), appPath: join("fixture", "Desktop App") };
    await expect(xrayResourceDirectory({ ...paths, isPackaged: true, preparedDirectory: "untrusted-override" })).resolves.toBe(join(paths.resourcesPath, "xray"));
    await expect(xrayResourceDirectory({ ...paths, isPackaged: false })).rejects.toMatchObject({ errorCode: "XRAY_PREPARED_DIRECTORY_REQUIRED" });
  });

  it("accepts a finalized stage layout and rejects an arbitrary cache or source directory", async () => {
    const appPath = await mkdtemp(join(tmpdir(), "multizen-xray-stage-"));
    owned.push(appPath);
    const preparedDirectory = join(appPath, "release", "xray-staging", "run_123", "linux-x64", "package", "xray");
    await mkdir(preparedDirectory, { recursive: true });
    const paths = { isPackaged: false, appPath, resourcesPath: "unused" };
    await expect(xrayResourceDirectory({ ...paths, preparedDirectory })).resolves.toBe(await realpath(preparedDirectory));
    await expect(xrayResourceDirectory({ ...paths, preparedDirectory: join(appPath, "resources", "xray") })).rejects.toMatchObject({ errorCode: "XRAY_ASSET_PATH_INVALID" });
    await expect(xrayResourceDirectory({ ...paths, preparedDirectory: join(tmpdir(), "downloaded-xray") })).rejects.toMatchObject({ errorCode: "XRAY_ASSET_PATH_INVALID" });
  });

  it("rejects a prepared-stage junction escaping the application staging root", async () => {
    const appPath = await mkdtemp(join(tmpdir(), "multizen-xray-stage-"));
    owned.push(appPath);
    const outside = await mkdtemp(join(tmpdir(), "multizen-xray-outside-"));
    owned.push(outside);
    const targetDirectory = join(appPath, "release", "xray-staging", "run_123", "linux-x64");
    await mkdir(targetDirectory, { recursive: true });
    await mkdir(join(outside, "xray"));
    await symlink(outside, join(targetDirectory, "package"), process.platform === "win32" ? "junction" : "dir");
    await expect(xrayResourceDirectory({ isPackaged: false, appPath, resourcesPath: "unused", preparedDirectory: join(targetDirectory, "package", "xray") }))
      .rejects.toMatchObject({ errorCode: "XRAY_ASSET_PATH_INVALID" });
  });

  it("removes credentials, proxy controls and runtime injection from Windows children", () => {
    const input = { SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows", TEMP: "C:\\Temp", TMP: "C:\\Temp", PATH: "host-path", API_KEY: "synthetic-secret", HTTPS_PROXY: "http://127.0.0.1:1234", NODE_OPTIONS: "--require attacker", ELECTRON_RUN_AS_NODE: "1" };
    expect(xrayProcessEnvironment({ platform: "win32", arch: "x64" }, input)).toEqual({ SystemRoot: input.SystemRoot, WINDIR: input.WINDIR, TEMP: input.TEMP, TMP: input.TMP });
    expect(input.API_KEY).toBe("synthetic-secret");
  });

  it("uses only an explicit POSIX temporary directory without inheriting key or loader settings", () => {
    const input = { TMPDIR: "/tmp/owned", HOME: "/home/example", API_KEY: "synthetic", LD_PRELOAD: "attacker", DYLD_INSERT_LIBRARIES: "attacker", SSL_CERT_FILE: "/unreviewed/cert.pem", HTTP_PROXY: "http://127.0.0.1:1234" };
    expect(xrayProcessEnvironment({ platform: "linux", arch: "arm64" }, input)).toEqual({ TMPDIR: "/tmp/owned" });
    expect(xrayProcessEnvironment({ platform: "darwin", arch: "x64" }, { TMPDIR: "bad\0path" })).toEqual({});
  });
});
