import { EventEmitter } from "node:events";
import { privacyError, fingerprintIdentityError } from "@multizen/types";
import { probeProxyGeo } from "./proxyGeo";
import { prepareManagedPrivacyPreferences } from "./privacy/managedPreferences";
import { beginPrivacyApplication, resolvePrivacyLaunch, privacyNeedsProxyCountry, camoufoxPrivacyInput, camoufoxPrivacyPrefs, camoufoxDefaultFontPrefs, camoufoxPrivacyEnvironment, verifyPrivacyKernel, verifyAppliedPrivacy, completePrivacyApplication, failPrivacyApplication, getPrivacyApplication, type PrivacyLaunchPlan } from "./privacy/browserPrivacy";
import { randomUUID } from "node:crypto";
import { AutomationExecutionError, type AutomationContextBinding } from "@multizen/browser-automation/execution";
import { firefox, type BrowserContext, type Page } from "playwright-core";
import { prepareCamoufoxIdentityLaunch, decodeCamoufoxConfig, encodeCamoufoxConfig, describeCamoufoxIdentityKernel, verifyCamoufoxIdentity, type PreparedCamoufoxIdentity } from "./camoufoxIdentity";
import type { BrowserDriver } from "@multizen/mcp-server";
import type { LaunchedProfile, Profile, ProfileId, SearchApplicationResult } from "@multizen/types";
import { isSearchProviderId } from "@multizen/types";
import type { ProfileManager } from "@multizen/profile-manager";
import { startBridgeForProfile, stopBridgeForProfile } from "./socks5Bridge";
import type { ProfileNetworkService } from "./ProfileNetworkService";
import { sanitizeStartUrl } from "./startPage";
import { assertExtensionProfileStopped } from "./extensions/ExtensionProfileGuard";
import type { RunningStateChange } from "./ChromiumBrowserDriver.ts";
import { prepareCamoufoxSearch, resolveAdoptedCamoufoxSearchCandidate, assertCamoufoxSearchLaunchPath, type PreparedCamoufoxSearch } from "./search/camoufoxSearch";
import { withFirefoxObserverEnvironment, type ExtensionRuntime, type PreparedExtensionLaunch } from "./extensions/ExtensionRuntime";

/**
 * BrowserDriver for the Firefox-family engine (Camoufox). Drives the browser
 * through playwright-core's Firefox and configures its anti-detect fingerprint
 * via camoufox-js. There is NO CDP here, so `cdpSend` is rejected — the curated
 * tools work because T16 promoted them to first-class BrowserDriver verbs, which
 * this driver implements natively via Playwright.
 *
 * Security hardening baked in (from the Camoufox review):
 *   - The binary is app-vendored: CamoufoxBootstrap downloads it into
 *     CAMOUFOX_INSTALL_DIR before launch, and camoufox-js resolves it from there
 *     (launchPath), so it never lazy-downloads a ~600MB browser at launch. (We
 *     use launchPath for the ordinary install. Adopted Windows x64 search
 *     candidates pass an exact verified executable and matching Firefox major;
 *     macOS continues using launchPath's separate Resources layout.)
 *   - `exclude_addons: ["UBO"]` disables camoufox-js's runtime uBlock XPI fetch.
 *   - the child gets an explicit MINIMAL env (allowlist), never the whole
 *     process.env — so the main process's secrets can't leak into the browser.
 *   - proxies go through the same local SOCKS5 bridge as the Chromium engine
 *     (upstream auth + remote DNS), not raw credentials on the command line.
 */

interface RunningFirefox {
  extensionLaunch?: PreparedExtensionLaunch;
  browserDataDir: string;
  finalizing?: Promise<void>;
  launchGeneration: string;
  automationAbort: AbortController;
  context: BrowserContext;
  startedAt: string;
  pid: number;
  hasProxyBridge: boolean;
  /** True once close() was called, so the close event reports user-close. */
  closingByRequest: boolean;
  /** Stable per-tab ids (Firefox has no CDP targetId). */
  pageIds: Map<Page, string>;
  nextPageId: number;
  /** Polls for zero open windows and closes the context when the user shuts the
   *  last window (macOS keeps the browser alive otherwise). Set after launch. */
  windowWatcher?: NodeJS.Timeout;
}

