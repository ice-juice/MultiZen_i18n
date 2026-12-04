import { app } from "electron";
import { EventEmitter } from "node:events";
import electronUpdater from "electron-updater";
import type { UpdateInfo, ProgressInfo } from "electron-updater";
import type { AppSettings } from "@multizen/settings-store";
import type { UpdateStatus } from "@multizen/types";
import { appFetch, withUpdaterNetwork } from "./AppNetwork";
import { APPLICATION_LATEST_RELEASE_API, APPLICATION_RELEASE_SOURCE, applicationDownloadUrl } from "../shared/releaseSource";

// electron-updater is CommonJS; in our ESM main we pull `autoUpdater` off the
// default export rather than a named import (which the CJS↔ESM interop doesn't
// reliably provide).
const { autoUpdater } = electronUpdater;

const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4h
const POST_LAUNCH_DELAY_MS = 8_000; // let first-run + window settle first

interface UpdaterEvents {
  status: (status: UpdateStatus) => void;
}

interface UpdaterServiceOptions {
  /** Live accessor for current settings (re-read each time, never cached). */
  getSettings: () => AppSettings;
  /** Host-controlled platform values, also used by platform behavior tests. */
  platform?: NodeJS.Platform;
  arch?: string;
}

/**
 * App self-update via electron-updater, wrapped so the renderer sees a single
 * {@link UpdateStatus} stream (mirrors {@link ChromiumBootstrap}).
 *
 * Platform behaviour:
 *   - Windows (NSIS) + Linux (AppImage): full flow — background check →
 *     autoDownload → "ready" → quitAndInstall on restart.
 *   - macOS: CHECK-ONLY. Auto-install is impossible without an Apple Developer
 *     ID (Squirrel.Mac rejects the ad-hoc signature), so we never download or
 *     install; on a newer version we emit a terminal "available" with a DMG
 *     deep-link and let the user download manually. Failures use safe UI codes.
 *
 * No network requests when `!app.isPackaged` (dev) or Linux is not running an
 * AppImage. Manual checks report that capability instead of claiming "latest".
 */
export class UpdaterService extends EventEmitter {
  private status: UpdateStatus = { kind: "idle" };
  private lastCheckedAt = 0;
  private checking = false;
  private lastManual = false;
  private pendingVersion: string | null = null;
  private interval: NodeJS.Timeout | null = null;
  private started = false;
  private disposed = false;
  private initialTimer: NodeJS.Timeout | null = null;
  private installErrorListener: ((error: Error) => void) | null = null;
  private readonly getSettings: () => AppSettings;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly isMac: boolean;
  private lastAutoUpdate: boolean;

  constructor(opts: UpdaterServiceOptions) {
    super();
    this.getSettings = opts.getSettings;
    this.platform = opts.platform ?? process.platform;
    this.arch = opts.arch ?? process.arch;
    this.isMac = this.platform === "darwin";
    this.lastAutoUpdate = opts.getSettings().autoUpdate;
  }

  override on<K extends keyof UpdaterEvents>(event: K, listener: UpdaterEvents[K]): this {
    return super.on(event, listener);
  }
  override emit<K extends keyof UpdaterEvents>(
    event: K,
    ...args: Parameters<UpdaterEvents[K]>
  ): boolean {
    return super.emit(event, ...args);
  }

  getStatus(): UpdateStatus {
    return this.status;
  }

  /** Epoch ms of the last completed check, or 0 if never. */
  getLastCheckedAt(): number {
    return this.lastCheckedAt;
  }

