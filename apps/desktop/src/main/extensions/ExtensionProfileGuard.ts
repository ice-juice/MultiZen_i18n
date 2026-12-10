import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, open, readlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { hostname } from "node:os";
import { promisify } from "node:util";
import { extensionError } from "./extensionErrors";

const execFileAsync = promisify(execFile);

/** Covers browsers started outside MultiZen's in-memory lifecycle coordinator. Never terminates a process. */
export async function assertExtensionProfileStopped(directory: string): Promise<void> {
  const root = resolve(directory);
  if (process.platform === "win32") {
    // The script is constant. The target is passed via an environment variable, never interpolated into PowerShell code.
    const script =
      "$ErrorActionPreference='Stop'; $target=$env:MULTIZEN_EXTENSION_GUARD_DIR; $found=@(Get-CimInstance Win32_Process -Filter \"Name = 'chrome.exe' OR Name = 'camoufox.exe' OR Name = 'firefox.exe'\" | Where-Object { $line=$_.CommandLine; if(-not $line){return $false}; $tokens=[regex]::Matches($line,'(?:[^\\s\"]|\"[^\"]*\")+') | ForEach-Object { $_.Value.Replace([string][char]34,'') }; foreach($token in $tokens){$value=$token -replace '^--user-data-dir=',''; if($value.TrimEnd('\\','/').Equals($target.TrimEnd('\\','/'),[StringComparison]::OrdinalIgnoreCase)){return $true}}; return $false }); [Console]::Write($found.Count)";
    try {
      const result = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        {
          windowsHide: true,
          timeout: 10000,
          maxBuffer: 1024,
          env: { ...process.env, MULTIZEN_EXTENSION_GUARD_DIR: root },
        },
      );
      if (!/^0\s*$/.test(result.stdout)) throw extensionError("EXT_SOURCE_BUSY");
    } catch (error) {
      if ((error as any).errorCode) throw error;
      // A failed process query cannot establish that a user's source is stopped.
      throw extensionError("EXT_SOURCE_BUSY", "Unable to verify external browser ownership");
    }
  }
  for (const name of ["parent.lock", ".parentlock", "SingletonLock"]) {
    const path = join(root, name);
    if (!existsSync(path)) continue;
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      const target = await readlink(path),
        match = /^(.*)-(\d+)$/.exec(target);
      if (!match || match[1] !== hostname()) throw extensionError("EXT_SOURCE_BUSY");
      try {
        process.kill(Number(match[2]), 0);
        throw extensionError("EXT_SOURCE_BUSY");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH")
          throw extensionError("EXT_SOURCE_BUSY");
      }
    } else {
      try {
        const handle = await open(path, "r+");
        await handle.close();
      } catch {
        throw extensionError("EXT_SOURCE_BUSY");
      }
    }
  }
}