interface FirefoxDriverEvents {
  "running-changed": (change: RunningStateChange) => void;
}

export interface FirefoxBrowserDriverOptions {
  extensionRuntime?: ExtensionRuntime;
  networkService?: ProfileNetworkService;
  profileManager: ProfileManager;
  /** The persistent user-data-dir for a profile on this engine
   *  (e.g. `<profile.dataDir>/engines/camoufox`). */
  browserDataDir: (profile: Profile) => string;
  /** First-materialization constraints. Saved identity snapshots are reused. */
  buildFingerprintConfig?: (profile: Profile) => Record<string, unknown>;
  onSearchStateChanged?: (profileId: ProfileId, result: SearchApplicationResult) => void;
  /** App-owned versioned candidate cache, also usable before upstream bootstrap. */
  searchCandidatesDirectory?: string;
}

/** Only these env vars are forwarded to the browser child — deliberately NOT
 *  the whole process.env, which would leak the main process's secrets/tokens.
 *  The list mirrors what the Chromium driver forwards (plus Firefox/Playwright
 *  specifics): without the Windows HOME-equivalents Playwright's Firefox
 *  amendEnvironment throws (it requires an absolute os.homedir()), and without
 *  the Wayland/DBus vars Firefox can't reach the display on Linux. */
const ENV_ALLOWLIST = [
  // POSIX + locale
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TEMP",
  "TMP",
  // Linux display / session (parity with ChromiumBrowserDriver)
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "XDG_SESSION_TYPE",
  "XDG_CURRENT_DESKTOP",
  "DESKTOP_SESSION",
  "DBUS_SESSION_BUS_ADDRESS",
  // macOS app-bundle framework lookup
  "DYLD_FALLBACK_FRAMEWORK_PATH",
  // Windows: paths Firefox needs + the HOME-equivalents Playwright requires
  "SystemRoot",
  "WINDIR",
  "SystemDrive",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PATHEXT",
];

function minimalChildEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ENV_ALLOWLIST) {
    const v = process.env[key];
    if (typeof v === "string") out[key] = v;
  }
  return out;
}

export class FirefoxBrowserDriver extends EventEmitter implements BrowserDriver {
  private readonly extensionRuntime?: ExtensionRuntime;
  private readonly extensionLaunches = new Map<ProfileId, Promise<LaunchedProfile>>();
  private readonly networkService?: ProfileNetworkService;
  private readonly running = new Map<ProfileId, RunningFirefox>();
  private readonly profileManager: ProfileManager;
  private readonly browserDataDir: (profile: Profile) => string;
  private readonly buildFingerprintConfig?: (profile: Profile) => Record<string, unknown>;
  private readonly onSearchStateChanged?: FirefoxBrowserDriverOptions["onSearchStateChanged"];
  private readonly searchCandidatesDirectory?: string;
  private readonly searchStates = new Map<ProfileId, SearchApplicationResult>();

  constructor(opts: FirefoxBrowserDriverOptions) {
    super();
    this.extensionRuntime = opts.extensionRuntime;
    this.profileManager = opts.profileManager;
    this.networkService = opts.networkService;
    this.browserDataDir = opts.browserDataDir;
    this.buildFingerprintConfig = opts.buildFingerprintConfig;
    this.onSearchStateChanged = opts.onSearchStateChanged;
    this.searchCandidatesDirectory = opts.searchCandidatesDirectory;
  }

  getSearchState(profileId: ProfileId): SearchApplicationResult | undefined {
    const result = this.searchStates.get(profileId);
    return result ? { ...result } : undefined;
  }

  private setSearchState(profileId: ProfileId, result: SearchApplicationResult): void {
    this.searchStates.set(profileId, { ...result });
    try { this.onSearchStateChanged?.(profileId, { ...result }); }
    catch (error) { console.warn("[multizen] search state listener failed", error); }
  }

  override on<K extends keyof FirefoxDriverEvents>(event: K, listener: FirefoxDriverEvents[K]): this {
    return super.on(event, listener);
  }

