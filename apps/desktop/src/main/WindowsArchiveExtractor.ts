import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

/** Git Bash's GNU tar treats D: as a remote host. Always use Windows bsdtar. */
export function windowsSystemTarPath(systemRoot = process.env.SystemRoot): string {
  if (!systemRoot || !/^[A-Za-z]:[\\/]/.test(systemRoot) || /["\r\n\0]/.test(systemRoot)
      || systemRoot.split(/[\\/]/).some(part => part === "..")) {
    throw new Error("A local absolute SystemRoot is required for the Windows archive extractor");
  }
  return win32.join(systemRoot, "System32", "tar.exe");
}

export async function extractWindowsBrowserArchive(archivePath: string, destination: string): Promise<void> {
  if (process.platform !== "win32") throw new Error("Windows system archive extraction requires Windows");
  const compressedTar = /\.(tar\.gz|tgz)(\.partial)?$/i.test(archivePath);
  await execFileP(windowsSystemTarPath(), [compressedTar ? "-xzf" : "-xf", archivePath, "-C", destination], { windowsHide: true });
}
