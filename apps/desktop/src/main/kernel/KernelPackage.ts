import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readlink, realpath, rename, rm, symlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, posix } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, createGunzip } from "node:zlib";
import * as tar from "tar-stream";
import type { BrowserEngine } from "@multizen/types";

const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 50_000;
const MAX_BYTES = 8 * 1024 ** 3;
// Match the existing Camoufox full-tree verifier: larger bounded reads avoid
// thousands of 64 KiB filesystem completions on Windows for multi-GB engines.
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
export type KernelEntry = { path: string; kind: "file" | "directory" | "symlink"; mode: number; size: number; sha256?: string; link?: string };
export interface KernelManifest {
  format: "multizen-kernel"; schema: 1; engine: BrowserEngine; version: string;
  platform: string; arch: string; executable: string; files: KernelEntry[];
}
export interface InstalledKernel { engine: BrowserEngine; version: string; directory: string; executable: string; }
export type KernelProgress = (completedBytes: number, totalBytes: number) => void;
export function kernelError(code: string): Error & { errorCode: string } {
  return Object.assign(new Error(code), { errorCode: code });
}
function need(condition: unknown, code = "KERNEL_PACKAGE_INVALID"): asserts condition {
  if (!condition) throw kernelError(code);
}
export function validKernelPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 1024
    && !value.includes("\\") && !/[\x00-\x1f\x7f:]/.test(value) && !value.startsWith("/")
    && value.split("/").every(part => part !== "" && part !== "." && part !== ".."
      && !/[. ]$/.test(part) && !/^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));
}
export function withinKernel(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return !!rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}
function linkDestination(path: string, link: string): string {
  need(link.length > 0 && Buffer.byteLength(link) <= 1024 && !/[\\\x00-\x1f:]/.test(link) && !posix.isAbsolute(link));
  const destination = posix.normalize(posix.join(posix.dirname(path), link));
  need(destination !== ".." && !destination.startsWith("../") && destination !== ".");
  need(validKernelPath(destination)); return destination;
}
export function validateKernelManifest(input: unknown): KernelManifest {
  need(input && typeof input === "object"); const value = input as KernelManifest;
  need(value.format === "multizen-kernel" && value.schema === 1);
  need(value.engine === "cloakbrowser" || value.engine === "camoufox");
  need(typeof value.version === "string" && /^[0-9][0-9A-Za-z.-]{0,63}$/.test(value.version));
  need(["win32", "darwin", "linux"].includes(value.platform) && ["x64", "arm64", "ia32"].includes(value.arch));
  need(validKernelPath(value.executable));
  need(Array.isArray(value.files) && value.files.length > 0 && value.files.length <= MAX_FILES);
  const paths = new Map<string, KernelEntry>(); let bytes = 0;
  for (const entry of value.files) {
    need(entry && validKernelPath(entry.path)); const key = entry.path.toLowerCase();
    need(!paths.has(key)); paths.set(key, entry);
    need(["file", "directory", "symlink"].includes(entry.kind));
    need(Number.isInteger(entry.mode) && entry.mode >= 0 && entry.mode <= 0o777);
    need(Number.isSafeInteger(entry.size) && entry.size >= 0 && entry.size <= MAX_BYTES);
    if (entry.kind === "file") need(typeof entry.sha256 === "string" && /^[a-f0-9]{64}$/.test(entry.sha256));
    else need(entry.size === 0);
    if (entry.kind === "symlink") { need(typeof entry.link === "string"); linkDestination(entry.path, entry.link); }
    bytes += entry.size; need(bytes <= MAX_BYTES, "KERNEL_PACKAGE_TOO_LARGE");
  }
  for (const entry of value.files) {
    let parent = posix.dirname(entry.path);
    while (parent !== ".") {
      need(paths.get(parent.toLowerCase())?.kind === "directory" && paths.get(parent.toLowerCase())?.path === parent); parent = posix.dirname(parent);
    }
    if (entry.kind === "symlink") {
      let target = linkDestination(entry.path, entry.link!); const visited = new Set([entry.path.toLowerCase()]);
      // Resolve every linked path component, not just a direct link-to-link.
      for (let hop = 0; ; hop++) {
        need(hop < 64); const parts = target.split("/"); let followed = false;
        for (let i = 1; i <= parts.length; i++) {
          const prefix = parts.slice(0, i).join("/"); const item = paths.get(prefix.toLowerCase()); need(item && item.path === prefix);
          if (item.kind === "symlink") {
            need(!visited.has(prefix.toLowerCase())); visited.add(prefix.toLowerCase());
            target = posix.join(linkDestination(prefix, item.link!), ...parts.slice(i)); followed = true; break;
          }
          if (i < parts.length) need(item.kind === "directory");
        }
        if (!followed) break;
      }
    }
  }
  const executable = paths.get(value.executable.toLowerCase());
  need(executable?.kind === "file" && executable.path === value.executable);
  need(value.platform === "win32" || (executable.mode & 0o111) !== 0, "KERNEL_EXECUTABLE_INVALID");
  return value;
}
export function assertKernelCompatibility(manifest: KernelManifest, engine: BrowserEngine, platform = process.platform as string, arch = process.arch as string): void {
  need(manifest.engine === engine, "KERNEL_ENGINE_MISMATCH");
  need(manifest.platform === platform && (manifest.arch === arch || platform === "win32" && arch === "arm64" && manifest.arch === "x64"), "KERNEL_PLATFORM_MISMATCH");
}

