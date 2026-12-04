import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir, lstat, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import * as tar from "tar-stream";
import { createKernelPackage, readKernelPackage, validateKernelManifest, executableTarget, type KernelManifest, type InstalledKernel } from "../src/main/kernel/KernelPackage";
import { installKernelDirectory, recoverKernelImport } from "../src/main/kernel/KernelInstall";
import { KernelTransferService } from "../src/main/kernel/KernelTransferService";
import { EngineRegistry } from "../src/main/engineRegistry";

const state = vi.hoisted(() => ({ userData: "", fetch: vi.fn() }));
vi.mock("electron", () => ({ app: { getPath: () => state.userData }, net: {} }));
vi.mock("../src/main/AppNetwork", () => ({ appFetch: state.fetch, appRequest: vi.fn() }));
let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "multizen-kernel-test-")); state.userData = join(root, "target"); await mkdir(state.userData); state.fetch.mockReset().mockRejectedValue(new Error("offline")); });
afterEach(async () => { await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); });
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function executable(platform = process.platform as string, arch = process.arch as string): Buffer {
  // Header fixtures only: these files are never executed.
  const bytes = Buffer.alloc(512);
  if (platform === "win32") { bytes.write("MZ"); bytes.writeUInt32LE(128, 0x3c); bytes.writeUInt32LE(0x4550, 128); bytes.writeUInt16LE(arch === "arm64" ? 0xaa64 : 0x8664, 132); }
  if (platform === "linux") { bytes.writeUInt32BE(0x7f454c46); bytes[4] = 2; bytes[5] = 1; bytes.writeUInt16LE(3, 16); bytes.writeUInt16LE(arch === "arm64" ? 183 : 62, 18); }
  if (platform === "darwin") { bytes.writeUInt32LE(0xfeedfacf); bytes.writeUInt32LE(arch === "arm64" ? 0x0100000c : 0x01000007, 4); }
  return bytes;
}
async function put(path: string, bytes: Buffer | string) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, bytes); }
async function source(engine: "cloakbrowser" | "camoufox" = "cloakbrowser", version = engine === "camoufox" ? "152.0.4-beta.30" : "146.0.7680.177.4"): Promise<InstalledKernel> {
  const directory = join(root, `source-${randomUUID()}`);
  const binary = engine === "camoufox" ? process.platform === "win32" ? "camoufox.exe" : process.platform === "darwin" ? "Camoufox.app/Contents/MacOS/camoufox" : "camoufox-bin"
    : process.platform === "win32" ? "chrome.exe" : process.platform === "darwin" ? "Chromium.app/Contents/MacOS/Chromium" : "chrome";
  await put(join(directory, binary), executable()); await put(join(directory, "locales/zh-CN.pak"), Buffer.alloc(1024 * 1024, 17));
  if (process.platform !== "win32") await chmod(join(directory, binary), 0o755);
  await put(join(directory, "LICENSE"), "test engine license");
  if (engine === "camoufox") await put(join(directory, "version.json"), JSON.stringify({ version: "152.0.4", release: "beta.30" }));
  return { engine, version, directory, executable: binary };
}
async function archive(manifest: KernelManifest, installation: InstalledKernel, mutate?: (path: string, bytes: Buffer) => Buffer, extra?: { name: string; bytes: Buffer }): Promise<string> {
  const path = join(root, `${randomUUID()}.mzkernel`); const pack = tar.pack(); const writing = pipeline(pack, createGzip(), createWriteStream(path));
  const append = (header: tar.Headers, data: Buffer) => new Promise<void>((yes, no) => pack.entry(header, data, error => error ? no(error) : yes()));
  await append({ name: "manifest.json", type: "file" }, Buffer.from(JSON.stringify(manifest)));
  for (const entry of manifest.files) {
    let data = entry.kind === "file" ? await readFile(join(installation.directory, entry.path)) : Buffer.alloc(0);
    if (mutate) data = mutate(entry.path, data);
    await append({ name: `payload/${entry.path}`, type: entry.kind, mode: entry.mode, ...(entry.link ? { linkname: entry.link } : {}) }, data);
  }
  if (extra) await append({ name: extra.name, type: "file" }, extra.bytes);
  pack.finalize(); await writing; return path;
}
async function exported(engine: "cloakbrowser" | "camoufox" = "cloakbrowser") {
  const installation = await source(engine); const path = join(root, `${engine}.mzkernel`);
  const manifest = await createKernelPackage(installation, path); return { installation, path, manifest };
}

