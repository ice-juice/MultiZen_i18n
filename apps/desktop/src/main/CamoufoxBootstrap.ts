import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { promisify } from "node:util";
import { app } from "electron";
import { appFetch } from "./AppNetwork";
import extract from "extract-zip";
import type { ChromiumStatus } from "@multizen/types";
import type { EngineBootstrap } from "./engineRegistry.ts";
import { kernelError, type InstalledKernel, type KernelManifest } from "./kernel/KernelPackage";
import { atomicKernelJson, installKernelDirectory, recoverKernelImport } from "./kernel/KernelInstall";

const execFileP = promisify(execFile);

/**
 * Engine bootstrap for Camoufox (the Firefox-family engine): downloads +
 * verifies + locates the Camoufox binary and reports readiness, mirroring
 * {@link ChromiumBootstrap} so the registry can treat both uniformly.
 *
 * SECURITY — the binary download is integrity-checked, fail-closed. camoufox-js's
 * own fetcher downloads the latest release in its supported RANGE with NO hash
 * check, which would let a compromised upstream / swapped asset / TLS-intercepting
 * proxy deliver arbitrary native code that we then chmod +x and execute. So we do
 * NOT use camoufox-js's fetcher: we download an EXACT pinned tag ourselves over
 * Electron's `net` (Chromium TLS stack), verify it against an embedded per-platform
 * SHA-256 before extraction, and only then let camoufox-js LOCATE the result. Same
 * rigor as ChromiumBootstrap's SHA256SUMS check.
 *
 * The pin is trust-on-first-use: the hashes below are GitHub's server-computed
 * asset digests for {@link CAMOUFOX_PIN.tag}. Upgrading the browser = bump the tag
 * + hashes here (and re-run the security review). The camoufox-js version stays
 * coupled to the browser version, so a browser bump usually rides a camoufox-js bump.
 * Offline packages are a separate, user-confirmed trust path: their per-file
 * hashes detect transfer corruption, not upstream authenticity. They must match
 * this version pin; imported version markers explicitly record offlinePackage.
 *
 * camoufox-js (and its native deps) is imported LAZILY — only inside `ensure()` —
 * so it never touches app startup for Chromium-engine users.
 */
type Pkgman = typeof import("camoufox-js/dist/pkgman.js");

/**
 * Pinned Camoufox release + the SHA-256 of each platform asset. daijro/camoufox
 * publishes no checksums file, so these were captured from GitHub's asset
 * `digest` field for the tag. Keys are camoufox-js's platform tokens; the asset
 * is `camoufox-<version>-<release>-<key>.zip`.
 *
 * WHEN BUMPING: the tag MUST stay inside the installed camoufox-js's supported
 * version range (CONSTRAINTS in camoufox-js/dist/__version__.js). If it drifts
 * outside, camoufox-js's launchPath() treats our verified install as
 * unsupported and fires its OWN unverified download in the background — silently
 * re-opening the integrity hole this whole module exists to close. Bump the pin
 * and camoufox-js together, and re-run the security review.
 */
const CAMOUFOX_PIN = {
  tag: "v152.0.4-beta.30",
  version: "152.0.4",
  release: "beta.30",
  sha256: {
    "mac.arm64": "3b43e766574f286a6a63296cf58b660b7a3120952086c869b4df4c9a71604bc3",
    "mac.x86_64": "f12f90a3650478e670064a2f071c13b998fdd1125f79dc9f6cad5a9b9395b4bc",
    "win.x86_64": "ea52a02fb1cfb1813ef6a326bea03fb2b650c9774143d953a94a27bfc8f10072",
    "win.i686": "01bd3383af3707f7f44f39f91f060a40e0d5909146ec6fdb439687bf4d4e4fac",
    "lin.x86_64": "5720d45b894ce1770543de024c6f10d514b38be560fa2dc3226b3d8586caf672",
    "lin.arm64": "60447260af8bebdb0ec3f2aa72f687b879e5598367303de2e3fdbc7a5be8c124",
  } as Record<string, string>,
} as const;

/** camoufox-js's platform token for this host (used in the asset name). */
function platformKey(): string {
  const a = process.arch;
  const p = process.platform;
  if (p === "darwin") return a === "arm64" ? "mac.arm64" : "mac.x86_64";
  if (p === "win32") return a === "ia32" ? "win.i686" : "win.x86_64";
  if (p === "linux") return a === "arm64" ? "lin.arm64" : "lin.x86_64";
  throw new Error(`Unsupported platform for Camoufox: ${p}/${a}`);
}

