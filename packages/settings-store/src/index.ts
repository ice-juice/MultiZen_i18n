import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { BrowserEngine } from "@multizen/types";
import { defaultJevSettings, isJevSettings, type JevSettings, DEFAULT_SEARCH_PROVIDER, isSearchProviderId, assertSearchProviderId, type SearchProviderId } from "@multizen/types";
import { isAppProxyMode, normalizeAppProxyUrl, type AppProxyMode } from "./appProxy.js";
export { isAppProxyMode, normalizeAppProxyUrl, type AppProxyMode } from "./appProxy.js";

export type { BrowserEngine };

export const UI_LANGUAGES = ["system", "en", "zh-CN", "zh-TW"] as const;
export type UiLanguage = (typeof UI_LANGUAGES)[number];
export function isUiLanguage(value: unknown): value is UiLanguage {
  return typeof value === "string" && (UI_LANGUAGES as readonly string[]).includes(value);
}

/**
 * Linux sandbox secure-setup state.
 * - "unset": never decided; re-evaluate live each launch.
 * - "declined": user chose to launch without the sandbox; do not auto-prompt.
 * - "unsupported": the AppArmor secure setup cannot be performed on this system
 *   (reason surfaced once + kept visible in Settings); do not re-nag.
 * Only meaningful on Linux. "active" is never stored — it is verified live
 * against the OS at launch (a persisted flag must never be trusted).
 */
export type LinuxSandboxState = "unset" | "declined" | "unsupported";

export interface AppSettings {
  /** Copied into new profiles only; existing profiles retain their own choice. */
  defaultSearchProvider: SearchProviderId;
  /** Non-sensitive model selection only. Jev always uses application networking. */
  jevSettings?: JevSettings;
  /** Network route for application updates and browser-engine downloads. */
  appProxyMode: AppProxyMode;
  appProxyUrl: string;
  appProxyId: string;
  appXrayInstanceId: string;
  /** Application display language, independent of every browser fingerprint. */
  uiLanguage: UiLanguage;
  /** Hide the main window in the system tray when its close button is used. */
  closeToTray: boolean;
  /** One-time default-registration decision, not the current OS login-item state. */
  startupInitialized: boolean;
  /** Theme — "dark" only for now, kept for forward compatibility */
  theme: "dark";
  /** Whether to spawn local MCP HTTP server on app start */
  mcpHttpEnabled: boolean;
  /** Port for MCP HTTP server */
  mcpHttpPort: number;
  /** Which Chromium binary to download + run. Switching requires app restart. */
  browserEngine: BrowserEngine;
  /**
   * Automatically check for + (on Windows/Linux) download app updates in the
   * background. On macOS the app can only notify, not auto-install. Manual
   * "Check for updates" works regardless of this flag.
   */
  autoUpdate: boolean;
  /**
   * Automatically check for + stage new versions of the downloaded browser
   * ENGINE (CloakBrowser / Camoufox) in the background. A staged engine
   * applies on the next profile launch; running browsers are never
   * interrupted. Manual "Check for updates" works regardless of this flag.
   */
  engineAutoUpdate: boolean;
  /**
   * Opt-in anonymous usage heartbeat. OFF by default — for an anti-detect
   * audience any call-home must be an explicit choice. When on, the app sends
   * at most one ping/day carrying only app version + OS family + an ephemeral
   * single-use nonce — no persistent id, no IP sent. The MULTIZEN_NO_TELEMETRY
   * env var force-disables it regardless. See docs/TELEMETRY.md.
   */
  usageReporting: boolean;
  /**
   * Linux sandbox secure-setup state (see LinuxSandboxState). Only consulted on
   * Linux kernels that restrict unprivileged user namespaces; ignored elsewhere.
   */
  linuxSandboxState: LinuxSandboxState;
}

