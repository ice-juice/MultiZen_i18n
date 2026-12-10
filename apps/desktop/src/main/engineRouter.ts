import { EventEmitter } from "node:events";
import { beginPrivacyApplication, failPrivacyApplication } from "./privacy/browserPrivacy";
import { resolveEngine, isSearchProviderId } from "@multizen/types";
import type { BrowserEngine, LaunchedProfile, ProfileId, SearchApplicationResult } from "@multizen/types";
import type { BrowserDriver } from "@multizen/mcp-server";
import type { ProfileManager } from "@multizen/profile-manager";
import type { EngineRegistry } from "./engineRegistry.ts";
import { isChromiumEngine } from "./engineRegistry.ts";
import {
  browserDataDirForEngine,
  type ChromiumBrowserDriver,
  type RunningStateChange,
} from "./ChromiumBrowserDriver.ts";
import { camoufoxConfigForProfile } from "./firefoxFingerprint.ts";
import { kernelError } from "./kernel/KernelPackage";
// Type-only: the concrete module (which statically imports camoufox-js +
// playwright-core) is loaded lazily, so Chromium-only sessions never pull it in.
import type { FirefoxBrowserDriver } from "./FirefoxBrowserDriver.ts";
import type { ProfileNetworkService } from "./ProfileNetworkService";
import { AutomationExecutionError, type AutomationContextBinding } from "@multizen/browser-automation/execution";
import type { ExtensionRuntime } from "./extensions/ExtensionRuntime";
import { assertExtensionProfileStopped } from "./extensions/ExtensionProfileGuard";

interface EngineRouterEvents {
  "running-changed": (change: RunningStateChange) => void;
  "search-changed": (change: { profileId: ProfileId; result: SearchApplicationResult }) => void;
}

export interface EngineRouterOptions {
  extensionRuntime?: ExtensionRuntime;
  networkService?: ProfileNetworkService;
  profileManager: ProfileManager;
  engineRegistry: EngineRegistry;
  /** The app-wide default engine for profiles that haven't pinned one. */
  getDefaultEngine: () => BrowserEngine;
  /** The already-constructed Chromium driver (owns companion-install wiring). */
  chromiumDriver: ChromiumBrowserDriver;
}

/**
 * The BrowserDriver the app and MCP server talk to. It resolves each profile's
 * engine and delegates to that engine's driver — Chromium (CloakBrowser) or
 * Firefox (Camoufox). A profile is BOUND to the driver it launched on, so every
 * later verb (and close) goes to that same driver even if the profile's stored
 * engine field later changes — a running profile is never orphaned. Because the
 * Firefox driver isn't constructed until a Camoufox profile first launches,
 * camoufox-js + playwright-core stay out of the Chromium-only startup path.
 */
export class EngineRouter extends EventEmitter implements BrowserDriver {
  private readonly extensionRuntime?: ExtensionRuntime;
  private readonly offlineReservations = new Set<ProfileId>();
  private readonly profileManager: ProfileManager;
  private readonly engineRegistry: EngineRegistry;
  private readonly getDefaultEngine: () => BrowserEngine;
  private readonly chromiumDriver: ChromiumBrowserDriver;
  private readonly networkService?: ProfileNetworkService;
  private firefoxDriver: FirefoxBrowserDriver | null = null;
  private firefoxCreation: Promise<FirefoxBrowserDriver> | null = null;
  private shuttingDown = false;
  private readonly launches = new Map<ProfileId, Promise<LaunchedProfile>>();
  private readonly closes = new Map<ProfileId, Promise<void>>();
  private closing: Promise<void> | null = null;
  /** profileId → the driver it launched on (bound at launch, cleared on close). */
  private readonly bindings = new Map<ProfileId, BrowserDriver>();
  private readonly ownedEngines = new Map<ProfileId, BrowserEngine>();
  private readonly searchLaunchFailures = new Map<ProfileId, { engine: BrowserEngine; result: SearchApplicationResult }>();

  constructor(opts: EngineRouterOptions) {
    super();
    this.extensionRuntime = opts.extensionRuntime;
    this.profileManager = opts.profileManager;
    this.engineRegistry = opts.engineRegistry;
    this.getDefaultEngine = opts.getDefaultEngine;
    this.chromiumDriver = opts.chromiumDriver;
    this.networkService = opts.networkService;
    this.chromiumDriver.on("running-changed", (c) => this.onSubEvent(c));
  }

  override on<K extends keyof EngineRouterEvents>(event: K, listener: EngineRouterEvents[K]): this {
    return super.on(event, listener);
  }

  override emit<K extends keyof EngineRouterEvents>(
    event: K,
    ...args: Parameters<EngineRouterEvents[K]>
  ): boolean {
    return super.emit(event, ...args);
  }