  override emit<K extends keyof FirefoxDriverEvents>(
    event: K,
    ...args: Parameters<FirefoxDriverEvents[K]>
  ): boolean {
    return super.emit(event, ...args);
  }

  launch(profileId: ProfileId): Promise<LaunchedProfile> {
    const prior = this.extensionLaunches.get(profileId); if (prior) return prior;
    let extensionLaunch: PreparedExtensionLaunch | undefined;
    const pending = this.launchWithExtensions(profileId, prepared => { extensionLaunch = prepared; }).catch(async error => {
      const profile = this.profileManager.get(profileId);
      if (profile) await assertExtensionProfileStopped(this.browserDataDir(profile));
      await extensionLaunch?.close();
      throw error;
    });
    this.extensionLaunches.set(profileId, pending);
    void pending.finally(() => this.extensionLaunches.delete(profileId)).catch(() => {});
    return pending;
  }

  private async launchWithExtensions(profileId: ProfileId, onPrepared: (prepared: PreparedExtensionLaunch) => void): Promise<LaunchedProfile> {
    const existing = this.running.get(profileId);
    if (existing) {
      return { id: profileId, cdpEndpoint: "", pid: existing.pid, startedAt: existing.startedAt, privacyState: getPrivacyApplication(profileId, true) };
    }

    const profile = this.profileManager.ensureFingerprintIdentity(profileId);
    this.setSearchState(profileId, {
      state: profile.searchProviderManaged === true ? "pending" : "unmanaged",
      requestedProvider: isSearchProviderId(profile.searchProvider) ? profile.searchProvider : undefined,
      checkedAt: new Date().toISOString(),
    });
    const network = this.networkService?.current(profileId);
    if (this.networkService && !network) throw new Error("NETWORK_NOT_RUNNING");
    try { beginPrivacyApplication(profile, "camoufox", network?.summary.fingerprint); }
    catch (error) { failPrivacyApplication(profileId, error); throw error; }
    this.profileManager.markOpened(profileId);

    const userDataDir = this.browserDataDir(profile);
    let extensionLaunch: PreparedExtensionLaunch | undefined;

    // Route a configured proxy through the local SOCKS5 bridge (handles upstream
    // auth + keeps DNS remote), exactly like the Chromium engine. The browser
    // then talks to a credential-free localhost endpoint.
    let proxy: { server: string } | undefined;
    let hasProxyBridge = false;
    if (network ? network.hops.length > 0 : profile.proxy) {
      const localProxyUrl = network?.bridge?.url ?? await startBridgeForProfile(profileId, profile.proxy!);
      proxy = { server: localProxyUrl };
      hasProxyBridge = true;
    }

    // The ordinary path does not pass executable_path. camoufox-js's launchOptions
    // resolves the binary via launchPath() — which respects our
    // CAMOUFOX_INSTALL_DIR (set in CamoufoxBootstrap, and the binary is already
    // downloaded there before we get here) — and, crucially, only then finds
    // properties.json via getPath() in Contents/Resources/. Passing
    // executable_path makes camoufox-js look for properties.json next to the
    // executable (Contents/MacOS/), where Camoufox 152+ no longer ships it → ENOENT.
    // exclude_addons (no runtime uBO fetch) + the explicit minimal env stay
    // app-controlled; the fingerprint config is the T20 seam.
    //
    // We deliberately do NOT hand the proxy to camoufox-js. Its getProxyUrl runs
    // the server URL through `new URL(...).origin`, and `socks5://` is a
    // non-special scheme whose origin is the literal string "null" — Firefox
    // then proxies through a host named "null": the socks5 scheme is lost
    // (defeating the bridge's remote-DNS, no-leak guarantee) and the proxy no
    // longer points at the bridge. Instead we set the proxy directly on the
    // Playwright launch options below, which handles socks5 natively.
    //
    // When a proxy IS active we also block WebRTC (media.peerconnection.enabled
    // = false). camoufox only spoofs the WebRTC IP when `geoip` is set, and
    // geoip auto-detection would run from the HOST (not through the proxy) and
    // pin the real IP — so the safe move is to disable WebRTC on proxied
    // profiles, matching the Chromium engine's non-proxied-UDP hardening. A page
    // otherwise leaks the operator's real address via STUN outside the proxy.
    const config: Record<string, unknown> = {
      headless: false,
      exclude_addons: ["UBO"],
      env: minimalChildEnv(),
      ...(proxy ? { block_webrtc: true } : {}),
      ...(this.buildFingerprintConfig ? this.buildFingerprintConfig(profile) : {}),
    };

    let context: BrowserContext;
    let search: PreparedCamoufoxSearch | undefined;
    let privacyPlan: PrivacyLaunchPlan;
    let privacyIdentity: string | undefined;
    let preparedIdentity: PreparedCamoufoxIdentity;
    let runtimeTimezone = profile.fingerprint.timezone;
    const launchStarted = Date.now();
    let launchPhase = "configuration";
    const diagnoseFailure = (error: unknown): void => {
      if (process.env.MULTIZEN_BROWSER_DIAGNOSTICS !== "1") return;
      const value = error as { name?: unknown; message?: unknown; errorCode?: unknown };
      const message = typeof value?.message === "string" ? value.message : "";
      // Only bounded classifications leave the driver: Playwright errors can
      // contain URLs, paths, command lines and environment values.
      console.error("[multizen-firefox] launch-failure", JSON.stringify({
        phase: launchPhase, elapsedMs: Date.now() - launchStarted,
        errorType: value?.name === "TimeoutError" ? "TimeoutError" : "Error",
        errorCode: typeof value?.errorCode === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(value.errorCode) ? value.errorCode : undefined,
        api: /^(?:browserType|browserContext|page)\.[a-zA-Z]+/.exec(message)?.[0],
        timeoutMs: /Timeout (\d+)ms exceeded/.exec(message)?.[1],
        reasons: ["Target page, context or browser has been closed", "Browser closed during startup", "Execution context was destroyed", "NS_BINDING_ABORTED", "Process unexpectedly closed", "Failed to read", "Executable doesn't exist"].filter(reason => message.includes(reason)),
      }));
    };
    try {
      // Validate capability before making an optional proxy-country request.
      const needCountry = privacyNeedsProxyCountry(profile);
      const needTimezone = profile.fingerprint.timezonePolicy === "proxy";
      let country: string | undefined;
      if (needCountry || needTimezone) {
        if (!proxy) throw needTimezone ? fingerprintIdentityError("FINGERPRINT_GEO_REQUIRED") : privacyError("PRIVACY_GEO_REQUIRED");
        try {
          const geo = this.networkService
            ? await this.networkService.probeRunning(profileId, 10000)
            : await probeProxyGeo(profile.proxy!, { timeoutMs: 10000 });
          country = geo.country;
          if (needTimezone) {
            if (!geo.timezone) throw new Error("Missing proxy timezone");
            new Intl.DateTimeFormat("en-US", { timeZone: geo.timezone }).format();
            runtimeTimezone = geo.timezone;
          }
        } catch { throw needTimezone ? fingerprintIdentityError("FINGERPRINT_GEO_FAILED") : privacyError("PRIVACY_GEO_REQUIRED"); }
        if (this.networkService && this.networkService.current(profileId) !== network) throw privacyError("PRIVACY_ROUTE_CHANGED");
      }
      privacyPlan = resolvePrivacyLaunch(profile, "camoufox", { hasProxy: !!proxy, country });
      Object.assign(config, camoufoxPrivacyInput(privacyPlan));
      if (this.searchCandidatesDirectory) {
        const adopted = await resolveAdoptedCamoufoxSearchCandidate(userDataDir, this.searchCandidatesDirectory, { allowMissing: true });
        if (adopted) {
          // This path is validated only for Windows x64, whose properties.json
          // lives beside the executable. Other platform layouts are untouched.
          config.executable_path = adopted.executablePath;
          config.ff_version = 152;
          config.i_know_what_im_doing = true;
        }
      }
      const launchOptionsStarted = Date.now();
      if (process.env.MULTIZEN_SEARCH_DIAGNOSTICS === "1") console.info("[multizen-search] firefox-launch-options-start", { profileId });
      preparedIdentity = await prepareCamoufoxIdentityLaunch(profile, config);
      const opts: NonNullable<Parameters<typeof firefox.launchPersistentContext>[1]> = preparedIdentity.options;
      if (process.env.MULTIZEN_SEARCH_DIAGNOSTICS === "1") console.info("[multizen-search] firefox-launch-options-done", { profileId, elapsedMs: Date.now() - launchOptionsStarted });
      // Hand the credential-free bridge URL straight to Playwright, overriding
      // whatever camoufox produced. Keeps the socks5 scheme intact end-to-end.
      if (proxy) opts.proxy = proxy;
      if (proxy) opts.firefoxUserPrefs = { ...opts.firefoxUserPrefs,
        "network.proxy.socks_remote_dns": true, "network.proxy.no_proxies_on": "",
        "network.proxy.allow_hijacking_localhost": true, "network.trr.mode": 5,
        "network.http.http3.enable": false, "media.peerconnection.enabled": false };
      if (network?.direct) { delete opts.proxy; opts.firefoxUserPrefs = { ...opts.firefoxUserPrefs, "network.proxy.type": 0 }; }
      // Build fingerprints using the original verified package/schema, then
      // select a derived resource candidate only for opted-in/adopted profiles.
      // The source binary and global CAMOUFOX_INSTALL_DIR are never rewritten.
      search = await prepareCamoufoxSearch(profile, userDataDir, opts.executablePath!, { candidatesDirectory: this.searchCandidatesDirectory });
      this.setSearchState(profileId, search.result);
      if (search.executablePath) opts.executablePath = search.executablePath;
      if (search.executablePath && (await describeCamoufoxIdentityKernel(search.executablePath)).identity !== preparedIdentity.snapshot.kernelIdentity) {
        throw fingerprintIdentityError("FINGERPRINT_KERNEL_CHANGED");
      }
      if (search.firefoxUserPrefs) opts.firefoxUserPrefs = { ...opts.firefoxUserPrefs, ...search.firefoxUserPrefs };
      if (search.browserEnv) opts.env = { ...opts.env, ...search.browserEnv };
      const managedPrivacyPrefs = { ...camoufoxDefaultFontPrefs(opts.env, privacyPlan), ...camoufoxPrivacyPrefs(privacyPlan) };
      opts.env = camoufoxPrivacyEnvironment(opts.env, privacyPlan) as typeof opts.env;
      if (runtimeTimezone !== profile.fingerprint.timezone) {
        const runtimeConfig = decodeCamoufoxConfig(opts.env);
        runtimeConfig.timezone = runtimeTimezone;
        opts.env = encodeCamoufoxConfig(runtimeConfig, opts.env);
      }
      opts.firefoxUserPrefs = { ...opts.firefoxUserPrefs, ...managedPrivacyPrefs };
      privacyIdentity = await verifyPrivacyKernel(opts.executablePath!, privacyPlan);
      if (this.networkService && this.networkService.current(profileId) !== network) throw privacyError("PRIVACY_ROUTE_CHANGED");
      if (preparedIdentity.needsSave) this.profileManager.saveEngineFingerprintSnapshot(profileId, "camoufox", preparedIdentity.snapshot, profile.fingerprint.identity!.revision);
      else if (this.profileManager.get(profileId)?.fingerprint.identity?.revision !== profile.fingerprint.identity!.revision) {
        throw fingerprintIdentityError("FINGERPRINT_REVISION_CONFLICT");
      }
      await prepareManagedPrivacyPreferences(userDataDir, managedPrivacyPrefs);
      assertCamoufoxSearchLaunchPath(opts.executablePath!);
      extensionLaunch = await this.extensionRuntime?.prepare(profile, "camoufox", userDataDir);
      if (extensionLaunch) {
        onPrepared(extensionLaunch);
        opts.env = withFirefoxObserverEnvironment(opts.env ?? {}, extensionLaunch.observerDirectory);
        opts.firefoxUserPrefs = { ...opts.firefoxUserPrefs, ...extensionLaunch.firefoxPreferences };
        if (opts.proxy && extensionLaunch.observerAddress) {
          // Preserve all ordinary proxy routing; the only exception is this launch's read-only observer port.
          const bypass = [opts.proxy.bypass, extensionLaunch.observerAddress].filter(Boolean).join(",");
          opts.proxy = { ...opts.proxy, bypass };
          opts.firefoxUserPrefs["network.proxy.no_proxies_on"] = bypass;
        }
      }
      launchPhase = "native-launch";
      context = await firefox.launchPersistentContext(userDataDir, opts);
    } catch (e) {
      diagnoseFailure(e);
      failPrivacyApplication(profileId, e);
      this.setSearchState(profileId, {
        state: "failed", reasonCode: (e as { errorCode?: string }).errorCode ?? "SEARCH_BROWSER_LAUNCH_FAILED",
        checkedAt: new Date().toISOString(),
      });
      if (hasProxyBridge) await stopBridgeForProfile(profileId);
      throw e;
    }

    const startedAt = new Date().toISOString();
    const pageIds = new Map<Page, string>();
    let nextPageId = 1;
    const initializationAbort = new AbortController();
    const onInitializationClose = (): void => initializationAbort.abort();
    context.on("close", onInitializationClose);
    try {
    // A launch-specific native acknowledgment is required before exposing ready
    // state; status files from previous launches cannot count as success.
    launchPhase = "search-acknowledgment";
    if (search) this.setSearchState(profileId, await search.finish({ signal: initializationAbort.signal }));
    if (initializationAbort.signal.aborted) throw new Error("SEARCH_BROWSER_CLOSED");
    const initial = context.pages();
    if (initial.length === 0) initial.push(await context.newPage());
    launchPhase = "native-identity";
    await verifyCamoufoxIdentity(initial[0]!, { ...preparedIdentity!.snapshot, config: { ...preparedIdentity!.snapshot.config, timezone: runtimeTimezone } }, { checkWindowGeometry: !preparedIdentity!.options.headless });
    launchPhase = "privacy-readback";
    await verifyAppliedPrivacy(initial[0]!, privacyPlan!);
    launchPhase = "extension-acknowledgment";
    await extensionLaunch?.finish(context.browser()?.version());
    for (const p of initial) pageIds.set(p, String(nextPageId++));

    // Open the profile's start page on EVERY launch. Unlike Chromium (which
    // restores the previous tabs via --restore-last-session), Playwright-driven
    // Firefox doesn't restore the session, so a relaunch would otherwise come up
    // on a blank page. Navigating to the start page each time gives a consistent
    // landing instead. Finish the initial navigation before exposing the driver:
    // an unawaited goto can cancel the next MCP navigation (NS_BINDING_ABORTED).
    // Network failure remains nonfatal, with a bounded startup wait.
    const startUrl = sanitizeStartUrl(profile.startUrl);
    launchPhase = "start-page";
    await initial[0]?.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
    if (initial[0]?.isClosed()) {
      throw new Error("Browser closed during startup");
    }
    } catch (error) {
      diagnoseFailure(error);
      failPrivacyApplication(profileId, error);
      this.setSearchState(profileId, {
        ...this.getSearchState(profileId), state: "failed", reasonCode: "SEARCH_BROWSER_INITIALIZATION_FAILED", checkedAt: new Date().toISOString(),
      });
      await context.close().catch(() => {});
      if (hasProxyBridge) await stopBridgeForProfile(profileId);
      throw error;
    } finally {
      context.off("close", onInitializationClose);
    }

    const record: RunningFirefox = {
      extensionLaunch,
      browserDataDir: userDataDir,
      launchGeneration: randomUUID(),
      automationAbort: new AbortController(),
      context,
      startedAt,
      // Firefox/Playwright exposes no stable child pid for a persistent context;
      // pid is informational only, so 0 = unknown.
      pid: 0,
      hasProxyBridge,
      closingByRequest: false,
      pageIds,
      nextPageId,
    };
    this.running.set(profileId, record);

    // Track tabs opened later so list/activate/close_tab can address them.
    context.on("page", (p: Page) => {
      const r = this.running.get(profileId);
      if (r === record && !r.pageIds.has(p)) r.pageIds.set(p, String(r.nextPageId++));
    });
    context.on("close", () => {
      record.automationAbort.abort(new AutomationExecutionError("ENVIRONMENT_CHANGED"));
      if (record.windowWatcher) clearInterval(record.windowWatcher);
      if (this.running.get(profileId) !== record) return;
      this.emit("running-changed", { kind: "closing", profileId });
      void this.finalizeClosedProfile(profileId, record).catch(() => {
        console.warn("[extensions] retaining runtime artifacts until Firefox ownership can be confirmed", profileId);
      });
    });

    // macOS keeps Firefox alive after its last window closes (standard app
    // lifecycle), so closing the window never closes the persistent context —
    // the profile would look stuck "running" and linger in the Dock. Mirror the
    // Chromium windowWatcher: once there are no open pages for >1.5s, close the
    // context ourselves, which quits Firefox and fires the "close" handler above
    // as an external-exit. The 2s launch grace + 1.5s debounce avoid firing
    // during startup or a quick close-then-open.
    let zeroSinceMs: number | null = null;
    record.windowWatcher = setInterval(() => {
      const r = this.running.get(profileId);
      if (r !== record || r.closingByRequest) return;
      if (Date.now() - new Date(r.startedAt).getTime() < 2000) return;
      if (r.context.pages().length === 0) {
        if (zeroSinceMs === null) zeroSinceMs = Date.now();
        else if (Date.now() - zeroSinceMs > 1500) {
          if (r.windowWatcher) clearInterval(r.windowWatcher);
          r.automationAbort.abort(new AutomationExecutionError("ENVIRONMENT_CHANGED"));
          // Show the "terminating" phase while Firefox winds down, like Chromium.
          this.emit("running-changed", { kind: "closing", profileId });
          void r.context.close().catch(() => {});
        }
      } else {
        zeroSinceMs = null;
      }
    }, 1000);

    const privacyState = completePrivacyApplication(profileId, privacyPlan!, privacyIdentity);
    this.emit("running-changed", { kind: "launched", profileId });
    return { id: profileId, cdpEndpoint: "", pid: record.pid, startedAt, privacyState };
  }

