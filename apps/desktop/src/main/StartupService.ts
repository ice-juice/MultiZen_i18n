import { win32 } from "node:path";
import type { LoginItemSettings, LoginItemSettingsOptions, Settings } from "electron";

export const STARTUP_ARGUMENT = "--multizen-startup";
export interface StartupStatus {
  supported: boolean;
  enabled: boolean;
  errorCode?: "STARTUP_INVALID_VALUE" | "STARTUP_UNSUPPORTED" | "STARTUP_READ_FAILED" | "STARTUP_WRITE_FAILED" | "STARTUP_READBACK_MISMATCH" | "STARTUP_APPROVAL_REQUIRED";
}
type LoginState = Pick<LoginItemSettings, "openAtLogin"> & Partial<Pick<LoginItemSettings, "launchItems" | "executableWillLaunchAtLogin" | "status" | "wasOpenedAtLogin">>;
export interface StartupServiceOptions {
  app: {
    isPackaged: boolean;
    getLoginItemSettings(options?: LoginItemSettingsOptions): LoginState;
    setLoginItemSettings(settings: Settings): void;
  };
  platform?: NodeJS.Platform;
  execPath?: string;
  argv?: readonly string[];
  /** Windows-only isolated acceptance identity; never inferred from environment.
   * Must be MultiZen.Acceptance-<UUID>. The caller owns cleanup of this exact item.
   * No macOS override: its native API cannot isolate entries by Windows name.
   */
  acceptanceName?: string;
}

/** OS login-item settings are the only source of truth. Construction and get()
 * never register anything; set() is the sole mutation entry point. Paths and raw
 * OS errors remain private. Instantiate after app readiness.
 */
export class StartupService {
  readonly onStartup: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly executable: string;
  private readonly name: string;
  private readonly supported: boolean;

  constructor(private readonly options: StartupServiceOptions) {
    this.platform = options.platform ?? process.platform;
    this.executable = options.execPath ?? process.execPath;
    if (options.acceptanceName !== undefined && !/^MultiZen\.Acceptance-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(options.acceptanceName)) {
      throw new Error("Invalid isolated startup acceptance name");
    }
    this.name = options.acceptanceName ?? "MultiZen";
    this.supported = (this.platform === "win32" || this.platform === "darwin")
      && (options.app.isPackaged || options.acceptanceName !== undefined)
      && (options.acceptanceName === undefined || this.platform === "win32");
    let onStartup = (options.argv ?? process.argv).includes(STARTUP_ARGUMENT);
    // macOS login launches do not receive Windows args. Read only the native
    // launch fact; never register or use deprecated openAsHidden behavior.
    if (!onStartup && this.supported && this.platform === "darwin" && options.app.isPackaged) {
      try { onStartup = options.app.getLoginItemSettings().wasOpenedAtLogin === true; }
      catch { /* A failed observation must not hide an ordinary launch. */ }
    }
    this.onStartup = onStartup;
  }

  get(): StartupStatus {
    if (!this.supported) return { supported: false, enabled: false, errorCode: "STARTUP_UNSUPPORTED" };
    try {
      const state = this.options.app.getLoginItemSettings(this.readOptions());
      if (typeof state.openAtLogin !== "boolean") throw new Error("Invalid OS response");
      if (this.platform === "win32") {
        // Electron 33.4 on Windows drops switches from launchItems.args and can
        // return openAtLogin=false for the exact args supplied to set/get (real
        // UUID-only probe evidence lives in docs/audit/evidence). The per-entry
        // enabled fact is reliable; the global executable flag includes other
        // names. Match our exact name/path/user scope, accepting the native empty
        // args representation or a full expected switch if a version returns it.
        if (!Array.isArray(state.launchItems)) throw new Error("Missing Windows startup entries");
        const enabled = state.launchItems.some(item =>
          item.name === this.name && item.scope === "user" && item.enabled === true
          && typeof item.path === "string" && win32.normalize(item.path).toLowerCase() === win32.normalize(this.executable).toLowerCase()
          && Array.isArray(item.args) && (item.args.length === 0 || (item.args.length === 1 && item.args[0] === STARTUP_ARGUMENT)),
        );
        return { supported: true, enabled };
      }
      if (state.status === "requires-approval") return { supported: true, enabled: false, errorCode: "STARTUP_APPROVAL_REQUIRED" };
      return { supported: true, enabled: state.openAtLogin && (!state.status || state.status === "enabled") };
    } catch {
      return { supported: true, enabled: false, errorCode: "STARTUP_READ_FAILED" };
    }
  }

  async set(enabled: unknown): Promise<StartupStatus> {
    if (typeof enabled !== "boolean") return { supported: this.supported, enabled: false, errorCode: "STARTUP_INVALID_VALUE" };
    const before = this.get();
    if (!before.supported || (before.errorCode && before.errorCode !== "STARTUP_APPROVAL_REQUIRED")) return before;
    // A disabled Windows entry may still exist after Task Manager toggles it.
    // Explicit disabling must remove our registration, including acceptance
    // cleanup, instead of treating the effective disabled state as a no-op.
    if (enabled && !before.errorCode && before.enabled) return before;
    try {
      this.options.app.setLoginItemSettings(this.platform === "win32"
        ? { ...this.readOptions(), name: this.name, openAtLogin: enabled, enabled }
        : { openAtLogin: enabled });
    } catch {
      // Re-observe rather than claim that a thrown native call had no effect.
      const observed = this.get();
      return observed.errorCode ? observed : { ...observed, errorCode: "STARTUP_WRITE_FAILED" };
    }
    const after = this.get();
    if (after.errorCode) return after;
    return after.enabled === enabled ? after : { ...after, errorCode: "STARTUP_READBACK_MISMATCH" };
  }

  private readOptions(): Pick<LoginItemSettingsOptions, "path" | "args"> | undefined {
    return this.platform === "win32" ? { path: this.executable, args: [STARTUP_ARGUMENT] } : undefined;
  }
}