  private onSubEvent(change: RunningStateChange): void {
    if (change.kind === "closed") {
      this.bindings.delete(change.profileId);
      if (!this.launches.has(change.profileId) && !this.closes.has(change.profileId)) this.ownedEngines.delete(change.profileId);
      void this.networkService?.release(change.profileId).catch(() => {});
    }
    this.emit("running-changed", change);
  }

  /** The engine a not-yet-running profile would launch on. */
  private engineFor(profileId: ProfileId): BrowserEngine {
    const profile = this.profileManager.get(profileId);
    return resolveEngine(profile?.engine, this.getDefaultEngine());
  }

  /** Lazily construct the Firefox driver on first Camoufox launch. */
  private async firefox(): Promise<BrowserDriver> {
    if (this.firefoxDriver) return this.firefoxDriver;
    // Concurrent profiles share the import/construction, so no driver can be
    // overwritten and orphaned while another accepted launch is in flight.
    if (!this.firefoxCreation) {
      this.firefoxCreation = import("./FirefoxBrowserDriver.ts").then(({ FirefoxBrowserDriver }) => {
        const driver = new FirefoxBrowserDriver({
          extensionRuntime: this.extensionRuntime,
          profileManager: this.profileManager,
          networkService: this.networkService,
          browserDataDir: (profile) => browserDataDirForEngine(profile.dataDir, "camoufox"),
          buildFingerprintConfig: (profile) => camoufoxConfigForProfile(profile),
          searchCandidatesDirectory: this.engineRegistry.get("camoufox").getSearchCandidateRoot?.(),
          onSearchStateChanged: (profileId, result) => this.emit("search-changed", { profileId, result }),
        });
        driver.on("running-changed", (c) => this.onSubEvent(c));
        this.firefoxDriver = driver;
        return driver;
      }).catch((error: unknown) => {
        this.firefoxCreation = null;
        throw error;
      });
    }
    return this.firefoxCreation;
  }

  private async driverForEngine(engine: BrowserEngine): Promise<BrowserDriver> {
    if (isChromiumEngine(engine)) return this.chromiumDriver;
    if (engine === "camoufox") return this.firefox();
    throw new Error(`No driver for engine "${engine}"`);
  }

  /** The driver a RUNNING profile is bound to; throws if it isn't running. */
  private require(profileId: ProfileId): BrowserDriver {
    const driver = this.bindings.get(profileId);
    if (!driver) throw new Error(`Profile ${profileId} is not running`);
    return driver;
  }

  /** Seal the launch boundary synchronously before asynchronous teardown. */
  beginShutdown(): void {
    this.shuttingDown = true;
  }

  /** Keep offline identity/archive operations from racing a GUI or MCP launch. */
  reserveStoppedProfile(profileId: ProfileId): () => void {
    if (this.bindings.has(profileId) || this.launches.has(profileId) || this.closes.has(profileId) || this.offlineReservations.has(profileId) || this.extensionRuntime?.activeEngine(profileId)) {
      throw Object.assign(new Error("FINGERPRINT_PROFILE_BUSY"), { code: "FINGERPRINT_PROFILE_BUSY", errorCode: "FINGERPRINT_PROFILE_BUSY" });
    }
    this.offlineReservations.add(profileId);
    return () => { this.offlineReservations.delete(profileId); };
  }

  launch(profileId: ProfileId): Promise<LaunchedProfile> {
    if (this.offlineReservations.has(profileId)) return Promise.reject(Object.assign(new Error("FINGERPRINT_PROFILE_BUSY"), { code: "FINGERPRINT_PROFILE_BUSY", errorCode: "FINGERPRINT_PROFILE_BUSY" }));
    if (this.shuttingDown) return Promise.reject(new Error("Application is shutting down"));
    const closing = this.closes.get(profileId);
    if (closing) return closing.then(() => this.launch(profileId));
    const existing = this.launches.get(profileId);
    if (existing) return existing;
    const boundDriver = this.bindings.get(profileId);
    if (!boundDriver && this.extensionRuntime?.activeEngine(profileId)) return Promise.reject(Object.assign(new Error("EXT_SOURCE_BUSY"), { errorCode: "EXT_SOURCE_BUSY" }));
    const engine = boundDriver ? (boundDriver === this.chromiumDriver ? "cloakbrowser" : "camoufox") : this.engineFor(profileId);
    if (this.engineRegistry.get(engine).isOfflineBusy?.()) return Promise.reject(kernelError("KERNEL_BUSY"));
    this.ownedEngines.set(profileId, engine);
    const pending = this.launchAccepted(profileId);
    this.launches.set(profileId, pending);
    void pending.then(
      () => { this.launches.delete(profileId); if (!this.bindings.has(profileId) && !this.closes.has(profileId)) this.ownedEngines.delete(profileId); },
      () => { this.launches.delete(profileId); if (!this.bindings.has(profileId) && !this.closes.has(profileId)) this.ownedEngines.delete(profileId); },
    );
    return pending;
  }