/** Inspect executable headers only. Import never starts a shared executable. */
export async function executableTarget(path: string): Promise<{ platform: string; arches: string[] }> {
  const file = await open(path, "r");
  try {
    const info = await file.stat(); need(info.isFile() && info.size >= 64);
    const header = Buffer.alloc(4096); const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (header.subarray(0, 2).toString() === "MZ") {
      const offset = header.readUInt32LE(0x3c); need(offset >= 64 && offset <= 1024 * 1024 && offset + 26 <= info.size);
      const pe = Buffer.alloc(26); need((await file.read(pe, 0, pe.length, offset)).bytesRead === pe.length && pe.readUInt32LE(0) === 0x4550);
      const arch = ({ 0x8664: "x64", 0xaa64: "arm64", 0x14c: "ia32" } as Record<number, string>)[pe.readUInt16LE(4)]; need(arch);
      return { platform: "win32", arches: [arch] };
    }
    if (header.readUInt32BE(0) === 0x7f454c46) {
      need(header[5] === 1 && [2, 3].includes(header.readUInt16LE(16)));
      const arch = ({ 62: "x64", 183: "arm64", 3: "ia32" } as Record<number, string>)[header.readUInt16LE(18)]; need(arch);
      need(header[4] === (arch === "ia32" ? 1 : 2)); return { platform: "linux", arches: [arch] };
    }
    const magic = header.readUInt32BE(0);
    const cpuArch = (cpu: number): string => { const arch = ({ 0x01000007: "x64", 0x0100000c: "arm64" } as Record<number, string>)[cpu]; need(arch); return arch; };
    if (magic === 0xcffaedfe) return { platform: "darwin", arches: [cpuArch(header.readUInt32LE(4))] };
    if (magic === 0xfeedfacf) return { platform: "darwin", arches: [cpuArch(header.readUInt32BE(4))] };
    if (magic === 0xcafebabe || magic === 0xcafebabf) {
      const count = header.readUInt32BE(4), stride = magic === 0xcafebabe ? 20 : 32;
      need(count > 0 && count <= 8 && 8 + count * stride <= bytesRead);
      return { platform: "darwin", arches: Array.from({ length: count }, (_, index) => cpuArch(header.readUInt32BE(8 + index * stride))) };
    }
    throw kernelError("KERNEL_EXECUTABLE_INVALID");
  } finally { await file.close(); }
}
async function assertExecutable(root: string, manifest: KernelManifest): Promise<void> {
  const target = await executableTarget(join(root, manifest.executable));
  need(target.platform === manifest.platform && target.arches.includes(manifest.arch), "KERNEL_EXECUTABLE_INVALID");
}
async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256"); for await (const bytes of createReadStream(path, { highWaterMark: READ_CHUNK_BYTES })) hash.update(bytes); return hash.digest("hex");
}