const DEFAULTS: AppSettings = {
  defaultSearchProvider: DEFAULT_SEARCH_PROVIDER,
  jevSettings: defaultJevSettings(),
  appProxyMode: "system",
  appProxyUrl: "",
  appProxyId: "",
  appXrayInstanceId: "",
  uiLanguage: "system",
  closeToTray: true,
  startupInitialized: false,
  theme: "dark",
  mcpHttpEnabled: true,
  mcpHttpPort: 7777,
  // CloakBrowser is the default engine for newly created profiles.
  browserEngine: "cloakbrowser",
  autoUpdate: true,
  engineAutoUpdate: true,
  // Opt-in. Never phone home unless the user explicitly turns this on.
  usageReporting: false,
  // Re-evaluated live on each Linux launch until the user decides or the system
  // is found unable to run the secure setup.
  linuxSandboxState: "unset",
};

export class SettingsStore {
  private readonly jsonPath: string;
  private cache: AppSettings | null = null;
  private writes: Promise<void> = Promise.resolve();

  constructor(jsonPath: string) {
    this.jsonPath = jsonPath;
    mkdirSync(dirname(jsonPath), { recursive: true });
  }

  async load(): Promise<AppSettings> {
    if (this.cache) return cloneSettings(this.cache);

    let raw: Partial<AppSettings> = {};
    if (existsSync(this.jsonPath)) {
      try {
        const txt = readFileSync(this.jsonPath, "utf8");
        const parsed: unknown = JSON.parse(txt);
        raw = parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? parsed as Partial<AppSettings> : {};
      } catch {
        raw = {};
      }
    }

    const merged: AppSettings = { ...DEFAULTS, ...raw };
    if (!isSearchProviderId(merged.defaultSearchProvider)) merged.defaultSearchProvider = DEFAULT_SEARCH_PROVIDER;
    for (const key of Object.keys(merged)) {
      if (/^jev/i.test(key) && key !== "jevSettings") delete (merged as unknown as Record<string, unknown>)[key];
    }
    merged.jevSettings = isJevSettings(merged.jevSettings) ? { ...merged.jevSettings } : defaultJevSettings();
    if (typeof merged.appProxyId !== "string" || !/^[a-zA-Z0-9_-]{0,128}$/.test(merged.appProxyId)) merged.appProxyId = "";
    if (typeof merged.appXrayInstanceId !== "string" || !/^[a-zA-Z0-9_-]{0,128}$/.test(merged.appXrayInstanceId)) merged.appXrayInstanceId = "";
    if (!isAppProxyMode(merged.appProxyMode)) merged.appProxyMode = "system";
    try { merged.appProxyUrl = normalizeAppProxyUrl(merged.appProxyUrl); }
    catch { merged.appProxyUrl = ""; }
    // Keep manual mode when its stored endpoint is corrupt. Networking will
    // fail closed until repaired in Settings instead of silently going direct.
    if (!isUiLanguage(merged.uiLanguage)) merged.uiLanguage = "system";
    if (typeof merged.closeToTray !== "boolean") merged.closeToTray = DEFAULTS.closeToTray;
    if (typeof merged.startupInitialized !== "boolean") merged.startupInitialized = false;
    if (merged.browserEngine !== "cloakbrowser" && merged.browserEngine !== "camoufox") {
      merged.browserEngine = DEFAULTS.browserEngine;
    }
    if (typeof merged.autoUpdate !== "boolean") {
      merged.autoUpdate = DEFAULTS.autoUpdate;
    }
    if (typeof merged.engineAutoUpdate !== "boolean") {
      merged.engineAutoUpdate = DEFAULTS.engineAutoUpdate;
    }
    if (typeof merged.usageReporting !== "boolean") {
      merged.usageReporting = DEFAULTS.usageReporting;
    }
    if (
      merged.linuxSandboxState !== "unset" &&
      merged.linuxSandboxState !== "declined" &&
      merged.linuxSandboxState !== "unsupported"
    ) {
      merged.linuxSandboxState = DEFAULTS.linuxSandboxState;
    }
    this.cache = merged;
    return cloneSettings(merged);
  }