  private async launchAccepted(profileId: ProfileId): Promise<LaunchedProfile> {
    const bound = this.bindings.get(profileId);
    if (bound) return bound.launch(profileId);
    const profile = this.profileManager.get(profileId);
    if (this.networkService && !profile) throw new Error("Profile not found");
    const engine = this.engineFor(profileId);
    this.searchLaunchFailures.delete(profileId);
    try {
    if (profile) beginPrivacyApplication(profile, engine);
    if (this.networkService) await this.networkService.prepare(profile!);
    const bootstrap = this.engineRegistry.get(engine);
    const adopted = engine === "camoufox" && profile && bootstrap.resolveAdoptedSearchCandidate
      ? await bootstrap.resolveAdoptedSearchCandidate(browserDataDirForEngine(profile.dataDir, "camoufox"))
      : undefined;
    if (!adopted) await bootstrap.ensure();
    if (this.shuttingDown) throw new Error("Application is shutting down");
    const driver = await this.driverForEngine(engine);
    if (this.shuttingDown) throw new Error("Application is shutting down");
    // If shutdown starts inside driver.launch, closeAll waits for this exact
    // promise before closing both drivers, including the newly started browser.
    const result = await driver.launch(profileId);
    this.bindings.set(profileId, driver);
    return result;
    } catch (error) {
      failPrivacyApplication(profileId, error);
      // Candidate resolution can fail before a concrete driver exists. Keep
      // its search diagnostic separate from a stopped browser's pending choice.
      if (error instanceof Error && /^SEARCH_[A-Z_]+$/.test(error.message)) {
        const result: SearchApplicationResult = {
          state: error.message.endsWith("UNVERIFIED") ? "unverified" : "failed",
          requestedProvider: profile?.searchProviderManaged && isSearchProviderId(profile.searchProvider) ? profile.searchProvider : undefined,
          reasonCode: error.message, checkedAt: new Date().toISOString(), capability: "unknown",
        };
        this.searchLaunchFailures.set(profileId, { engine, result });
        this.emit("search-changed", { profileId, result });
      }
      if (!this.extensionRuntime?.activeEngine(profileId)) await this.networkService?.release(profileId);
      throw error;
    }
  }

  close(profileId: ProfileId): Promise<void> {
    const existing = this.closes.get(profileId); if (existing) return existing;
    // Register before invoking the driver: its closed event may fire before
    // close() completes. A new launch must wait until old bridge cleanup ends.
    const pending = Promise.resolve().then(async () => {
      await this.launches.get(profileId)?.catch(() => {});
      const driver = this.bindings.get(profileId);
      if (!driver) {
        const retainedEngine = this.extensionRuntime?.activeEngine(profileId);
        if (retainedEngine) {
          const profile = this.profileManager.get(profileId);
          if (!profile) throw Object.assign(new Error("PROFILE_NOT_FOUND"), { errorCode: "PROFILE_NOT_FOUND" });
          await assertExtensionProfileStopped(browserDataDirForEngine(profile.dataDir, retainedEngine));
          await this.extensionRuntime?.closeProfile(profileId);
          await this.networkService?.release(profileId);
          this.emit("running-changed", { kind: "closed", profileId, reason: "user-close" });
        }
        return;
      }
      await driver.close(profileId);
      await this.networkService?.release(profileId);
      this.bindings.delete(profileId);
    });
    this.closes.set(profileId, pending);
    void pending.finally(() => { if (this.closes.get(profileId) === pending) this.closes.delete(profileId); if (!this.bindings.has(profileId)) this.ownedEngines.delete(profileId); }).catch(() => {});
    return pending;
  }

  isRunning(profileId: ProfileId): boolean {
    const driver = this.bindings.get(profileId);
    return driver ? driver.isRunning(profileId) : !!this.extensionRuntime?.activeEngine(profileId);
  }

  /** Launch initialization owns its engine even before the browser is exposed as running. */
  isLaunching(profileId: ProfileId): boolean {
    return this.launches.has(profileId);
  }

  isExtensionBusy(profileId: ProfileId): boolean {
    return this.launches.has(profileId) || this.closes.has(profileId) || this.offlineReservations.has(profileId) || (!this.bindings.has(profileId) && !!this.extensionRuntime?.activeEngine(profileId));
  }