interface CamoufoxBootstrapEvents {
  status: (status: ChromiumStatus) => void;
}

export class CamoufoxBootstrap extends EventEmitter implements EngineBootstrap {
  private status: ChromiumStatus = { kind: "missing" };
  private binaryPath: string | null = null;
  /** Non-null while an ensure() install is running, to collapse concurrent
   *  callers onto one download (see ensure()). */
  private ensureInFlight: Promise<ChromiumStatus> | null = null;
  private offlineBusy = false;

  isOfflineBusy(): boolean { return this.offlineBusy; }
  offlineStorageRoot(): string { return app.getPath("userData"); }
  async withOfflineOperation<T>(operation: () => Promise<T>): Promise<T> {
    if (this.offlineBusy || this.ensureInFlight) throw kernelError("KERNEL_BUSY");
    this.offlineBusy = true;
    try { await recoverKernelImport(this.offlineStorageRoot(), "camoufox"); return await operation(); }
    finally { this.offlineBusy = false; }
  }
  async offlineInstallation(): Promise<InstalledKernel | null> {
    const binary = await this.findCached(); if (!binary) return null;
    const directory = join(this.offlineStorageRoot(), "camoufox");
    return { engine: "camoufox", version: pinnedVersion(), directory, executable: binary.slice(directory.length + 1).replace(/\\/g, "/") };
  }
  validateOfflineManifest(manifest: KernelManifest): void {
    if (manifest.engine !== "camoufox" || manifest.version !== pinnedVersion()) throw kernelError("KERNEL_VERSION_UNSUPPORTED");
    const executable = process.platform === "darwin" ? "Camoufox.app/Contents/MacOS/camoufox" : process.platform === "win32" ? "camoufox.exe" : "camoufox-bin";
    if (manifest.executable !== executable) throw kernelError("KERNEL_EXECUTABLE_INVALID");
  }
  async installOffline(stage: string, manifest: KernelManifest): Promise<ChromiumStatus> {
    if (!this.offlineBusy) throw kernelError("KERNEL_BUSY");
    this.validateOfflineManifest(manifest);
    await atomicKernelJson(join(stage, "version.json"), { version: CAMOUFOX_PIN.version, release: CAMOUFOX_PIN.release, offlinePackage: true });
    await installKernelDirectory(this.offlineStorageRoot(), "camoufox", "camoufox", stage);
    this.binaryPath = await this.findCached(); if (!this.binaryPath) throw kernelError("KERNEL_IMPORT_FAILED");
    this.setStatus({ kind: "ready", version: pinnedVersion(), binaryPath: this.binaryPath }); return this.status;
  }

  getSearchCandidateRoot(): string {
    return join(app.getPath("userData"), "camoufox-search-candidates");
  }

  /** An adopted profile can use its verified resource generation even if the
   * upstream cache was upgraded or removed. This never changes the global pin. */
  async resolveAdoptedSearchCandidate(browserProfileDirectory: string): Promise<import("./search/camoufoxSearch").CamoufoxSearchCandidate | undefined> {
    const { resolveAdoptedCamoufoxSearchCandidate } = await import("./search/camoufoxSearch");
    // A missing generation on a new device may be rebuilt after the original
    // archive is verified. An existing but corrupt generation still throws.
    return resolveAdoptedCamoufoxSearchCandidate(browserProfileDirectory, this.getSearchCandidateRoot(), { allowMissing: true });
  }

  override on<K extends keyof CamoufoxBootstrapEvents>(
    event: K,
    listener: CamoufoxBootstrapEvents[K],
  ): this {
    return super.on(event, listener);
  }

  override emit<K extends keyof CamoufoxBootstrapEvents>(
    event: K,
    ...args: Parameters<CamoufoxBootstrapEvents[K]>
  ): boolean {
    return super.emit(event, ...args);
  }

  getStatus(): ChromiumStatus {
    return this.status;
  }