describe("bounded offline engine packages", () => {
  it.each(["cloakbrowser", "camoufox"] as const)("exports and restores every %s program file without profile data or host paths", async engine => {
    await put(join(root, "profiles/private-cookie"), "private session");
    const { installation, path, manifest } = await exported(engine);
    const preview = await readKernelPackage(path); expect(preview).toEqual(manifest);
    expect(JSON.stringify(manifest)).not.toContain(root); expect(JSON.stringify(manifest)).not.toContain("private-cookie");
    const destination = join(root, "extracted"); await mkdir(destination);
    expect(await readKernelPackage(path, destination, preview)).toEqual(manifest);
    for (const entry of manifest.files.filter(entry => entry.kind === "file")) {
      expect(digest(await readFile(join(destination, entry.path)))).toBe(digest(await readFile(join(installation.directory, entry.path))));
    }
  });
  it("rejects corrupted payload bytes and unexpected archive entries", async () => {
    const { installation, manifest } = await exported();
    const corrupt = await archive(manifest, installation, (path, bytes) => path === "LICENSE" ? Buffer.alloc(bytes.length, 99) : bytes);
    const target = join(root, "corrupt"); await mkdir(target);
    await expect(readKernelPackage(corrupt, target)).rejects.toMatchObject({ errorCode: "KERNEL_CHECKSUM_FAILED" });
    const extra = await archive(manifest, installation, undefined, { name: "payload/../outside", bytes: Buffer.from("bad") });
    const other = join(root, "extra"); await mkdir(other);
    await expect(readKernelPackage(extra, other)).rejects.toBeTruthy();
    await expect(lstat(join(root, "outside"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("rejects truncated compression and a changed manifest after confirmation", async () => {
    const { path, manifest } = await exported(); const bytes = await readFile(path);
    await writeFile(path, bytes.subarray(0, bytes.length - 12));
    const target = join(root, "truncated"); await mkdir(target);
    await expect(readKernelPackage(path, target)).rejects.toBeTruthy();
    await writeFile(path, bytes);
    await expect(readKernelPackage(path, target, { ...manifest, version: "146.0.0.1" })).rejects.toMatchObject({ errorCode: "KERNEL_SOURCE_CHANGED" });
  });
  it("rejects oversized extended headers before the archive parser buffers them", async () => {
    const { manifest } = await exported(); const path = join(root, "pax-bomb.mzkernel");
    const pack = tar.pack(); const writing = pipeline(pack, createGzip(), createWriteStream(path));
    pack.entry({ name: "manifest.json", type: "file" }, Buffer.from(JSON.stringify(manifest)));
    pack.entry({ name: "PaxHeader", type: "pax-header" }, Buffer.alloc(128 * 1024, 32));
    pack.finalize(); await writing;
    const target = join(root, "pax"); await mkdir(target);
    await expect(readKernelPackage(path, target)).rejects.toMatchObject({ errorCode: "KERNEL_PACKAGE_INVALID" });
    expect(await readdir(target)).toEqual([]);
  });
  it("rejects PAX size overrides without letting them change parser framing", async () => {
    const { manifest } = await exported(); const path = join(root, "pax-size.mzkernel");
    const pack = tar.pack(); const writing = pipeline(pack, createGzip(), createWriteStream(path));
    pack.entry({ name: "manifest.json", type: "file" }, Buffer.from(JSON.stringify(manifest)));
    pack.entry({ name: "PaxHeader", type: "pax-header" }, Buffer.from("11 size=-1\n"));
    pack.finalize(); await writing;
    const target = join(root, "pax-size"); await mkdir(target);
    await expect(readKernelPackage(path, target)).rejects.toMatchObject({ errorCode: "KERNEL_PACKAGE_INVALID" });
  });
  it("roundtrips long Unicode paths using bounded local PAX headers", async () => {
    const installation = await source(); const file = `${"目录".repeat(30)}/模块.dat`;
    await put(join(installation.directory, file), "unicode resource");
    const path = join(root, "unicode.mzkernel"); await createKernelPackage(installation, path);
    const target = join(root, "unicode"); await mkdir(target); await readKernelPackage(path, target);
    expect(await readFile(join(target, file), "utf8")).toBe("unicode resource");
  });
  it.each(["../escape", "/absolute", "C:/escape", "a\\b", "nul", "x:stream", "a/../b", "name.", "name ", "COM¹", "LPT².txt", "CONOUT$"])("rejects unsafe paths %s before extracting files", async path => {
    const { manifest } = await exported();
    expect(() => validateKernelManifest({ ...manifest, files: [{ ...manifest.files[0], path }] })).toThrow();
  });
  it("rejects aliases, oversized content, unsafe links and symlink cycles", async () => {
    const { manifest } = await exported(); const first = manifest.files.find(file => file.kind === "file")!;
    expect(() => validateKernelManifest({ ...manifest, files: [...manifest.files, { ...first, path: first.path.toUpperCase() }] })).toThrow();
    expect(() => validateKernelManifest({ ...manifest, files: manifest.files.map(file => file === first ? { ...file, size: 9 * 1024 ** 3 } : file) })).toThrow();
    for (const link of ["../../escape", "/private", "C:\\private"]) expect(() => validateKernelManifest({ ...manifest, files: [...manifest.files, { path: "bad", kind: "symlink", mode: 0o777, size: 0, link }] })).toThrow();
    expect(() => validateKernelManifest({ ...manifest, files: [...manifest.files,
      { path: "a", kind: "symlink", mode: 0o777, size: 0, link: "b" }, { path: "b", kind: "symlink", mode: 0o777, size: 0, link: "a" }] })).toThrow();
  });
  it("accepts internal framework links without treating them as directories to extract through", async () => {
    const { manifest } = await exported();
    expect(validateKernelManifest({ ...manifest, files: [...manifest.files, { path: "license-link", kind: "symlink", mode: 0o777, size: 0, link: "LICENSE" }] }).files).toHaveLength(manifest.files.length + 1);
    expect(() => validateKernelManifest({ ...manifest, files: [...manifest.files,
      { path: "link", kind: "symlink", mode: 0o777, size: 0, link: "locales" },
      { path: "link/hidden", kind: "file", mode: 0o644, size: 1, sha256: "0".repeat(64) }] })).toThrow();
  });
  it.each(["win32", "linux", "darwin"])("inspects %s architecture without executing the file", async platform => {
    for (const arch of ["x64", "arm64"]) {
      const path = join(root, `${platform}-${arch}`); await writeFile(path, executable(platform, arch));
      expect(await executableTarget(path)).toEqual({ platform, arches: [arch] });
    }
  });
  it("rejects an executable whose real format differs from its package metadata", async () => {
    const { installation, manifest } = await exported();
    const changed = executable(manifest.platform === "linux" ? "win32" : "linux", "arm64");
    await writeFile(join(installation.directory, installation.executable), changed);
    const forged = await archive({ ...manifest, files: manifest.files.map(file => file.path === installation.executable ? { ...file, sha256: digest(changed) } : file) }, installation);
    const target = join(root, "wrong"); await mkdir(target);
    await expect(readKernelPackage(forged, target)).rejects.toMatchObject({ errorCode: "KERNEL_EXECUTABLE_INVALID" });
  });
  it("requires an executable permission bit for POSIX package entry points", async () => {
    const { manifest } = await exported();
    expect(() => validateKernelManifest({ ...manifest, platform: "linux", files: manifest.files.map(file => file.path === manifest.executable ? { ...file, mode: 0o644 } : file) })).toThrow("KERNEL_EXECUTABLE_INVALID");
  });
});

describe("installation, cancellation and concurrent use", () => {
  it.each(["cloakbrowser", "camoufox"] as const)("imports %s offline and rediscovers it after restart without network calls", async engine => {
    const { path, manifest } = await exported(engine); const registry = new EngineRegistry(); await registry.initialize();
    const service = new KernelTransferService(registry, () => false); const confirm = vi.fn(async () => true);
    expect(await service.import(engine, path, confirm)).toEqual({ cancelled: false, version: manifest.version });
    expect(confirm).toHaveBeenCalledOnce(); expect(registry.getStatus(engine)).toMatchObject({ kind: "ready", version: manifest.version });
    const restarted = new EngineRegistry(); await restarted.initialize();
    expect(await restarted.ensure(engine)).toMatchObject({ kind: "ready", version: manifest.version });
    expect(state.fetch).not.toHaveBeenCalled();
    const again = join(root, "shared-again.mzkernel"); await new KernelTransferService(restarted, () => false).export(engine, again);
    expect((await readKernelPackage(again)).version).toBe(manifest.version);
  });
  it("rejects running profiles and incompatible packages without modifying an existing installation", async () => {
    const { path } = await exported(); const registry = new EngineRegistry(); const service = new KernelTransferService(registry, () => false);
    await service.import("cloakbrowser", path, async () => true);
    const before = registry.get("cloakbrowser").resolveBinaryPath(); const bytes = await readFile(before);
    await expect(new KernelTransferService(registry, () => true).import("cloakbrowser", path, async () => true)).rejects.toMatchObject({ errorCode: "KERNEL_IN_USE" });
    await expect(service.import("camoufox", path, async () => true)).rejects.toMatchObject({ errorCode: "KERNEL_ENGINE_MISMATCH" });
    expect(await readFile(before)).toEqual(bytes); expect(registry.getStatus("cloakbrowser").kind).toBe("ready");
  });
  it("cancels before mutation and rejects a platform or pinned Camoufox version mismatch", async () => {
    const { path, manifest, installation } = await exported("camoufox"); const registry = new EngineRegistry(); const service = new KernelTransferService(registry, () => false);
    expect(await service.import("camoufox", path, async () => false)).toEqual({ cancelled: true });
    expect(await readdir(state.userData)).toEqual([]);
    const foreign = await archive({ ...manifest, platform: manifest.platform === "linux" ? "win32" : "linux",
      files: manifest.files.map(file => file.path === manifest.executable ? { ...file, mode: 0o755 } : file) }, installation);
    const confirm = vi.fn(async () => true);
    await expect(service.import("camoufox", foreign, confirm)).rejects.toMatchObject({ errorCode: "KERNEL_PLATFORM_MISMATCH" });
    const wrongPin = await archive({ ...manifest, version: "152.0.4-beta.29" }, installation);
    await expect(service.import("camoufox", wrongPin, confirm)).rejects.toMatchObject({ errorCode: "KERNEL_VERSION_UNSUPPORTED" });
    expect(confirm).not.toHaveBeenCalled(); expect(await readdir(state.userData)).toEqual([]);
  });
  it("keeps the old core and pointer when payload verification fails", async () => {
    const { path, manifest, installation } = await exported(); const registry = new EngineRegistry(); const service = new KernelTransferService(registry, () => false);
    await service.import("cloakbrowser", path, async () => true);
    const binary = registry.get("cloakbrowser").resolveBinaryPath(); const before = await readFile(binary);
    const corrupt = await archive(manifest, installation, (path, bytes) => path === installation.executable ? Buffer.alloc(bytes.length) : bytes);
    await expect(service.import("cloakbrowser", corrupt, async () => true)).rejects.toMatchObject({ errorCode: "KERNEL_CHECKSUM_FAILED" });
    expect(await readFile(binary)).toEqual(before); expect(registry.getStatus("cloakbrowser").kind).toBe("ready");
    expect((await readdir(registry.get("cloakbrowser").offlineStorageRoot())).some(name => name.startsWith(".kernel-import-"))).toBe(false);
  });
  it("holds maintenance during confirmation and excludes simultaneous downloads and updates", async () => {
    const { path } = await exported(); const registry = new EngineRegistry(); const service = new KernelTransferService(registry, () => false);
    let finish!: (value: boolean) => void; let entered!: () => void;
    const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
    const importing = service.import("cloakbrowser", path, () => { entered(); return new Promise<boolean>(resolve => { finish = resolve; }); });
    await enteredPromise;
    await expect(registry.ensure("cloakbrowser")).rejects.toMatchObject({ errorCode: "KERNEL_BUSY" });
    await expect(registry.getChromiumBootstrap("cloakbrowser").stageVersion({ version: "146.0.0.1", url: "https://invalid.test" })).rejects.toMatchObject({ errorCode: "KERNEL_BUSY" });
    await expect(service.export("cloakbrowser", join(root, "busy.mzkernel"))).rejects.toMatchObject({ errorCode: "KERNEL_BUSY" });
    expect(service.status("cloakbrowser")).toMatchObject({ kind: "importing", phase: "confirming" });
    finish(false); await importing; expect(registry.get("cloakbrowser").isOfflineBusy()).toBe(false);
  });
});

describe("directory replacement recovery", () => {
  it("rolls back the old directory when committing the new marker fails", async () => {
    const store = join(root, "store"); const target = join(store, "146.0.0.1"); await put(join(target, "chrome.exe"), "old");
    const stage = join(store, `.kernel-import-${randomUUID()}`); await put(join(stage, "chrome.exe"), "new");
    await mkdir(join(store, "current.json")); // Force atomic file replacement to fail.
    await expect(installKernelDirectory(store, "cloakbrowser", "146.0.0.1", stage, { version: "146.0.0.1", binaryRelative: "chrome.exe", offlinePackage: true })).rejects.toBeTruthy();
    expect(await readFile(join(target, "chrome.exe"), "utf8")).toBe("old");
    expect(await readFile(join(stage, "chrome.exe"), "utf8")).toBe("new");
  });
  it("restores an interrupted old-tree rename and completes a fully installed new tree", async () => {
    const store = join(root, "store"); await mkdir(store);
    const stage = `.kernel-import-${randomUUID()}`, backup = `.kernel-backup-${randomUUID()}`;
    const record = { schema: 1, engine: "camoufox", target: "camoufox", stage, backup };
    await put(join(store, backup, "camoufox.exe"), "old"); await put(join(store, stage, "camoufox.exe"), "new");
    await writeFile(join(store, ".kernel-import-journal.json"), JSON.stringify(record));
    await recoverKernelImport(store, "camoufox"); expect(await readFile(join(store, "camoufox/camoufox.exe"), "utf8")).toBe("old");
    await put(join(store, backup, "camoufox.exe"), "old backup");
    await put(join(store, "camoufox/camoufox.exe"), "new committed");
    await writeFile(join(store, ".kernel-import-journal.json"), JSON.stringify(record));
    await recoverKernelImport(store, "camoufox"); expect(await readFile(join(store, "camoufox/camoufox.exe"), "utf8")).toBe("new committed");
    await expect(lstat(join(store, backup))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("refuses an untrusted recovery path without touching other files", async () => {
    await put(join(root, "private/keep"), "keep");
    await writeFile(join(state.userData, ".kernel-import-journal.json"), JSON.stringify({ schema: 1, engine: "camoufox", target: "../private", stage: "../private", backup: "../private" }));
    await expect(recoverKernelImport(state.userData, "camoufox")).rejects.toMatchObject({ errorCode: "KERNEL_RECOVERY_FAILED" });
    expect(await readFile(join(root, "private/keep"), "utf8")).toBe("keep");
    const registry = new EngineRegistry(); await registry.initialize(); expect(registry.getStatus("camoufox").kind).toBe("error");
  });
});