  async close(profileId: ProfileId): Promise<void> {
    const r = this.running.get(profileId);
    if (!r) return;
    r.automationAbort.abort(new AutomationExecutionError("ENVIRONMENT_CHANGED"));
    r.closingByRequest = true;
    // Join the close event's finalizer, which verifies native process exit before
    // releasing this run's artifacts or announcing that the profile is stopped.
    await r.context.close();
    await this.finalizeClosedProfile(profileId, r);
  }

  private finalizeClosedProfile(profileId: ProfileId, record: RunningFirefox): Promise<void> {
    if (record.finalizing) return record.finalizing;
    const pending = (async () => {
      await assertExtensionProfileStopped(record.browserDataDir);
      await record.extensionLaunch?.close();
      if (this.running.get(profileId) !== record) return;
      if (record.hasProxyBridge) await stopBridgeForProfile(profileId);
      if (this.running.get(profileId) !== record) return;
      this.running.delete(profileId);
      this.emit("running-changed", { kind: "closed", profileId, reason: record.closingByRequest ? "user-close" : "external-exit" });
    })();
    record.finalizing = pending;
    void pending.catch(() => { if (record.finalizing === pending) record.finalizing = undefined; });
    return pending;
  }

  isRunning(profileId: ProfileId): boolean {
    return this.running.has(profileId);
  }