  async update(patch: Partial<AppSettings>): Promise<AppSettings> {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error("Invalid settings patch");
    }
    if (Object.hasOwn(patch, "defaultSearchProvider")) assertSearchProviderId(patch.defaultSearchProvider);
    if (Object.keys(patch).some(key => /^jev/i.test(key) && key !== "jevSettings")
      || (Object.hasOwn(patch, "jevSettings") && !isJevSettings(patch.jevSettings))) {
      throw Object.assign(new Error("JEV_SETTINGS_INVALID"), { code: "JEV_SETTINGS_INVALID", errorCode: "JEV_SETTINGS_INVALID" });
    }
    if (Object.prototype.hasOwnProperty.call(patch, "uiLanguage") && !isUiLanguage(patch.uiLanguage)) {
      throw new Error("Invalid UI language");
    }
    if (Object.prototype.hasOwnProperty.call(patch, "closeToTray") && typeof patch.closeToTray !== "boolean") {
      throw new Error("Invalid close-to-tray setting");
    }
    if (Object.prototype.hasOwnProperty.call(patch, "startupInitialized") && typeof patch.startupInitialized !== "boolean") {
      throw new Error("Invalid startup initialization flag");
    }
    // Snapshot the caller's patch before waiting; serialize read/merge/write so
    // concurrent language and preference changes cannot overwrite each other.
    const captured = { ...patch, ...(patch.jevSettings ? { jevSettings: { ...patch.jevSettings } } : {}) };
    if (Object.hasOwn(captured, "appProxyMode") && !isAppProxyMode(captured.appProxyMode)) {
      throw Object.assign(new Error("Invalid application proxy mode"), { errorCode: "APP_PROXY_INVALID" });
    }
    if (Object.hasOwn(captured, "appProxyUrl")) captured.appProxyUrl = normalizeAppProxyUrl(captured.appProxyUrl);
    if (Object.hasOwn(captured, "appProxyId") && (typeof captured.appProxyId !== "string" || !/^[a-zA-Z0-9_-]{0,128}$/.test(captured.appProxyId))) {
      throw Object.assign(new Error("Invalid application proxy reference"), { errorCode: "APP_PROXY_INVALID" });
    }
    const result = this.writes.then(async () => {
      const current = await this.load();
      if(Object.hasOwn(captured,"appXrayInstanceId") && (typeof captured.appXrayInstanceId!=="string"||!/^[a-zA-Z0-9_-]{0,128}$/.test(captured.appXrayInstanceId)))throw Object.assign(new Error("APP_PROXY_INVALID"),{errorCode:"APP_PROXY_INVALID"});
      const next = { ...current, ...captured };
      if(next.appProxyMode==="xray"&&!next.appXrayInstanceId)throw Object.assign(new Error("APP_PROXY_INVALID"),{errorCode:"APP_PROXY_INVALID"});
      if ((Object.hasOwn(captured, "appProxyMode") || Object.hasOwn(captured, "appProxyId")) && next.appProxyMode === "catalog" && !next.appProxyId) {
        throw Object.assign(new Error("Application proxy reference required"), { errorCode: "APP_PROXY_INVALID" });
      }
      if ((Object.hasOwn(captured, "appProxyMode") || Object.hasOwn(captured, "appProxyUrl")) && next.appProxyMode === "manual" && !next.appProxyUrl) {
        throw Object.assign(new Error("Application proxy endpoint required"), { errorCode: "APP_PROXY_INVALID" });
      }
      if (JSON.stringify(current) === JSON.stringify(next)) return current;
      const temporary = `${this.jsonPath}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
        // Same-directory rename replaces atomically. Never unlink the original
        // on Windows rename/lock failure, and never commit the cache first.
        renameSync(temporary, this.jsonPath);
        this.cache = next;
        return cloneSettings(next);
      } finally {
        try { unlinkSync(temporary); } catch { /* already renamed or never created */ }
      }
    });
    this.writes = result.then(() => {}, () => {});
    return result;
  }
}

export function defaultSettingsPath(userDataDir: string): string {
  return join(userDataDir, "settings.json");
}

function cloneSettings(settings: AppSettings): AppSettings {
  return { ...settings, jevSettings: settings.jevSettings ? { ...settings.jevSettings } : defaultJevSettings() };
}