export async function createKernelPackage(installation: InstalledKernel, destination: string, progress?: KernelProgress): Promise<KernelManifest> {
  const root = await realpath(installation.directory);
  need(!(await lstat(installation.directory)).isSymbolicLink());
  need(!withinKernel(root, destination) && resolve(destination) !== root, "KERNEL_EXPORT_LOCATION_INVALID");
  const files: KernelEntry[] = []; let total = 0;
  async function walk(directory: string, prefix = ""): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
      const path = prefix ? `${prefix}/${name}` : name; need(validKernelPath(path));
      const full = join(directory, name); const info = await lstat(full);
      need(files.length < MAX_FILES, "KERNEL_PACKAGE_TOO_LARGE");
      if (info.isSymbolicLink()) files.push({ path, kind: "symlink", mode: 0o777, size: 0, link: await readlink(full) });
      else if (info.isDirectory()) { files.push({ path, kind: "directory", mode: 0o755, size: 0 }); await walk(full, path); }
      else {
        need(info.isFile()); total += info.size; need(total <= MAX_BYTES, "KERNEL_PACKAGE_TOO_LARGE");
        files.push({ path, kind: "file", mode: info.mode & 0o111 ? 0o755 : 0o644, size: info.size, sha256: await hashFile(full) });
        progress?.(total, 0);
      }
    }
  }
  await walk(root);
  const target = await executableTarget(join(root, installation.executable));
  const arch = target.arches.includes(process.arch) ? process.arch : target.arches[0]!;
  const manifest = validateKernelManifest({ format: "multizen-kernel", schema: 1, engine: installation.engine,
    version: installation.version, platform: target.platform, arch, executable: installation.executable, files });
  const body = Buffer.from(JSON.stringify(manifest)); need(body.length <= MAX_MANIFEST_BYTES, "KERNEL_PACKAGE_TOO_LARGE");
  const temporary = join(dirname(destination), `.${basename(destination)}.${randomUUID()}.partial`);
  const pack = tar.pack(); const output = pipeline(pack, createGzip({ level: 3, chunkSize: 256 * 1024 }), createWriteStream(temporary, { flags: "wx", mode: 0o600, highWaterMark: 1024 * 1024 }));
  void output.catch(() => {});
  let completed = 0;
  try {
    await new Promise<void>((yes, no) => pack.entry({ name: "manifest.json", size: body.length, type: "file", mode: 0o600 }, body, error => error ? no(error) : yes()));
    for (const entry of files) {
      const header = { name: `payload/${entry.path}`, type: entry.kind === "directory" ? "directory" : entry.kind === "symlink" ? "symlink" : "file", size: entry.size, mode: entry.mode, ...(entry.link ? { linkname: entry.link } : {}) };
      if (entry.kind !== "file") { await new Promise<void>((yes, no) => pack.entry(header, Buffer.alloc(0), error => error ? no(error) : yes())); continue; }
      const source = join(root, entry.path); need(withinKernel(root, await realpath(source)), "KERNEL_SOURCE_CHANGED");
      const before = await lstat(source); need(before.isFile() && !before.isSymbolicLink() && before.size === entry.size, "KERNEL_SOURCE_CHANGED");
      const hash = createHash("sha256");
      const meter = new Transform({ transform(chunk, _encoding, next) { hash.update(chunk); completed += chunk.length; progress?.(completed, total); next(null, chunk); } });
      const sourceFile = await open(source, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
      try {
        const current = await sourceFile.stat(); need(current.isFile() && current.size === entry.size, "KERNEL_SOURCE_CHANGED");
        await pipeline(sourceFile.createReadStream({ autoClose: false, highWaterMark: READ_CHUNK_BYTES }), meter, pack.entry(header));
      } finally { await sourceFile.close(); }
      need(hash.digest("hex") === entry.sha256, "KERNEL_SOURCE_CHANGED");
    }
    pack.finalize(); await output;
    // Replacement occurs only after a complete archive exists, preserving any
    // previous export if reading, hashing, compression or writing failed.
    await rename(temporary, destination); return manifest;
  } catch (error) {
    pack.destroy(error as Error); await output.catch(() => {}); await rm(temporary, { force: true }).catch(() => {}); throw error;
  }
}

