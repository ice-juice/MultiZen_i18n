import { createHash } from "node:crypto";
import { appendFile, chmod, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyXrayAssets } from "../src/main/xray/XrayAssetVerifier";

const hooks = vi.hoisted(() => ({
  beforeOpen: undefined as undefined | ((path: string) => Promise<void>),
  beforeRead: undefined as undefined | ((path: string, requestedBytes: number) => Promise<void>),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      await hooks.beforeOpen?.(String(args[0]));
      const handle = await actual.open(...args);
      return new Proxy(handle, {
        get(target, property) {
          if (property === "read") return async (...readArgs: unknown[]) => {
            await hooks.beforeRead?.(String(args[0]), Number(readArgs[2]));
            return Reflect.apply(target.read, target, readArgs);
          };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
});

const owned: string[] = [];
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const identity = { platform: "win32", arch: "x64" };

/** Minimal format fixtures, never executed. Parser behavior is supplied by the shared contract. */
function pe(machine = 0x8664): Buffer {
  const bytes = Buffer.alloc(240);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt32LE(0x4550, 64);
  bytes.writeUInt16LE(machine, 68);
  bytes.writeUInt16LE(1, 70);
  bytes.writeUInt16LE(112, 84);
  bytes.writeUInt16LE(2, 86);
  bytes.writeUInt16LE(0x20b, 88);
  return bytes;
}

function posix(key: string): Buffer {
  const arm = key.endsWith("arm64");
  if (key.startsWith("darwin")) {
    const bytes = Buffer.alloc(40);
    bytes.writeUInt32LE(0xfeedfacf, 0);
    bytes.writeUInt32LE(arm ? 0x100000c : 0x1000007, 4);
    bytes.writeUInt32LE(2, 12);
    bytes.writeUInt32LE(1, 16);
    bytes.writeUInt32LE(8, 20);
    bytes.writeUInt32LE(8, 36);
    return bytes;
  }
  const bytes = Buffer.alloc(120);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  bytes.writeUInt16LE(2, 16);
  bytes.writeUInt16LE(arm ? 183 : 62, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(64, 52);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(1, 56);
  return bytes;
}

async function fixture(key = "win32-x64") {
  // Match the verifier's canonical paths on macOS /var aliases and Windows short paths.
  const directory = await realpath(await mkdtemp(join(tmpdir(), "multizen-xray-verify-")));
  owned.push(directory);
  const windows = key === "win32-x64";
  const binary = windows ? pe() : posix(key);
  const coreFile = windows ? "xray.exe" : "xray";
  const hostFile = windows ? "XrayHost.exe" : "xray-host";
  await writeFile(join(directory, coreFile), binary, { mode: 0o755 });
  await writeFile(join(directory, hostFile), binary, { mode: 0o755 });
  const manifest = {
    schemaVersion: 2, platformKey: key, version: "26.11.9", sourceCommit: "a".repeat(40), sourceManifestSha256: "b".repeat(64),
    core: { file: coreFile, sha256: hash(binary), upstreamSha256: hash(binary) },
    host: { file: hostFile, sha256: hash(binary), protocolVersion: windows ? 1 : 2 },
    entryProtocol: windows ? "socks5" : "http", signing: { mode: key.startsWith("darwin") ? "ad-hoc" : "none" },
  };
  const writeManifest = () => writeFile(join(directory, "manifest.runtime.json"), JSON.stringify(manifest));
  await writeManifest();
  return { directory, binary, manifest, writeManifest, core: join(directory, coreFile), host: join(directory, hostFile) };
}

async function legacy(directory: string, binary: Buffer) {
  await writeFile(join(directory, "manifest.json"), JSON.stringify({ version: "26.11.9", platform: "win32", architecture: "x64",
    url: "https://github.com/XTLS/Xray-core/releases/download/v26.11.9/Xray-windows-64.zip",
    archiveSha256: "c".repeat(64), executableSha256: hash(binary), source: "https://github.com/XTLS/Xray-core/tree/v26.11.9", license: "MPL-2.0" }));
  await writeFile(join(directory, "host-integrity.json"), JSON.stringify({ sha256: hash(binary) }));
}

afterEach(async () => {
  hooks.beforeOpen = undefined;
  hooks.beforeRead = undefined;
  for (const directory of owned.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("read-only Xray asset verification", () => {
  it("returns adapter-ready Windows v2 paths and preserves all asset bytes", async () => {
    const f = await fixture();
    const original = await readFile(join(f.directory, "manifest.runtime.json"));
    const result = await verifyXrayAssets(f.directory, identity);
    expect(result).toMatchObject({ platformKey: "win32-x64", version: "26.11.9", hostProtocolVersion: 1, entryProtocol: "socks5", manifestSchemaVersion: 2, integrity: true });
    expect(result.corePath).toBe(await realpath(f.core));
    expect(result.hostPath).toBe(await realpath(f.host));
    expect(Object.isFrozen(result)).toBe(true);
    expect(await readFile(join(f.directory, "manifest.runtime.json"))).toEqual(original);
    expect(await readFile(f.core)).toEqual(f.binary);
  });

  it("allows legacy Windows only when v2 is absent", async () => {
    const f = await fixture();
    await legacy(f.directory, f.binary);
    await rm(join(f.directory, "manifest.runtime.json"));
    await expect(verifyXrayAssets(f.directory, identity)).resolves.toMatchObject({ manifestSchemaVersion: 1, entryProtocol: "socks5", hostProtocolVersion: 1 });
    await expect(verifyXrayAssets(f.directory, { platform: "linux", arch: "x64" })).rejects.toMatchObject({ errorCode: "XRAY_ASSET_MISSING" });
  });

  it.each(["{", "null", '{"schemaVersion":1}'])("never downgrades an invalid v2 document %s to valid legacy assets", async (body) => {
    const f = await fixture();
    await legacy(f.directory, f.binary);
    await writeFile(join(f.directory, "manifest.runtime.json"), body);
    await expect(verifyXrayAssets(f.directory, identity)).rejects.toMatchObject({ errorCode: "XRAY_MANIFEST_INVALID" });
  });

  it("never downgrades a v2 directory or an unreadable v2 file", async () => {
    const f = await fixture();
    await legacy(f.directory, f.binary);
    const path = join(f.directory, "manifest.runtime.json");
    let injected = 0;
    hooks.beforeOpen = async (current) => {
      if (current === path) {
        injected++;
        throw Object.assign(new Error("synthetic filesystem denial"), { code: "EACCES" });
      }
    };
    await expect(verifyXrayAssets(f.directory, identity)).rejects.toMatchObject({ errorCode: "XRAY_ASSET_ACCESS_DENIED" });
    expect(injected).toBe(1);
    hooks.beforeOpen = undefined;
    await rm(path);
    await mkdir(path);
    await expect(verifyXrayAssets(f.directory, identity)).rejects.toMatchObject({ errorCode: "XRAY_ASSET_PATH_INVALID" });
  });

  it.each(["core", "host"] as const)("rejects altered %s bytes even when the other executable is valid", async (which) => {
    const f = await fixture();
    const changed = Buffer.from(f.binary);
    changed[changed.length - 1] = 7;
    await writeFile(f[which], changed);
    await expect(verifyXrayAssets(f.directory, identity)).rejects.toMatchObject({ errorCode: "XRAY_INTEGRITY_FAILED" });
  });

  it("checks format and architecture independently of matching hashes", async () => {
    const f = await fixture();
    const wrongArch = pe(0xaa64);
    await writeFile(f.core, wrongArch);
    f.manifest.core.sha256 = hash(wrongArch);
    await f.writeManifest();
    await expect(verifyXrayAssets(f.directory, identity)).rejects.toMatchObject({ errorCode: "XRAY_ARCH_MISMATCH" });
    const truncated = Buffer.from("MZ");
    await writeFile(f.core, truncated);
    f.manifest.core.sha256 = hash(truncated);
    await f.writeManifest();
    await expect(verifyXrayAssets(f.directory, identity)).rejects.toMatchObject({ errorCode: "XRAY_FORMAT_INVALID" });
  });

  it.each(["../xray.exe", "other.exe", "xray.exe/child"])("rejects untrusted core names before reading %s", async (name) => {
    const f = await fixture();
    f.manifest.core.file = name;
    await f.writeManifest();
    await expect(verifyXrayAssets(f.directory, identity)).rejects.toMatchObject({ errorCode: "XRAY_MANIFEST_INVALID" });
  });

  it("rejects unsupported host protocol or entry protocol combinations", async () => {
    const f = await fixture();
    f.manifest.host.protocolVersion = 2;
    await f.writeManifest();
    await expect(verifyXrayAssets(f.directory, identity)).rejects.toMatchObject({ errorCode: "XRAY_MANIFEST_INVALID" });
    f.manifest.host.protocolVersion = 1;
    f.manifest.entryProtocol = "http";
    await f.writeManifest();
    await expect(verifyXrayAssets(f.directory, identity)).rejects.toMatchObject({ errorCode: "XRAY_MANIFEST_INVALID" });
  });

  it("reports missing assets and oversized documents without exposing paths", async () => {
    const f = await fixture();
    await rm(f.host);
    const failure = await verifyXrayAssets(f.directory, identity).catch(error => error as Error & { errorCode: string });
    expect(failure).toMatchObject({ errorCode: "XRAY_ASSET_MISSING", message: "XRAY_ASSET_MISSING" });
    await writeFile(join(f.directory, "manifest.runtime.json"), " ".repeat(65537));
    await expect(verifyXrayAssets(f.directory, identity)).rejects.toMatchObject({ errorCode: "XRAY_ASSET_SIZE_INVALID" });
  });

  it("rejects hard-linked executable aliases", async () => {
    const f = await fixture();
    await link(f.core, join(f.directory, "core-alias"));
    await expect(verifyXrayAssets(f.directory, identity)).rejects.toMatchObject({ errorCode: "XRAY_ASSET_PATH_INVALID" });
  });

  it("rejects a substituted executable after its initial hash was checked", async () => {
    const f = await fixture();
    let injected = 0;
    hooks.beforeOpen = async (path) => {
      if (path === f.host) {
        injected++;
        hooks.beforeOpen = undefined;
        await writeFile(f.core, Buffer.concat([f.binary, Buffer.from("changed-after-verification")]));
      }
    };
    await expect(verifyXrayAssets(f.directory, identity)).rejects.toMatchObject({ errorCode: "XRAY_ASSET_CHANGED" });
    expect(injected).toBe(1);
  });

  it("bounds reads when an executable grows after the opened-file stat", async () => {
    const f = await fixture();
    const readBudgets: number[] = [];
    let injected = 0;
    hooks.beforeRead = async (path, requestedBytes) => {
      if (path === f.core) {
        readBudgets.push(requestedBytes);
        if (readBudgets.length === 1) {
          injected++;
          await appendFile(f.core, Buffer.alloc(1024 * 1024, 7));
        }
      }
    };
    await expect(verifyXrayAssets(f.directory, identity)).rejects.toMatchObject({ errorCode: "XRAY_ASSET_CHANGED" });
    expect(injected).toBe(1);
    expect(readBudgets).toEqual([f.binary.length + 1]);
  });

  it("rejects a v2 manifest appearing during legacy verification", async () => {
    const f = await fixture();
    await legacy(f.directory, f.binary);
    await rm(join(f.directory, "manifest.runtime.json"));
    let injected = 0;
    hooks.beforeOpen = async (path) => {
      if (path === f.host) {
        injected++;
        hooks.beforeOpen = undefined;
        await f.writeManifest();
      }
    };
    await expect(verifyXrayAssets(f.directory, identity)).rejects.toMatchObject({ errorCode: "XRAY_ASSET_CHANGED" });
    expect(injected).toBe(1);
  });

  it("rejects a symlink or directory junction used as the resource root", async () => {
    const f = await fixture();
    const linkPath = f.directory + "-link";
    owned.unshift(linkPath);
    await symlink(f.directory, linkPath, process.platform === "win32" ? "junction" : "dir");
    await expect(verifyXrayAssets(linkPath, identity)).rejects.toMatchObject({ errorCode: "XRAY_ASSET_PATH_INVALID" });
  });

  it.skipIf(process.platform === "win32")("rejects a dangling v2 symlink instead of using legacy", async () => {
    const f = await fixture();
    await legacy(f.directory, f.binary);
    const path = join(f.directory, "manifest.runtime.json");
    await rm(path);
    await symlink(join(f.directory, "missing.json"), path);
    await expect(verifyXrayAssets(f.directory, identity)).rejects.toMatchObject({ errorCode: "XRAY_ASSET_PATH_INVALID" });
  });

  it.skipIf(process.platform === "win32").each(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"])("verifies %s contracts with real POSIX filesystem permissions", async (key) => {
    const f = await fixture(key);
    const [platform, arch] = key.split("-");
    await expect(verifyXrayAssets(f.directory, { platform: platform!, arch: arch! })).resolves.toMatchObject({ platformKey: key, entryProtocol: "http", hostProtocolVersion: 2, manifestSchemaVersion: 2 });
    await chmod(f.host, 0o644);
    await expect(verifyXrayAssets(f.directory, { platform: platform!, arch: arch! })).rejects.toMatchObject({ errorCode: "XRAY_EXEC_PERMISSION_DENIED" });
    await chmod(f.host, 0o777);
    await expect(verifyXrayAssets(f.directory, { platform: platform!, arch: arch! })).rejects.toMatchObject({ errorCode: "XRAY_EXEC_PERMISSION_DENIED" });
    await chmod(f.host, 0o4755);
    await expect(verifyXrayAssets(f.directory, { platform: platform!, arch: arch! })).rejects.toMatchObject({ errorCode: "XRAY_EXEC_PERMISSION_DENIED" });
    await chmod(f.host, 0o2755);
    await expect(verifyXrayAssets(f.directory, { platform: platform!, arch: arch! })).rejects.toMatchObject({ errorCode: "XRAY_EXEC_PERMISSION_DENIED" });
  });
});
