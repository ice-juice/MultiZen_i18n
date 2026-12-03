import { spawn, type ChildProcess } from "node:child_process";
import { open } from "node:fs/promises";
import { win32 } from "node:path";
import extractZip from "extract-zip";

/** Git Bash's GNU tar treats D: as a remote host. Always use Windows bsdtar. */
export function windowsSystemTarPath(systemRoot = process.env.SystemRoot): string {
  if (!systemRoot || !/^[A-Za-z]:[\\/]/.test(systemRoot) || /["\r\n\0]/.test(systemRoot)
      || systemRoot.split(/[\\/]/).some(part => part === "..")) {
    throw new Error("A local absolute SystemRoot is required for the Windows archive extractor");
  }
  return win32.join(systemRoot, "System32", "tar.exe");
}

export interface WindowsArchiveExtraction {
  extractor: "extract-zip" | "windows-system-tar";
  childSpawned: boolean;
  commandArgs: string[];
  transport: "node-unicode-filesystem" | "seekable-stdin-with-unicode-cwd";
  inputSize: number;
  inputMetadataUnchanged: true;
  childExitCode: number | null;
  cleanupConfirmed: true;
}

async function extractWindowsZip(archivePath: string, destination: string): Promise<WindowsArchiveExtraction> {
  const input = await open(archivePath, "r");
  let entriesStarted = 0;
  try {
    const before = await input.stat();
    if (!before.isFile()) throw new Error("Windows archive input must be a regular file");
    // Existing production dependency. ZIP UTF-8 names are decoded by yauzl and
    // written with Node's wide filesystem APIs, independent of Windows ACP.
    // Do not race this Promise against a timer: extract-zip has no cancellation
    // API, so such a timeout could report completion while writes still run.
    try {
      await extractZip(archivePath, { dir: destination, onEntry(entry) {
        entriesStarted++;
        if (((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000) {
          throw new Error("Windows browser ZIP must not contain symbolic links");
        }
      } });
    } catch (error) {
      // A successful extraction Promise includes final file writes and ZIP
      // close. An error after an entry began cannot certify all writer streams
      // have quiesced; preserve partials rather than delete under a writer.
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
        extractor: "extract-zip", childSpawned: false, commandArgs: [],
        cleanupConfirmed: entriesStarted === 0, partialWritesMayRemain: entriesStarted > 0,
      });
    }
    const after = await input.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw Object.assign(new Error("Windows archive input changed during extraction"), { cleanupConfirmed: true });
    }
    return { extractor: "extract-zip", childSpawned: false, commandArgs: [], transport: "node-unicode-filesystem",
      inputSize: before.size, inputMetadataUnchanged: true, childExitCode: null, cleanupConfirmed: true };
  } finally { await input.close(); }
}

/** No Unicode filename or drive-letter argument reaches tar's ANSI argv. */
export async function extractWindowsBrowserArchive(archivePath: string, destination: string): Promise<WindowsArchiveExtraction> {
  if (process.platform !== "win32") throw new Error("Windows system archive extraction requires Windows");
  const compressedTar = /\.(tar\.gz|tgz)(\.partial)?$/i.test(archivePath);
  if (!compressedTar) return extractWindowsZip(archivePath, destination);
  const commandArgs = ["-xzf", "-"];
  // Node opens the Unicode archive using a wide filesystem API. Inheriting its
  // read-only handle as stdin avoids path conversion. libuv passes Unicode cwd via
  // CreateProcessW separately from argv. No path goes through ANSI argv and no
  // bytes go through text conversion, a shell, or a temporary archive copy.
  const input = await open(archivePath, "r");
  let child: ChildProcess | undefined, closed = false;
  let exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const before = await input.stat();
    if (!before.isFile()) throw new Error("Windows archive input must be a regular file");
    child = spawn(windowsSystemTarPath(), commandArgs, { cwd: destination, windowsHide: true, stdio: [input.fd, "ignore", "pipe"] });
    let stderr = "", spawnError: Error | undefined, streamError: Error | undefined;
    child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-16384); });
    child.stderr!.once("error", error => { streamError = error; if (!closed) child!.kill(); });
    child.once("error", error => { spawnError = error; });
    exit = new Promise(resolve => {
      child!.once("close", (code, signal) => { closed = true; resolve({ code, signal }); });
    });
    const result = await Promise.race([
      exit,
      new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => reject(new Error("WINDOWS_ARCHIVE_EXTRACTION_TIMEOUT")), 300_000);
      }),
    ]);
    if (spawnError || streamError || result.code !== 0) {
      throw new Error(`Windows system archive extraction failed (exit ${result.code}, signal ${result.signal ?? "none"}). `
        + [spawnError?.message, streamError?.message, stderr.trim()].filter(Boolean).join(" "));
    }
    const after = await input.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error("Windows archive input changed during extraction");
    return { extractor: "windows-system-tar", childSpawned: true, commandArgs, transport: "seekable-stdin-with-unicode-cwd", inputSize: before.size, inputMetadataUnchanged: true,
      childExitCode: result.code, cleanupConfirmed: true };
  } catch (error) {
    // Only this invocation's process handle is eligible for termination.
    // No process-name matching or alternate-extractor retry is permitted.
    if (child && !closed) child.kill();
    let cleanupDeadline: ReturnType<typeof setTimeout> | undefined;
    try {
      if (exit) await Promise.race([exit, new Promise<never>((_resolve, reject) => {
        cleanupDeadline = setTimeout(() => reject(Object.assign(new Error("WINDOWS_ARCHIVE_CHILD_CLEANUP_UNCONFIRMED"),
          { cleanupConfirmed: false, commandArgs })), 5000);
      })]);
    } finally { if (cleanupDeadline) clearTimeout(cleanupDeadline); }
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { cleanupConfirmed: true, commandArgs,
      extractor: "windows-system-tar", childSpawned: !!child });
  } finally { if (deadline) clearTimeout(deadline); await input.close(); }
}