async function readSmall(stream: Readable, expected: number): Promise<Buffer> {
  need(expected > 0 && expected <= MAX_MANIFEST_BYTES); const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of stream) { size += chunk.length; need(size <= expected); chunks.push(Buffer.from(chunk)); }
  need(size === expected); return Buffer.concat(chunks);
}

/** Bound metadata headers before tar-stream buffers PAX content internally.
 * Only the USTAR/local-PAX forms emitted by our writer are accepted. */
function guardedTarStream(): Transform {
  let header = Buffer.alloc(0), remaining = 0, records = 0;
  let extended = false, extendedSize = 0, extendedBody = Buffer.alloc(0);
  function validateExtended(data: Buffer): void {
    const seen = new Set<string>(); let offset = 0;
    while (offset < data.length) {
      const space = data.indexOf(32, offset); need(space > offset && space - offset <= 6);
      const digits = data.subarray(offset, space).toString("ascii"); need(/^[1-9][0-9]*$/.test(digits));
      const size = Number(digits), end = offset + size; need(end <= data.length && end > space + 2 && data[end - 1] === 10);
      const recordBytes = data.subarray(space + 1, end - 1); const record = recordBytes.toString("utf8");
      need(Buffer.from(record).equals(recordBytes)); const equal = record.indexOf("="); need(equal > 0);
      const key = record.slice(0, equal); need((key === "path" || key === "linkpath") && !seen.has(key));
      seen.add(key); need(Buffer.byteLength(record.slice(equal + 1)) <= 2048); offset = end;
    }
  }
  return new Transform({
    transform(chunk: Buffer, _encoding, next) {
      try {
        let offset = 0;
        while (offset < chunk.length) {
          if (remaining > 0) {
            const count = Math.min(remaining, chunk.length - offset);
            const data = chunk.subarray(offset, offset + count);
            if (extended) extendedBody = Buffer.concat([extendedBody, data]); else this.push(data);
            remaining -= count; offset += count;
            if (extended && remaining === 0) {
              validateExtended(extendedBody.subarray(0, extendedSize)); this.push(extendedBody); extendedBody = Buffer.alloc(0); extended = false;
            }
            continue;
          }
          const count = Math.min(512 - header.length, chunk.length - offset);
          header = Buffer.concat([header, chunk.subarray(offset, offset + count)]); offset += count;
          if (header.length !== 512) continue;
          need(++records <= MAX_FILES * 3 + 8, "KERNEL_PACKAGE_TOO_LARGE");
          if (!header.every(byte => byte === 0)) {
            const rawSize = header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
            need(/^[0-7]+$/.test(rawSize)); const size = parseInt(rawSize, 8);
            need(Number.isSafeInteger(size) && size <= MAX_BYTES, "KERNEL_PACKAGE_TOO_LARGE");
            const type = header[156]; need(type === 0 || type === 48 || type === 50 || type === 53 || type === 120);
            if (type === 120) { need(size > 0 && size <= 16 * 1024, "KERNEL_PACKAGE_INVALID"); extended = true; extendedSize = size; }
            if (type === 50 || type === 53) need(size === 0);
            remaining = Math.ceil(size / 512) * 512;
          }
          this.push(header); header = Buffer.alloc(0);
        }
        next();
      } catch (error) { next(error as Error); }
    },
    flush(next) { next(remaining !== 0 || header.length !== 0 ? kernelError("KERNEL_PACKAGE_INVALID") : undefined); },
  });
}
/** The same decoder is used for preview and import. Preview stops after the
 * bounded manifest; importing must validate every declared entry and byte. */