  /** Includes launch initialization and close cleanup, not only visible windows. */
  isEngineInUse(engine: BrowserEngine): boolean { return [...this.ownedEngines.values()].includes(engine) || this.extensionRuntime?.isEngineInUse(engine) === true; }

  getSearchState(profileId: ProfileId): SearchApplicationResult | undefined {
    const bound = this.bindings.get(profileId);
    if (bound) return bound.getSearchState?.(profileId);
    const engine = this.engineFor(profileId);
    const failure = this.searchLaunchFailures.get(profileId);
    if (failure?.engine === engine) return { ...failure.result };
    const driver = engine === "camoufox" ? this.firefoxDriver : this.chromiumDriver;
    return driver?.getSearchState?.(profileId);
  }

  async getAutomationContext(profileId: ProfileId): Promise<AutomationContextBinding> {
    if (this.shuttingDown || this.closes.has(profileId)) throw new AutomationExecutionError("ENVIRONMENT_CHANGED");
    const driver = this.require(profileId);
    if (driver === this.chromiumDriver) return this.chromiumDriver.getAutomationContext(profileId);
    if (driver === this.firefoxDriver && this.firefoxDriver) return this.firefoxDriver.getAutomationContext(profileId);
    throw new AutomationExecutionError("ENVIRONMENT_CHANGED");
  }

  navigate(profileId: ProfileId, url: string): Promise<{ url: string }> {
    return this.require(profileId).navigate(profileId, url);
  }
  click(profileId: ProfileId, selector: string): Promise<{ ok: true }> {
    return this.require(profileId).click(profileId, selector);
  }
  type(profileId: ProfileId, selector: string, text: string): Promise<{ ok: true }> {
    return this.require(profileId).type(profileId, selector, text);
  }
  extract(profileId: ProfileId): Promise<{ result: unknown }> {
    return this.require(profileId).extract(profileId);
  }
  screenshot(profileId: ProfileId): Promise<{ pngBase64: string }> {
    return this.require(profileId).screenshot(profileId);
  }
  cdpSend(
    profileId: ProfileId,
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    opts?: { safe?: boolean },
  ): Promise<unknown> {
    // Delegates to the bound driver: on a Camoufox profile that's the Firefox
    // driver, whose cdpSend throws "unsupported on this engine" (AC6).
    return this.require(profileId).cdpSend(profileId, method, params, sessionId, opts);
  }
  evaluateJs(profileId: ProfileId, expression: string, sessionId?: string): Promise<unknown> {
    return this.require(profileId).evaluateJs(profileId, expression, sessionId);
  }
  getCookies(profileId: ProfileId, urls: string[], sessionId?: string): Promise<unknown> {
    return this.require(profileId).getCookies(profileId, urls, sessionId);
  }
  setCookies(profileId: ProfileId, cookies: unknown[], sessionId?: string): Promise<unknown> {
    return this.require(profileId).setCookies(profileId, cookies, sessionId);
  }
  listTabs(profileId: ProfileId, sessionId?: string): Promise<unknown> {
    return this.require(profileId).listTabs(profileId, sessionId);
  }
  newTab(profileId: ProfileId, url?: string, sessionId?: string): Promise<unknown> {
    return this.require(profileId).newTab(profileId, url, sessionId);
  }
  activateTab(profileId: ProfileId, targetId: string, sessionId?: string): Promise<unknown> {
    return this.require(profileId).activateTab(profileId, targetId, sessionId);
  }
  closeTab(profileId: ProfileId, targetId: string, sessionId?: string): Promise<unknown> {
    return this.require(profileId).closeTab(profileId, targetId, sessionId);
  }

  closeAll(): Promise<void> {
    this.beginShutdown();
    if (this.closing) return this.closing;
    this.closing = this.closeAcceptedLaunches();
    return this.closing;
  }

  private async closeAcceptedLaunches(): Promise<void> {
    await Promise.allSettled([...this.launches.values()]);
    await Promise.allSettled([...this.closes.values()]);
    const drivers = [this.chromiumDriver, ...(this.firefoxDriver ? [this.firefoxDriver] : [])];
    const results = await Promise.allSettled(drivers.map(async (driver) => {
      await driver.closeAll();
      for (const [id, bound] of this.bindings) if (bound === driver) this.bindings.delete(id);
    }));
    const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    const retained = await Promise.allSettled((this.extensionRuntime?.activeProfileIds() ?? []).filter(id => !this.bindings.has(id)).map(id => this.close(id)));
    failures.push(...retained.flatMap(result => result.status === "rejected" ? [result.reason] : []));
    if (failures.length) throw new AggregateError(failures, "Browser shutdown failed");
  }
}