  /** Public borrowing seam: consumers never inspect this driver's running map. */
  async getAutomationContext(profileId: ProfileId): Promise<AutomationContextBinding> {
    const record = this.running.get(profileId);
    if (!record || record.automationAbort.signal.aborted) throw new AutomationExecutionError("ENVIRONMENT_CHANGED");
    const assertCurrent = () => {
      if (this.running.get(profileId) !== record || record.automationAbort.signal.aborted)
        throw new AutomationExecutionError("ENVIRONMENT_CHANGED");
    };
    return {
      profileId, launchGeneration: record.launchGeneration, context: record.context,
      signal: record.automationAbort.signal, assertCurrent,
      tabId: async (page) => {
        assertCurrent();
        if (page.context() !== record.context || page.isClosed()) throw new AutomationExecutionError("TAB_NOT_FOUND");
        const id = record.pageIds.get(page);
        if (!id) throw new AutomationExecutionError("TAB_NOT_FOUND");
        return id;
      },
    };
  }

  private require(profileId: ProfileId): RunningFirefox {
    const r = this.running.get(profileId);
    if (!r) throw new Error(`Profile ${profileId} is not running`);
    return r;
  }

  /** The page a driving command targets: the last opened, else the first. */
  private activePage(profileId: ProfileId): Page {
    const r = this.require(profileId);
    const pages = r.context.pages();
    if (pages.length === 0) throw new Error(`Profile ${profileId} has no open page`);
    return pages[pages.length - 1]!;
  }