export async function readKernelPackage(path: string, destination?: string, confirmed?: KernelManifest, progress?: KernelProgress): Promise<KernelManifest> {
  const info = await lstat(path); need(info.isFile() && info.size > 0 && info.size <= MAX_BYTES, "KERNEL_PACKAGE_INVALID");
  const input = createReadStream(path, { highWaterMark: READ_CHUNK_BYTES }); const gunzip = createGunzip({ chunkSize: 256 * 1024 }); const guard = guardedTarStream(); const extractor = tar.extract();
  let expanded = 0; const limiter = new Transform({ transform(chunk, _encoding, next) {
    expanded += chunk.length; next(expanded > MAX_BYTES + MAX_FILES * 4096 + MAX_MANIFEST_BYTES ? kernelError("KERNEL_PACKAGE_TOO_LARGE") : null, chunk);
  } });
  let manifest: KernelManifest | undefined; let index = 0; let completed = 0; let total = 0; let previewDone = false;
  const links: KernelEntry[] = [];
  const processing: Promise<void>[] = [];
  extractor.on("entry", (header, stream, next) => {
    const operation = (async () => {
      if (!manifest) {
        need(header.name === "manifest.json" && header.type === "file");
        manifest = validateKernelManifest(JSON.parse((await readSmall(stream, header.size ?? 0)).toString("utf8")));
        total = manifest.files.reduce((n, entry) => n + entry.size, 0);
        if (confirmed) need(JSON.stringify(manifest) === JSON.stringify(confirmed), "KERNEL_SOURCE_CHANGED");
        if (!destination) { previewDone = true; input.destroy(); gunzip.destroy(); limiter.destroy(); guard.destroy(); extractor.destroy(); return; }
      } else {
        const entry = manifest.files[index++]; need(entry && header.name.replace(/\/$/, "") === `payload/${entry.path}`);
        const expectedType = entry.kind === "directory" ? "directory" : entry.kind === "symlink" ? "symlink" : "file";
        need(header.type === expectedType && (header.size ?? 0) === entry.size);
        const target = join(destination!, entry.path); need(withinKernel(destination!, target));
        if (entry.kind === "directory") { await mkdir(target, { mode: 0o755 }); stream.resume(); }
        else if (entry.kind === "symlink") { need(header.linkname === entry.link); links.push(entry); stream.resume(); }
        else {
          let bytes = 0; const hash = createHash("sha256");
          const meter = new Transform({ transform(chunk, _encoding, done) {
            bytes += chunk.length; if (bytes > entry.size) { done(kernelError("KERNEL_PACKAGE_INVALID")); return; }
            hash.update(chunk); completed += chunk.length; progress?.(completed, total); done(null, chunk);
          } });
          await pipeline(stream, meter, createWriteStream(target, { flags: "wx", mode: entry.mode, highWaterMark: 1024 * 1024 }));
          need(bytes === entry.size && hash.digest("hex") === entry.sha256, "KERNEL_CHECKSUM_FAILED");
          if (process.platform !== "win32") await chmod(target, entry.mode);
        }
      }
      next();
    })().catch(error => { const failure = packageReadError(error); stream.destroy(); extractor.destroy(failure); throw failure; });
    processing.push(operation); void operation.catch(() => {});
  });
  try {
    await pipeline(input, gunzip, limiter, guard, extractor);
  } catch (error) { if (!previewDone) throw packageReadError(error); }
  finally { await Promise.all(processing); }
  need(manifest);
  if (destination) {
    need(index === manifest.files.length);
    // Links are created last, after all files were written, so an archive can
    // never redirect extraction through a link. Targets were validated above.
    for (const entry of links) await symlink(entry.link!, join(destination, entry.path));
    await assertExecutable(destination, manifest);
  }
  return manifest;
}

function packageReadError(error: unknown): Error {
  if (error instanceof Error && "errorCode" in error) return error;
  const code = (error as NodeJS.ErrnoException)?.code;
  return kernelError(code && ["ENOSPC", "EACCES", "EPERM", "EIO", "ENAMETOOLONG"].includes(code) ? "KERNEL_TRANSFER_FAILED" : "KERNEL_PACKAGE_INVALID");
}
