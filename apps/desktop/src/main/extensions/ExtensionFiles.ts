import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as yauzl from "yauzl";
import { ZipFile } from "yazl";
import { extensionError, extensionNeed as need } from "./extensionErrors";

export const EXTENSION_LIMITS = Object.freeze({
  pluginBytes: 150 * 1024 * 1024,
  bundleBytes: 1024 * 1024 * 1024,
  fileBytes: 100 * 1024 * 1024,
  files: 20000,
  bundleFiles: 100000,
  artifacts: 100,
  depth: 24,
  pathBytes: 1024,
  ratio: 1000,
});
export interface ExtensionFileEntry {
  path: string;
  size: number;
  sha256: string;
}
export interface FileBudget {
  bytes: number;
  files: number;
  maxBytes: number;
  maxFiles: number;
}
export const fileBudget = (bundle = false): FileBudget => ({
  bytes: 0,
  files: 0,
  maxBytes: bundle ? EXTENSION_LIMITS.bundleBytes : EXTENSION_LIMITS.pluginBytes,
  maxFiles: bundle ? EXTENSION_LIMITS.bundleFiles : EXTENSION_LIMITS.files,
});

export function validExtensionPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value) <= EXTENSION_LIMITS.pathBytes &&
    !value.includes("\\") &&
    !/[\x00-\x1f\x7f:]/.test(value) &&
    !value.startsWith("/") &&
    value.split("/").length <= EXTENSION_LIMITS.depth &&
    value
      .split("/")
      .every(
        (part) =>
          part !== "" &&
          part !== "." &&
          part !== ".." &&
          !/[. ]$/.test(part) &&
          !/^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(
            part,
          ),
      )
  );
}

export function safeExtensionPath(root: string, path: string): string {
  need(validExtensionPath(path));
  const result = resolve(root, path),
    rel = relative(resolve(root), result);
  need(rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
  return result;
}

export async function assertNoLinks(path: string, includeParents = true): Promise<void> {
  const absolute = resolve(path);
  let current = absolute;
  for (;;) {
    const info = await lstat(current);
    need(!info.isSymbolicLink(), "EXT_ARCHIVE_UNSAFE", "Linked source paths are not supported");
    if (!includeParents || dirname(current) === current) break;
    current = dirname(current);
  }
  // Windows junctions normally report symbolic links; realpath additionally catches aliases.
  const actual = await realpath(absolute);
  need(
    resolve(actual).toLowerCase() === absolute.toLowerCase(),
    "EXT_ARCHIVE_UNSAFE",
    "Source path resolves outside its declared location",
  );
}

function useBudget(budget: FileBudget, size: number): void {
  need(
    Number.isSafeInteger(size) && size >= 0 && size <= EXTENSION_LIMITS.fileBytes,
    "EXT_LIMIT_EXCEEDED",
  );
  budget.bytes += size;
  budget.files++;
  need(budget.bytes <= budget.maxBytes && budget.files <= budget.maxFiles, "EXT_LIMIT_EXCEEDED");
}

/** Reject portable case/Unicode collisions and file/directory prefix collisions. */
class PathRegistry {
  private readonly nodes = new Map<
    string,
    { path: string; directory: boolean; explicit: boolean }
  >();
  add(path: string, directory: boolean): void {
    need(validExtensionPath(path));
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const piece = parts.slice(0, i).join("/"),
        key = piece.normalize("NFC").toLowerCase();
      const isDir = i < parts.length || directory,
        explicit = i === parts.length;
      const before = this.nodes.get(key);
      if (before) {
        need(
          before.path === piece && before.directory === isDir && !(explicit && before.explicit),
          "EXT_ARCHIVE_UNSAFE",
          "Duplicate or colliding archive path",
        );
        if (explicit) before.explicit = true;
      } else this.nodes.set(key, { path: piece, directory: isDir, explicit });
    }
  }
}