  /** Local-only discovery: do not invoke pkgman's implicit downloader. */
  async probe(): Promise<ChromiumStatus> {
    if (this.ensureInFlight || this.offlineBusy) return this.status;
    const before = this.status;
    try { await recoverKernelImport(this.offlineStorageRoot(), "camoufox"); }
    catch { this.setStatus({ kind: "error", message: "KERNEL_RECOVERY_FAILED", errorCode: "KERNEL_RECOVERY_FAILED" }); return this.status; }
    const binaryPath = await this.findCached();
    if (!this.ensureInFlight && !this.offlineBusy && this.status === before) {
      this.binaryPath = binaryPath;
      this.setStatus(binaryPath ? { kind: "ready", version: pinnedVersion(), binaryPath } : { kind: "missing" });
    }
    return this.status;
  }

  private async findCached(): Promise<string | null> {
    const installDir = join(app.getPath("userData"), "camoufox");
    if (!await this.installedMatchesPin(join(installDir, "version.json"))) return null;
    // Paths in the pinned archive, matching pkgman's LAUNCH_FILE mapping.
    const relative = process.platform === "darwin" ? "Camoufox.app/Contents/MacOS/camoufox"
      : process.platform === "win32" ? "camoufox.exe" : "camoufox-bin";
    const binary = join(installDir, relative);
    try { return (await stat(binary)).isFile() ? binary : null; }
    catch { return null; }
  }

  /** Known after local discovery or a successful ensure(). */
  getInstalledVersion(): string | null {
    return this.status.kind === "ready" ? this.status.version : null;
  }

  resolveBinaryPath(): string {
    if (!this.binaryPath) {
      throw new Error("Camoufox is not ready — call ensure() before resolveBinaryPath()");
    }
    return this.binaryPath;
  }

  async ensure(): Promise<ChromiumStatus> {
    if (this.offlineBusy) throw kernelError("KERNEL_BUSY");
    // Collapse concurrent callers onto one install. Two Camoufox launches in
    // quick succession would otherwise start two downloads/extractions into the
    // same dir. Memoized only WHILE IN FLIGHT (cleared on settle), so a later
    // ensure() after the dir is cleared still re-runs.
    if (this.ensureInFlight) return this.ensureInFlight;
    this.ensureInFlight = this.doEnsure().finally(() => {
      this.ensureInFlight = null;
    });
    return this.ensureInFlight;
  }

  private async doEnsure(): Promise<ChromiumStatus> {
    await recoverKernelImport(this.offlineStorageRoot(), "camoufox");
    const installDir = join(app.getPath("userData"), "camoufox");
    // This remains the original pinned package. The Firefox driver may select
    // a separately verified, derived search-resource candidate per adopted
    // profile; it never modifies this source install or this global location.
    // Always app-controlled. We deliberately OVERRIDE any inherited
    // CAMOUFOX_INSTALL_DIR: honoring it would let anyone able to influence the
    // app's environment (launchd user env, a poisoned shell profile, a wrapper
    // bundle) point camoufox-js at a pre-planted binary we'd then execute.
    process.env.CAMOUFOX_INSTALL_DIR = installDir;

    // Already installed at the pinned version? Trust the prior verified extract
    // (parity with ChromiumBootstrap, which trusts its cached copy via
    // current.json rather than re-hashing a multi-hundred-MB tree each launch).
    const versionFile = join(installDir, "version.json");
    const cached = await this.findCached();
    if (cached) {
      this.binaryPath = cached;
      this.setStatus({ kind: "ready", version: pinnedVersion(), binaryPath: cached });
      return this.status;
    }

    const key = platformKey();
    const expectedSha = CAMOUFOX_PIN.sha256[key];
    if (!expectedSha) throw new Error(`No pinned Camoufox hash for platform ${key}`);
    const assetName = `camoufox-${CAMOUFOX_PIN.version}-${CAMOUFOX_PIN.release}-${key}.zip`;
    const url = `https://github.com/daijro/camoufox/releases/download/${CAMOUFOX_PIN.tag}/${assetName}`;

    this.setStatus({
      kind: "downloading",
      bytesReceived: 0,
      bytesTotal: 0,
      version: CAMOUFOX_PIN.version,
    });
    try {
      // Start from a clean dir so a stale/older extraction can never be mixed
      // with the new one (also removes a partial from a previous failed run).
      await rm(installDir, { recursive: true, force: true });
      await mkdir(installDir, { recursive: true });

      const zipPath = join(installDir, `${assetName}.partial`);
      await downloadAndVerify(url, zipPath, expectedSha, (received, total) =>
        this.setStatus({
          kind: "downloading",
          bytesReceived: received,
          bytesTotal: total,
          version: CAMOUFOX_PIN.version,
        }),
      );

      this.setStatus({ kind: "extracting", version: CAMOUFOX_PIN.version });
      await extract(zipPath, { dir: installDir });
      await rm(zipPath, { force: true });

      // Executable bits: extract-zip preserves zip modes, but make the launch
      // binary runnable regardless (Windows: no-op).
      if (process.platform !== "win32") {
        await execFileP("chmod", ["-R", "755", installDir]);
      }

      // Write the layout marker camoufox-js looks for, so launchPath() locates
      // our verified install instead of firing its own unverified re-download.
      await writeFile(
        versionFile,
        JSON.stringify({ version: CAMOUFOX_PIN.version, release: CAMOUFOX_PIN.release }),
      );

      const pkgman: Pkgman = await import("camoufox-js/dist/pkgman.js");
      const p = pkgman.launchPath();
      this.binaryPath = p;
      this.setStatus({ kind: "ready", version: pinnedVersion(), binaryPath: p });
    } catch (e) {
      this.setStatus({ kind: "error", message: (e as Error).message });
      throw e;
    }
    return this.status;
  }

