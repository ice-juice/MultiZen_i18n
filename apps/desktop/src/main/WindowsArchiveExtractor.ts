import { createReadStream, createWriteStream, open as openFd, close as closeFd } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import * as yauzl from "yauzl";
import { Parser, type ReadEntry } from "tar";

const activeDestinations = new Set<string>();
const destinationKey = (path: string) => resolve(path).toLowerCase();

/** A timed-out operation retains its lease until all owned IO has settled. */
export function assertWindowsArchiveExtractionIdle(destination: string): void {
  if (activeDestinations.has(destinationKey(destination))) {
    throw Object.assign(new Error("WINDOWS_ARCHIVE_EXTRACTION_STILL_ACTIVE"), { cleanupConfirmed: false });
  }
}

export interface WindowsArchiveExtraction {
  extractor: "yauzl" | "node-tar";
  childSpawned: false;
  commandArgs: string[];
  transport: "node-unicode-filesystem";
  inputSize: number;
  inputMetadataUnchanged: true;
  childExitCode: null;
  cleanupConfirmed: true;
  filesWritten: number;
  outputStreamsClosed: number;
}

/** Validate before creating directories; neither reader may sanitize paths. */
function entryPath(root: string, name: string, directory: boolean): string {
  const normalized = name.replace(/^(\.\/)+/, "").replace(directory ? /\/$/ : /$^/, "");
  if (directory && (normalized === "" || normalized === ".")) return root;
  const parts = normalized.split("/");
  if (!normalized || /[\\\x00-\x1f<>:"|?*]/.test(normalized) || parts.some(part =>
    !part || part === "." || part === ".." || /[ .]$/.test(part)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error(`Unsafe Windows archive path: ${name}`);
  }
  const target = resolve(root, ...parts), rel = relative(root, target);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`Unsafe archive path: ${name}`);
  return target;
}