  async navigate(profileId: ProfileId, url: string): Promise<{ url: string }> {
    const page = this.activePage(profileId);
    await page.goto(url);
    return { url: page.url() };
  }

  async click(profileId: ProfileId, selector: string): Promise<{ ok: true }> {
    await this.activePage(profileId).click(selector);
    return { ok: true };
  }

  async type(profileId: ProfileId, selector: string, text: string): Promise<{ ok: true }> {
    await this.activePage(profileId).fill(selector, text);
    return { ok: true };
  }

  async extract(profileId: ProfileId): Promise<{ result: unknown }> {
    const page = this.activePage(profileId);
    const result = {
      url: page.url(),
      title: await page.title(),
      text: await page.evaluate("document.body ? document.body.innerText : ''"),
    };
    return { result };
  }

  async screenshot(profileId: ProfileId): Promise<{ pngBase64: string }> {
    const buf = await this.activePage(profileId).screenshot({ type: "png" });
    return { pngBase64: Buffer.from(buf).toString("base64") };
  }

  // ── Engine-neutral curated verbs, implemented natively (no CDP). ────────────
  async evaluateJs(profileId: ProfileId, expression: string): Promise<unknown> {
    const value = await this.activePage(profileId).evaluate(expression);
    // Mirror the Chromium shape so shared consumers (e.g. the wait_for_* polls
    // that read `result.value`) work identically across engines.
    return { result: { value } };
  }