  /** Wire electron-updater and schedule background checks. Safe to call once. */
  init(): void {
    if (this.started || this.disposed) return; // idempotent — never double-wire listeners/timers
    this.started = true;
    if (!app.isPackaged) {
      // Dev: there is no app-update.yml and no installer to swap. Stay idle.
      return;
    }
    // Pin the provider in the running app as well as app-update.yml. Never
    // inherit an upstream repository from stale packaging metadata or env.
    autoUpdater.setFeedURL({ ...APPLICATION_RELEASE_SOURCE });
    autoUpdater.channel = APPLICATION_RELEASE_SOURCE.channel;
    autoUpdater.allowDowngrade = false; // setting channel otherwise enables it
    autoUpdater.autoDownload = !this.isMac;
    autoUpdater.autoInstallOnAppQuit = !this.isMac;
    autoUpdater.allowPrerelease = false;
    autoUpdater.fullChangelog = false;

    this.wireEvents();

    this.initialTimer = setTimeout(() => { this.initialTimer = null; void this.maybeAutoCheck(); }, POST_LAUNCH_DELAY_MS);
    this.interval = setInterval(() => void this.maybeAutoCheck(), CHECK_INTERVAL_MS);
  }

  /** Cancel our scheduling only. Keep electron-updater's staged installer and
   * quit listeners intact, and never present an in-flight download as complete. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.interval) clearInterval(this.interval);
    this.initialTimer = null;
    this.interval = null;
    // A check still resolving must not automatically begin a fresh download.
    // This does not cancel a download already started by electron-updater.
    autoUpdater.autoDownload = false;
  }

  /** Manual check from the UI — bypasses the time gate but not the in-flight guard. */
  async checkForUpdates(opts: { manual: boolean }): Promise<UpdateStatus> {
    await this.runCheck(opts.manual);
    return this.status;
  }