/** Extract to a NEW task-owned staging directory. Limits are enforced before and during streaming. */
export async function extractExtensionZip(
  source: string,
  destination: string,
  budget = fileBudget(),
): Promise<void> {
  await assertNoLinks(source);
  const sourceInfo = await lstat(source);
  need(sourceInfo.isFile() && sourceInfo.size <= budget.maxBytes, "EXT_LIMIT_EXCEEDED");
  await mkdir(destination, { recursive: true });
  const zip = await new Promise<yauzl.ZipFile>((yes, no) =>
    yauzl.open(
      source,
      { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true },
      (error, value) =>
        error ? no(extensionError("EXT_ARCHIVE_UNSAFE", error.message)) : yes(value),
    ),
  );
  const paths = new PathRegistry();
  try {
    need(zip.entryCount <= budget.maxFiles, "EXT_LIMIT_EXCEEDED");
    for (;;) {
      const entry = await new Promise<yauzl.Entry | undefined>((yes, no) => {
        const clean = () => {
          zip.removeListener("entry", got);
          zip.removeListener("end", end);
          zip.removeListener("error", error);
        };
        const got = (value: yauzl.Entry) => {
          clean();
          yes(value);
        };
        const end = () => {
          clean();
          yes(undefined);
        };
        const error = (cause: Error) => {
          clean();
          no(extensionError("EXT_ARCHIVE_UNSAFE", cause.message));
        };
        zip.once("entry", got);
        zip.once("end", end);
        zip.once("error", error);
        zip.readEntry();
      });
      if (!entry) break;
      const isDir = entry.fileName.endsWith("/"),
        name = isDir ? entry.fileName.slice(0, -1) : entry.fileName;
      paths.add(name, isDir);
      const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
      need(mode === 0 || mode === (isDir ? 0o040000 : 0o100000));
      need(
        !(entry.generalPurposeBitFlag & 1),
        "EXT_ARCHIVE_UNSAFE",
        "Encrypted archives are not supported",
      );
      const target = safeExtensionPath(destination, name);
      if (isDir) {
        need(entry.uncompressedSize === 0);
        await mkdir(target, { recursive: true });
        continue;
      }
      useBudget(budget, entry.uncompressedSize);
      need(
        entry.uncompressedSize <= Math.max(1, entry.compressedSize) * EXTENSION_LIMITS.ratio,
        "EXT_LIMIT_EXCEEDED",
      );
      await mkdir(dirname(target), { recursive: true });
      const input = await new Promise<Readable>((yes, no) =>
        zip.openReadStream(entry, (error, stream) => (error ? no(error) : yes(stream))),
      );
      let count = 0;
      const bounded = new Transform({
        transform(chunk: Buffer, _encoding, next) {
          count += chunk.length;
          if (count > entry.uncompressedSize || count > EXTENSION_LIMITS.fileBytes)
            return next(extensionError("EXT_LIMIT_EXCEEDED"));
          next(null, chunk);
        },
      });
      await pipeline(input, bounded, createWriteStream(target, { flags: "wx" }));
      need(count === entry.uncompressedSize);
    }
  } finally {
    zip.close();
  }
}