  async getCookies(profileId: ProfileId, urls: string[]): Promise<unknown> {
    const cookies = await this.require(profileId).context.cookies(urls);
    return { cookies };
  }

  async setCookies(profileId: ProfileId, cookies: unknown[]): Promise<unknown> {
    await this.require(profileId).context.addCookies(
      cookies as Parameters<BrowserContext["addCookies"]>[0],
    );
    return { ok: true };
  }

  async listTabs(profileId: ProfileId): Promise<unknown> {
    const r = this.require(profileId);
    const targetInfos = r.context.pages().map((p) => ({
      targetId: r.pageIds.get(p) ?? "",
      type: "page",
      url: p.url(),
    }));
    return { targetInfos };
  }

  async newTab(profileId: ProfileId, url?: string): Promise<unknown> {
    const r = this.require(profileId);
    const page = await r.context.newPage();
    if (url) await page.goto(url);
    const targetId = r.pageIds.get(page) ?? String(r.nextPageId++);
    r.pageIds.set(page, targetId);
    return { targetId };
  }

  async activateTab(profileId: ProfileId, targetId: string): Promise<unknown> {
    const page = this.pageById(profileId, targetId);
    await page.bringToFront();
    return { ok: true };
  }

  async closeTab(profileId: ProfileId, targetId: string): Promise<unknown> {
    const page = this.pageById(profileId, targetId);
    await page.close();
    return { ok: true };
  }

  private pageById(profileId: ProfileId, targetId: string): Page {
    const r = this.require(profileId);
    for (const [page, id] of r.pageIds) {
      if (id === targetId && !page.isClosed()) return page;
    }
    throw new Error(`No tab ${targetId} on profile ${profileId}`);
  }

  /** Raw CDP is Chromium-only; Camoufox speaks the Firefox protocol (AC6). */
  async cdpSend(): Promise<unknown> {
    throw new Error("cdp_send is unsupported on the Firefox (Camoufox) engine");
  }

  async closeAll(): Promise<void> {
    const ids = [...this.running.keys()];
    const results = await Promise.allSettled(ids.map(async (id) => this.close(id)));
    const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, "One or more browser profiles failed to close");
  }
}