class OwnedWrites {
  readonly abort = new AbortController();
  filesWritten = 0;
  outputStreamsClosed = 0;
  error?: Error;
  constructor(readonly root: string) {}
  fail(error: unknown): void {
    this.error ??= error instanceof Error ? error : new Error(String(error));
    this.abort.abort(this.error);
  }
  async directories(target: string): Promise<void> {
    let current = this.root;
    for (const part of relative(this.root, target).split(sep).filter(Boolean)) {
      this.abort.signal.throwIfAborted();
      current = join(current, part);
      try { await mkdir(current); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Archive directory is not an ordinary directory: ${current}`);
    }
    this.abort.signal.throwIfAborted();
  }
  async file(target: string, input: Readable | ReadEntry): Promise<void> {
    // wx rejects existing files/links and Windows case-insensitive collisions.
    const output = createWriteStream(target, { flags: "wx" });
    this.filesWritten++;
    output.once("close", () => { this.outputStreamsClosed++; });
    await pipeline(input, output, { signal: this.abort.signal });
  }
}

async function extractZip(archive: string, writes: OwnedWrites): Promise<void> {
  // Own the descriptor even if parsing the central directory fails. yauzl.open
  // otherwise closes that failure descriptor without exposing its callback.
  const fd = await new Promise<number>((yes, no) => openFd(archive, "r", (error, fd) => error ? no(error) : yes(fd)));
  let zip: yauzl.ZipFile;
  try {
    zip = await new Promise<yauzl.ZipFile>((yes, no) => yauzl.fromFd(fd,
      { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true },
      (error, value) => error ? no(error) : yes(value)));
  } catch (error) {
    await new Promise<void>((yes, no) => closeFd(fd, failure => failure ? no(Object.assign(failure, { cleanupConfirmed: false })) : yes()));
    throw error;
  }
  const closed = new Promise<void>(yes => zip.once("close", yes));
  const fail = (error: Error) => writes.fail(error);
  zip.on("error", fail);
  try {
    for (;;) {
      writes.abort.signal.throwIfAborted();
      const entry = await new Promise<yauzl.Entry | undefined>((yes, no) => {
        const cleanup = () => {
          zip.off("entry", gotEntry); zip.off("end", ended); zip.off("error", failed);
          writes.abort.signal.removeEventListener("abort", canceled);
        };
        const gotEntry = (value: yauzl.Entry) => { cleanup(); yes(value); };
        const ended = () => { cleanup(); yes(undefined); };
        const failed = (error: Error) => { cleanup(); no(error); };
        const canceled = () => failed(writes.abort.signal.reason);
        zip.once("entry", gotEntry); zip.once("end", ended); zip.once("error", failed);
        writes.abort.signal.addEventListener("abort", canceled, { once: true });
        zip.readEntry();
      });
      if (!entry) break;
      const type = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (type && type !== 0o100000 && type !== 0o040000) throw new Error("Windows browser ZIP contains a link or special entry");
      if (entry.isEncrypted()) throw new Error("Encrypted browser ZIP is unsupported");
      const directory = type === 0o040000 || entry.fileName.endsWith("/");
      const target = entryPath(writes.root, entry.fileName, directory);
      await writes.directories(directory ? target : dirname(target));
      if (directory) continue;
      const input = await new Promise<Readable>((yes, no) => zip.openReadStream(entry, (error, stream) => error ? no(error) : yes(stream)));
      await writes.file(target, input);
    }
  } finally {
    // Each file pipeline has finished/closed before releasing the archive fd.
    zip.close();
    await closed;
    zip.off("error", fail);
  }
}

async function extractTar(archive: string, writes: OwnedWrites): Promise<void> {
  // tar owns format/UTF-8/PAX/gzip parsing only. Node owns every output stream;
  // Unpack's error-time close event does not await every fs.close callback.
  const parser = new Parser({ strict: true, gzip: true });
  const input = createReadStream(archive);
  const inputClosed = new Promise<void>(yes => input.once("close", yes));
  const pending = new Set<Promise<void>>();
  let parserDone!: () => void;
  const parsed = new Promise<void>(yes => { parserDone = yes; });
  const cancel = () => {
    input.destroy(writes.error);
    parser.abort(writes.error ?? new Error("Archive extraction canceled"));
    parserDone();
  };
  writes.abort.signal.addEventListener("abort", cancel, { once: true });
  parser.on("error", error => writes.fail(error));
  parser.on("close", parserDone);
  parser.on("ignoredEntry", () => writes.fail(new Error("Unsupported browser TAR entry")));
  parser.on("entry", (entry: ReadEntry) => {
    // Track mkdir too: it must not recreate a supposedly cleaned destination.
    const operation = (async () => {
      writes.abort.signal.throwIfAborted();
      const directory = entry.type === "Directory";
      if (!directory && entry.type !== "File" && entry.type !== "OldFile") throw new Error("Windows browser TAR contains a link or special entry");
      const target = entryPath(writes.root, entry.path, directory);
      await writes.directories(directory ? target : dirname(target));
      if (directory) entry.resume();
      else await writes.file(target, entry);
    })().catch(error => { writes.fail(error); entry.destroy(); }).finally(() => { pending.delete(operation); });
    pending.add(operation);
  });
  input.on("error", error => writes.fail(error));
  input.on("data", chunk => {
    try { if (!parser.write(chunk)) input.pause(); } catch (error) { writes.fail(error); }
  });
  parser.on("drain", () => { if (!writes.abort.signal.aborted) input.resume(); });
  input.on("end", () => { try { parser.end(); } catch (error) { writes.fail(error); } });
  try {
    if (writes.abort.signal.aborted) cancel();
    await parsed;
    await inputClosed;
    while (pending.size) await Promise.all(pending);
    if (writes.error) throw writes.error;
  } finally { writes.abort.signal.removeEventListener("abort", cancel); }
}

/** No external executable, locale conversion, or archive rewriting. */
export async function extractWindowsBrowserArchive(archivePath: string, destination: string): Promise<WindowsArchiveExtraction> {
  if (process.platform !== "win32") throw new Error("Windows archive extraction requires Windows");
  assertWindowsArchiveExtractionIdle(destination);
  const key = destinationKey(destination);
  activeDestinations.add(key);
  const extractor = /\.(tar\.gz|tgz)(\.partial)?$/i.test(archivePath) ? "node-tar" : "yauzl";
  const metadata = { extractor, childSpawned: false, commandArgs: [] } as const;
  let writes: OwnedWrites | undefined;
  let inputClosed = true, cleanupConfirmed = true;
  let timer: ReturnType<typeof setTimeout> | undefined, cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  const operation = (async (): Promise<WindowsArchiveExtraction> => {
    try {
      const destinationStat = await lstat(destination);
      if (!destinationStat.isDirectory() || destinationStat.isSymbolicLink()) throw new Error("Extraction destination must be an ordinary directory");
      writes = new OwnedWrites(await realpath(destination));
      const input = await open(archivePath, "r");
      inputClosed = false;
      try {
        const before = await input.stat();
        if (!before.isFile()) throw new Error("Archive input must be a regular file");
        if (extractor === "yauzl") await extractZip(archivePath, writes);
        else await extractTar(archivePath, writes);
        const after = await input.stat();
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error("Archive input changed during extraction");
        if (writes.outputStreamsClosed !== writes.filesWritten) throw new Error("Archive output stream closure was not confirmed");
        return { ...metadata, commandArgs: [], transport: "node-unicode-filesystem", inputSize: before.size, inputMetadataUnchanged: true,
          childExitCode: null, cleanupConfirmed: true, filesWritten: writes.filesWritten, outputStreamsClosed: writes.outputStreamsClosed };
      } finally { await input.close(); inputClosed = true; }
    } catch (error) {
      cleanupConfirmed = inputClosed && (error as { cleanupConfirmed?: boolean } | null)?.cleanupConfirmed !== false
        && (!writes || writes.filesWritten === writes.outputStreamsClosed);
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { ...metadata, cleanupConfirmed,
        partialWritesMayRemain: !cleanupConfirmed,
        filesWritten: writes?.filesWritten ?? 0, outputStreamsClosed: writes?.outputStreamsClosed ?? 0 });
    } finally { if (cleanupConfirmed) activeDestinations.delete(key); }
  })();
  try {
    return await Promise.race([operation, new Promise<never>((_yes, no) => {
      // Referenced timers expose dangling readers instead of a silent exit.
      // A stuck cancellation retains the lease and preserves partials.
      timer = setTimeout(() => {
        writes?.fail(new Error("WINDOWS_ARCHIVE_EXTRACTION_TIMEOUT"));
        cleanupTimer = setTimeout(() => no(Object.assign(new Error("WINDOWS_ARCHIVE_CLEANUP_UNCONFIRMED"),
          { ...metadata, cleanupConfirmed: false, partialWritesMayRemain: true })), 5000);
      }, 300_000);
    })]);
  } finally { if (timer) clearTimeout(timer); if (cleanupTimer) clearTimeout(cleanupTimer); }
}