export async function listExtensionFiles(
  root: string,
  budget = fileBudget(),
): Promise<ExtensionFileEntry[]> {
  await assertNoLinks(root);
  const registry = new PathRegistry(),
    files: ExtensionFileEntry[] = [];
  async function visit(relativeDir = ""): Promise<void> {
    const directory = relativeDir ? safeExtensionPath(root, relativeDir) : root;
    for (const item of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name, "en"),
    )) {
      const path = relativeDir ? `${relativeDir}/${item.name}` : item.name;
      need(!item.isSymbolicLink());
      registry.add(path, item.isDirectory());
      const absolute = safeExtensionPath(root, path),
        info = await lstat(absolute);
      need(!info.isSymbolicLink());
      if (info.isDirectory()) {
        await visit(path);
        continue;
      }
      need(info.isFile());
      useBudget(budget, info.size);
      const before = `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(absolute)) digest.update(chunk);
      const after = await lstat(absolute);
      need(before === `${after.size}:${after.mtimeMs}:${after.ctimeMs}`, "EXT_SOURCE_CHANGED");
      files.push({ path, size: info.size, sha256: digest.digest("hex") });
    }
  }
  await visit();
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function extensionTreeDigest(files: ExtensionFileEntry[]): string {
  const hash = createHash("sha256").update("multizen-extension-tree-v1\0");
  for (const entry of files) {
    const name = Buffer.from(entry.path, "utf8"),
      size = Buffer.alloc(12);
    size.writeUInt32BE(name.length, 0);
    size.writeBigUInt64BE(BigInt(entry.size), 4);
    hash.update(size).update(name).update(Buffer.from(entry.sha256, "hex"));
  }
  return hash.digest("hex");
}

export async function fileDigest(
  path: string,
  max = EXTENSION_LIMITS.pluginBytes,
): Promise<string> {
  await assertNoLinks(path);
  const info = await lstat(path);
  need(info.isFile() && info.size <= max, "EXT_LIMIT_EXCEEDED");
  const hash = createHash("sha256");
  let count = 0;
  for await (const chunk of createReadStream(path)) {
    count += chunk.length;
    need(count <= max, "EXT_LIMIT_EXCEEDED");
    hash.update(chunk);
  }
  const after = await lstat(path);
  need(
    count === info.size &&
      after.size === info.size &&
      after.mtimeMs === info.mtimeMs &&
      after.ctimeMs === info.ctimeMs,
    "EXT_SOURCE_CHANGED",
  );
  return hash.digest("hex");
}

export async function copyExtensionTree(
  source: string,
  destination: string,
  budget = fileBudget(),
): Promise<ExtensionFileEntry[]> {
  const files = await listExtensionFiles(source, budget);
  await mkdir(destination, { recursive: true });
  for (const file of files) {
    const target = safeExtensionPath(destination, file.path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(safeExtensionPath(source, file.path), target);
    need((await fileDigest(target)) === file.sha256, "EXT_SOURCE_CHANGED");
  }
  const after = await listExtensionFiles(source);
  need(extensionTreeDigest(files) === extensionTreeDigest(after), "EXT_SOURCE_CHANGED");
  return files;
}

/** ZIP writing uses yazl's stream, bounded input enumeration and exclusive temporary output. */
export async function writeExtensionZip(
  destination: string,
  files: Array<{ source?: string; data?: Buffer; path: string; expectedSha256?: string }>,
  temporaryId: string = randomUUID(),
): Promise<void> {
  need(/^[a-f0-9-]{36}$/.test(temporaryId), "EXT_INPUT_INVALID");
  const registry = new PathRegistry();
  const budget = fileBudget(true);
  for (const item of files) {
    registry.add(item.path, false);
    if (item.source) {
      await assertNoLinks(item.source);
      useBudget(budget, (await lstat(item.source)).size);
    } else {
      need(item.data);
      useBudget(budget, item.data.length);
    }
  }
  await mkdir(dirname(destination), { recursive: true });
  const temporary = join(dirname(destination), `.mzext-${temporaryId}.partial`);
  try {
    const zip = new ZipFile();
    const output = zip.outputStream as Readable;
    zip.on("error", (error) => output.destroy(error));
    const stream = pipeline(zip.outputStream, createWriteStream(temporary, { flags: "wx" }));
    // Attach the rejection handler before writing to avoid unhandled stream errors.
    void stream.catch(() => {});
    for (const item of files) {
      if (item.source) {
        const size = (await lstat(item.source)).size,
          hash = createHash("sha256");
        let count = 0;
        const checked = new Transform({
          transform(chunk: Buffer, _encoding, next) {
            count += chunk.length;
            if (count > size) return next(extensionError("EXT_SOURCE_CHANGED"));
            hash.update(chunk);
            next(null, chunk);
          },
          flush(next) {
            if (
              count !== size ||
              (item.expectedSha256 && hash.digest("hex") !== item.expectedSha256)
            )
              return next(extensionError("EXT_SOURCE_CHANGED"));
            next();
          },
        });
        const input = createReadStream(item.source);
        input.on("error", (error) => checked.destroy(error));
        checked.on("error", (error) => {
          input.destroy();
          output.destroy(error);
        });
        zip.addReadStream(input.pipe(checked), item.path, { compress: true, size });
      } else zip.addBuffer(item.data!, item.path, { compress: true });
    }
    zip.end();
    await stream;
    const handle = await open(temporary, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export async function readExtensionJson(path: string, maxBytes = 1024 * 1024): Promise<any> {
  await assertNoLinks(path);
  need((await lstat(path)).size <= maxBytes, "EXT_LIMIT_EXCEEDED");
  try {
    const value = JSON.parse(await readFile(path, "utf8"));
    need(value && typeof value === "object" && !Array.isArray(value));
    return value;
  } catch (error) {
    if ((error as any).errorCode) throw error;
    throw extensionError("EXT_MANIFEST_INVALID");
  }
}