  /** Apply a staged update (Windows/Linux only). Quits and relaunches. */
  installAndRestart(opts: { onError?: (error: Error) => void } = {}): void {
    if (this.isMac) return;
    if (this.installErrorListener) autoUpdater.off("error", this.installErrorListener);
    this.installErrorListener = null;
    let reported = false;
    const report = (error: Error): void => {
      if (reported) return;
      reported = true;
      if (this.installErrorListener === report) this.installErrorListener = null;
      autoUpdater.off("error", report);
      opts.onError?.(error);
    };
    if (opts.onError) {
      this.installErrorListener = report;
      autoUpdater.once("error", report);
    }
    try {
      // No success is inferred from this void API; Electron owns install/quit.
      autoUpdater.quitAndInstall();
    } catch (error) {
      if (!opts.onError) throw error;
      report(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * Build the download URL for a version. macOS → the arch-matched DMG asset;
   * other platforms → the release page (fallback only).
   */
  downloadUrlFor(version: string): string {
    return applicationDownloadUrl(version, this.platform, this.arch);
  }

  /** Re-evaluate after settings change (e.g. autoUpdate toggled on). */
  onSettingsChanged(): void {
    if (this.disposed) return;
    if (!app.isPackaged) return;
    const now = this.getSettings().autoUpdate;
    const enabled = now && !this.lastAutoUpdate;
    this.lastAutoUpdate = now;
    if (enabled) void this.maybeAutoCheck();
  }

  // ─── internals ──────────────────────────────────────────────────────

  private set(next: UpdateStatus): void {
    this.status = next;
    const detail = "version" in next ? ` ${next.version}` : "";
    process.stderr.write(`[updater] ${next.kind}${detail}\n`);
    this.emit("status", next);
  }

  private async maybeAutoCheck(): Promise<void> {
    if (this.disposed || !this.getSettings().autoUpdate) return;
    await this.runCheck(false);
  }

  private async runCheck(manual: boolean): Promise<void> {
    if (this.disposed) return;
    if (!app.isPackaged) {
      // Dev: give manual checks honest feedback, stay quiet otherwise.
      this.set(manual ? { kind: "unavailable", reason: "development" } : { kind: "idle" });
      return;
    }
    if (this.platform === "linux" && !process.env.APPIMAGE) {
      this.set(manual ? { kind: "unavailable", reason: "unsupported" } : { kind: "idle" });
      return;
    }
    if (this.checking || this.isStaged()) return;
    // Time gate (DIY — electron-updater has none) to avoid double-download.
    if (!manual && Date.now() - this.lastCheckedAt < CHECK_INTERVAL_MS) return;

    this.checking = true;
    this.lastManual = manual;
    try {
      this.set({ kind: "checking" });
      await withUpdaterNetwork(async () => {
        // A new repository can legitimately have no accessible stable release.
        // Check that explicitly instead of reporting "latest" or a proxy error.
        const response = await appFetch(APPLICATION_LATEST_RELEASE_API, {
          headers: { accept: "application/vnd.github+json" },
          cache: "no-store", signal: AbortSignal.timeout(15_000),
        });
        await response.body?.cancel().catch(() => {});
        if (this.disposed) return;
        if (response.status === 404) {
          this.set({ kind: "unavailable", reason: "no-release" });
          return;
        }
        if (!response.ok) {
          const limited = response.status === 429 || (response.status === 403 && (
            response.headers.get("x-ratelimit-remaining") === "0" || !!response.headers.get("retry-after")?.trim()
          ));
          throw Object.assign(new Error(`Release check HTTP ${response.status}`), {
            errorCode: limited ? "UPDATE_RATE_LIMITED" : response.status === 403 ? "UPDATE_ACCESS_DENIED" : "UPDATE_CHECK_FAILED",
          });
        }
        const result = await autoUpdater.checkForUpdates();
        if (result === null && !this.disposed) {
          this.set({ kind: "unavailable", reason: "unsupported" });
        }
        await result?.downloadPromise;
      });
      // Stamp only on success so a transient failure (offline, 5xx) doesn't
      // arm the 4h gate and block the next auto-retry.
      this.lastCheckedAt = Date.now();
    } catch (e) {
      this.handleError(e as Error);
    } finally {
      this.checking = false;
    }
  }

  /** True while we hold a terminal, user-actionable state we must not downgrade. */
  private isStaged(): boolean {
    return this.status.kind === "ready" || this.status.kind === "available";
  }

  private wireEvents(): void {
    autoUpdater.on("checking-for-update", () => {
      // Don't wipe an already-staged update with a transient "checking".
      if (!this.isStaged()) this.set({ kind: "checking" });
    });

    autoUpdater.on("update-available", (info: UpdateInfo) => {
      this.pendingVersion = info.version;
      if (this.isMac) {
        // Terminal on macOS — we can't install, only point at the DMG.
        this.set({
          kind: "available",
          version: info.version,
          downloadUrl: this.downloadUrlFor(info.version),
        });
      }
      // Windows/Linux: autoDownload is running; wait for progress/downloaded.
    });

    autoUpdater.on("update-not-available", () => {
      // Keep a staged "ready"/"available" — a re-check must not hide a pending
      // restart (e.g. if the published release was yanked after we staged it).
      if (this.isStaged()) return;
      this.set(
        this.lastManual ? { kind: "up-to-date", version: app.getVersion() } : { kind: "idle" },
      );
    });

    autoUpdater.on("download-progress", (p: ProgressInfo) => {
      this.set({
        kind: "downloading",
        version: this.pendingVersion ?? app.getVersion(),
        percent: Math.round(p.percent),
        bytesPerSecond: p.bytesPerSecond,
      });
    });

    autoUpdater.on("update-downloaded", (info: UpdateInfo) => {
      this.set({ kind: "ready", version: info.version });
    });

    autoUpdater.on("error", (err: Error) => this.handleError(err));
  }

  private handleError(err: Error): void {
    if (this.isStaged()) return;
    const details = err as Error & { code?: string; errorCode?: string };
    const msg = err?.message ?? "Update failed";
    if (details.code === "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND") {
      this.set({ kind: "unavailable", reason: "missing-metadata" });
      return;
    }
    // An AppImage filename in a checksum error is not an unsupported install.
    // Platform capability is checked before discovery; classify failures by code.
    const integrityFailure = details.code === "ERR_UPDATER_CHECKSUM_MISMATCH" || details.code === "ERR_UPDATER_INVALID_SIGNATURE";
    this.set({ kind: "error", message: msg,
      errorCode: details.errorCode ?? (integrityFailure ? "UPDATE_INTEGRITY_FAILED" : "UPDATE_CHECK_FAILED") });
  }
}