  private async installedMatchesPin(versionFile: string): Promise<boolean> {
    try {
      const v = JSON.parse(await readFile(versionFile, "utf8")) as {
        version?: string;
        release?: string;
      };
      return v.version === CAMOUFOX_PIN.version && v.release === CAMOUFOX_PIN.release;
    } catch {
      return false;
    }
  }

  private setStatus(next: ChromiumStatus): void {
    this.status = next;
    this.emit("status", next);
  }
}

function pinnedVersion(): string {
  return `${CAMOUFOX_PIN.version}-${CAMOUFOX_PIN.release}`;
}

/**
 * Download `url` to `outPath` over Electron's `net` (Chromium network stack, so
 * it inherits the browser's TLS behaviour and AV allow-listing), hashing as it
 * streams, and verify the SHA-256 against `expectedSha` FAIL-CLOSED. A mismatch
 * means the bytes were altered in transit or tampered upstream — we scrub and
 * throw rather than execute them. Bounded retry for flaky links.
 */
async function downloadAndVerify(
  url: string,
  outPath: string,
  expectedSha: string,
  onProgress?: (received: number, total: number) => void,
): Promise<void> {
  const MAX_ATTEMPTS = 3;
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await rm(outPath, { force: true });
      const res = await appFetch(url);
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(()=>{});
        throw new Error(`HTTP ${res.status} fetching Camoufox archive`);
      }
      const total = Number(res.headers.get("content-length") ?? 0);
      const hash = createHash("sha256");
      const out = createWriteStream(outPath);
      // A persistent 'error' listener so a write failure (disk full, EACCES,
      // EIO) raised while we're awaiting reader.read() has a handler — otherwise
      // it's an unhandled 'error' on the stream and takes down the main process
      // (there is no global uncaughtException handler). We surface it into the
      // attempt's catch instead. Mirrors ChromiumBootstrap's stream.on("error").
      let streamErr: Error | null = null;
      out.on("error", (e: Error) => {
        streamErr = e;
      });
      let received = 0;
      const reader = res.body.getReader();
      try {
        for (;;) {
          if (streamErr) throw streamErr;
          const { done, value } = await reader.read();
          if (done) break;
          hash.update(value);
          received += value.length;
          if (!out.write(value)) await once(out, "drain");
          onProgress?.(received, total);
        }
      } finally {
        await reader.cancel().catch(()=>{});
        out.end();
        // 'close' still fires after 'error'; swallow a possible rejection here
        // since streamErr is checked explicitly below.
        await once(out, "close").catch(() => {});
      }
      if (streamErr) throw streamErr;

      const sha = hash.digest("hex");
      if (sha !== expectedSha) {
        await rm(outPath, { force: true });
        throw new Error(
          `Camoufox checksum mismatch (got ${sha.slice(0, 12)}…, expected ` +
            `${expectedSha.slice(0, 12)}…) — the download was altered in transit ` +
            `or tampered upstream. Refusing to run it.`,
        );
      }
      return;
    } catch (e) {
      lastError = e as Error;
      if (attempt < MAX_ATTEMPTS) await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }

  await rm(outPath, { force: true });
  throw new Error(
    `Could not download a verified Camoufox archive after ${MAX_ATTEMPTS} attempts. ` +
      `Last error: ${lastError?.message ?? "unknown"}.`,
  );
}
