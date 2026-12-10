import { app, BrowserWindow, dialog, ipcMain, nativeImage, shell } from "electron";
import { join, resolve, sep, isAbsolute, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync } from "node:fs";
import { rm, lstat } from "node:fs/promises";
import {
  ProfileManager,
  exportProfile,
  importProfile,
  generateFingerprint,
  reconcileFingerprint,
  FingerprintReconcileError,
  deviceCatalog,
  localeCatalog,
  findLocaleIdByCountry,
} from "@multizen/profile-manager";
import {
  HttpTransport,
  createMultizenMcpServer,
  type ActivityEvent,
  type ActivityLog,
} from "@multizen/mcp-server";
import { SettingsStore, defaultSettingsPath, type AppSettings } from "@multizen/settings-store";
import { LinuxSandboxManager } from "./linuxSandbox";
import type {
  EngineUpdateStatus,
  ExtensionConfig,
  ProxyConfig,
  SandboxStatus,
  UpdateStatus,
} from "@multizen/types";
import { isBrowserEngine, resolveEngine, profileSearchStatus, DEFAULT_SEARCH_PROVIDER } from "@multizen/types";
import { ChromiumBrowserDriver } from "./ChromiumBrowserDriver.ts";
import { EngineRegistry } from "./engineRegistry.ts";
import { EngineRouter } from "./engineRouter.ts";
import { getPrivacyApplication } from "./privacy/browserPrivacy";
import { UpdaterService } from "./UpdaterService.ts";
import { EngineUpdateService } from "./EngineUpdateService.ts";
import { KernelTransferService } from "./kernel/KernelTransferService";
import { loadOrCreateMcpToken } from "./mcpToken.ts";
import { ExtensionsService } from "./extensions/ExtensionsService.ts";
import { ExtensionRuntime } from "./extensions/ExtensionRuntime";
import { extensionError, type ExtensionImportOptions, type ExtensionExportInput, type ExtensionExtractInput, type ExtensionApplyInput, type ExtensionLibraryQuery } from "@multizen/types";
import {
  storeEntryDir,
  resolveLoadDir,
  readManifestIcon,
} from "./extensions/extensionStore.ts";
import { probeProxyGeo, type ProxyGeoResult } from "./proxyGeo.ts";
import { LanguageService } from "./LanguageService";
import { nativeText, setMainLanguage, refreshApplicationMenu } from "./i18n";
import { resolveLanguage } from "../shared/i18n/resolveLanguage";
import type { UiLanguage, UiErrorDetails, UiErrorEnvelope } from "../shared/i18n/types";
import { AppLifecycle } from "./AppLifecycle";
import { TrayService } from "./TrayService";
import { StartupService } from "./StartupService";
import { applyAppProxy, initializeAppProxy, testAppProxy, setAppProxyCatalogResolver, applicationProxyEndpoint, setAppXrayRuntime, closeAppNetwork } from "./AppNetwork";
import { VlessRuntimeService } from "./xray/VlessRuntimeService";
import { xrayResourceDirectory } from "./xray/XrayPlatform";
import { getXrayCapabilities } from "./xray/XrayReleasePolicy";
import { parseVlessUri,normalizeVless,networkInstanceId } from "@multizen/types";
import type { VlessInput } from "@multizen/types";
import { ProfileNetworkService } from "./ProfileNetworkService";
import { proxySecrets } from "./proxySecrets";
import { networkProxyIds, type CatalogProxyInput, type ProfileNetwork } from "@multizen/types";
import { AutomationHost } from "./automation/AutomationHost";
import { createAutomationGateway } from "./automation/AutomationMcpGateway";
import { queryAutomationReport } from "./automation/AutomationReportQueries";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

/** UI-only invoke failures keep stable metadata across Electron's Error
 * serialization; MCP calls still use their original direct service contract. */
function uiHandle(
  channel: string,
  fallbackCode: string,
  listener: Parameters<typeof ipcMain.handle>[1],
): void {
  handle(channel, async (event, ...args) => {
    try { return await listener(event, ...args); }
    catch (error) {
      return {
        __multizenUiError: true,
        errorCode: (error as UiErrorDetails | null)?.errorCode ?? fallbackCode,
        params: (error as UiErrorDetails | null)?.params,
        message: error instanceof Error ? error.message : String(error),
      } satisfies UiErrorEnvelope;
    }
  });
}

function archiveErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  // Exact first-party archive failure categories, not a global translation of
  // arbitrary exception text. Keep reason intact for backwards compatibility.
  if (message === "Wrong passphrase or corrupted archive.") return "ARCHIVE_PASSPHRASE_OR_CORRUPT";
  if (message.startsWith("Unsupported archive version:")) return "ARCHIVE_VERSION_UNSUPPORTED";
  if (message === "Not a MultiZen archive") return "ARCHIVE_INVALID";
  return "ARCHIVE_IMPORT_FAILED";
}

function localizeSandboxStatus(status: SandboxStatus): SandboxStatus {
  const code = (status as SandboxStatus & { reasonCode?: string }).reasonCode;
  return code ? { ...status, reasonText: nativeText(code === "downloadFirst" ? "sandbox.downloadFirst" : `sandbox.reason.${code}`) } : status;
}

/**
 * Resolve the master 1024×1024 brand icon. In packaged builds Electron picks
 * the bundled icon based on platform (.icns on Mac, the .ico/.png on Win/Linux).
 * In dev we fall back to the source PNG so the dock / taskbar / window icons
 * are not the default Electron logo.
 */
function resolveAppIcon(): string | null {
  const candidates = app.isPackaged
    ? [
        join(process.resourcesPath, "icon.png"),
        join(process.resourcesPath, "..", "icon.png"),
      ]
    : [
        join(__dirname, "../../../../build/icon.png"),
        join(__dirname, "../../../build/icon.png"),
        join(__dirname, "../../build/icon.png"),
      ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

let mainWindow: BrowserWindow | null = null;

/**
 * Send an IPC message to the renderer, but only if the window and its
 * webContents are still alive. During app teardown a still-running profile's
 * child-process exit fires `running-changed` AFTER the window is destroyed; a
 * plain `mainWindow?.` guards only null, not a destroyed webContents, so calling
 * `.send` on it throws "Object has been destroyed" as an uncaught exception on
 * quit. This guard makes every renderer send teardown-safe.
 */
function sendToRenderer(channel: string, ...args: unknown[]): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, ...args);
  }
}

let profileManager: ProfileManager;
let profileNetwork: ProfileNetworkService;
let xrayRuntime:VlessRuntimeService;
let browserDriver: EngineRouter;
let engineRegistry: EngineRegistry;
let updater: UpdaterService;
let engineUpdater: EngineUpdateService;
let extensionsService: ExtensionsService;
let extensionRuntime: ExtensionRuntime;
/** Recent companion installs, to de-dupe the marker's retry logs. */
const recentCompanionInstalls = new Set<string>();
let activityLog: ActivityLog;
let settingsStore: SettingsStore;
let automationHost: AutomationHost | undefined;
let languageService: LanguageService;
let httpTransport: HttpTransport | null = null;
let mcpAuthToken: string | null = null;
let cachedSettings: AppSettings | null = null;
let trayService: TrayService | null = null;
let startupService: StartupService | null = null;
let startupRegistrationError: string | undefined;
let pendingShow = false;
let ownsInstance = true;
let startupTask: Promise<void> | null = null;
let initialized = false;

function showMainWindow(): void {
  if (!lifecycle.isRunning) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    pendingShow = true;
    if (initialized) createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  pendingShow = false;
}

const lifecycle = new AppLifecycle({
  beginShutdown: () => {
    automationHost?.beginShutdown();
    browserDriver?.beginShutdown();
    httpTransport?.beginShutdown();
    updater?.dispose();
    engineUpdater?.dispose();
  },
  drainServices: async () => {
    await startupTask?.catch(() => {});
    automationHost?.beginShutdown();
    await automationHost?.drain();
    await extensionsService?.drain();
    // Startup may have completed after an early OS/application quit request.
    browserDriver?.beginShutdown();
    httpTransport?.beginShutdown();
    updater?.dispose(); engineUpdater?.dispose();
    await httpTransport?.drain();
    await languageService?.get();
  },
  closeBrowsers: async () => { try { await browserDriver?.closeAll(); } finally { await profileNetwork?.closeAll(); } },
  stopTransport: async () => {
    try { await httpTransport?.stop(); }
    finally {
      try { await closeAppNetwork(); }
      finally { await xrayRuntime?.closeAll(); }
    }
  },
  closeStore: () => { automationHost?.close(); profileManager?.close(); },
  destroyTray: () => trayService?.destroy(),
  finish: (reason) => {
    if (reason !== "install-update") { app.quit(); return; }
    let recovering = false;
    const recover = (): void => {
      if (recovering) return;
      recovering = true;
      dialog.showErrorBox(nativeText("lifecycle.updateFailedTitle"), nativeText("lifecycle.updateFailedDetail"));
      app.relaunch({ args: process.argv.slice(app.isPackaged ? 1 : 2).filter(arg => arg !== "--multizen-startup") });
      app.exit(1);
    };
    try { updater.installAndRestart({ onError: recover }); }
    catch { recover(); }
    // The updater has no success ACK. A working install exits immediately;
    // never leave a cleaned-up app resident if the installer never responds.
    const watchdog = setTimeout(recover, 10000);
    watchdog.unref();
  },
  forceExit: () => { trayService?.destroy(); app.exit(1); },
  onSlowShutdown: async (signal) => {
    const result = await dialog.showMessageBox({
      signal,
      type: "warning", title: nativeText("lifecycle.title"),
      message: nativeText("lifecycle.detail"),
      buttons: [nativeText("lifecycle.wait"), nativeText("lifecycle.force")],
      defaultId: 0, cancelId: 0,
    });
    return result.response === 1 ? "force" : "wait";
  },
  reportFailure: (stage) => process.stderr.write(`[multizen] shutdown stage failed: ${stage}\n`),
});

/** All accepted UI work is drained before the profile database closes. */
function handle(channel: string, listener: Parameters<typeof ipcMain.handle>[1]): void {
  ipcMain.handle(channel, (event, ...args) => lifecycle.run(() => listener(event, ...args)));
}

function requestQuit(): void { void lifecycle.requestQuit(); }

function notifyNetworkChanged(): void {
  // Inherited routes depend on settings/catalog revisions as well as profile JSON.
  for (const profile of profileManager.list()) if (profile.network?.mode === "app" || (profile.network?.mode === "chain" && profile.network.upstream.source === "app")) profileManager.setProxyCountry(profile.id, null);
  sendToRenderer("network:changed");
}

let settingUpdates: Promise<unknown> = Promise.resolve();
function updateAppSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  const update = settingUpdates.then(async () => {
    if (patch?.closeToTray === true && !trayService?.enable()) {
      showMainWindow();
      throw Object.assign(new Error("Tray unavailable"), { errorCode: "TRAY_UNAVAILABLE" });
    }
    const previousNetwork = cachedSettings!;
    const changesNetwork = patch && (Object.hasOwn(patch,"appXrayInstanceId")||Object.hasOwn(patch, "appProxyMode") || Object.hasOwn(patch, "appProxyUrl") || Object.hasOwn(patch, "appProxyId"));
    try {
      if (changesNetwork) await applyAppProxy({ ...previousNetwork, ...patch });
      const saved = await languageService.updateSettings(patch);
      if (changesNetwork) notifyNetworkChanged();
      return saved;
    }
    catch (error) {
      if (changesNetwork) await initializeAppProxy(previousNetwork);
      if (!cachedSettings?.closeToTray) trayService?.destroy();
      throw error;
    }
  });
  settingUpdates = update.then(() => {}, () => {});
  return update;
}

function createWindow(): void {
  const iconPath = resolveAppIcon();
  const acceptanceHidden = Boolean(isolatedUserData && process.env.MULTIZEN_ACCEPTANCE_HIDDEN === "1");
  mainWindow = new BrowserWindow({
    show: !acceptanceHidden && (!startupService?.onStartup || !cachedSettings?.closeToTray || !trayService?.isAvailable || pendingShow),
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    titleBarStyle: "hiddenInset",
    backgroundColor: "#0a0b0f",
    icon: iconPath ?? undefined,
    webPreferences: {
      preload: join(__dirname, "../preload/index.mjs"),
      sandbox: false,
      contextIsolation: true,
      ...(acceptanceHidden ? { offscreen: true, backgroundThrottling: false } : {}),
    },
  });
  const window = mainWindow;
  window.on("close", (event) => {
    if (lifecycle.canQuit) return;
    if (!lifecycle.isRunning) { event.preventDefault(); return; }
    if (cachedSettings?.closeToTray && trayService?.isAvailable) {
      event.preventDefault();
      window.hide();
    }
  });
  window.on("closed", () => { if (mainWindow === window) mainWindow = null; });
  window.on("session-end", () => { void lifecycle.requestQuit("session-end"); });

  // Open external links (target="_blank" / window.open) in the user's real
  // browser instead of a new Electron window, and never let the app window
  // itself navigate away. Only http(s) is handed to the OS.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
    mainWindow.webContents.openDevTools({ mode: "detach" });
  } else {
    void mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
  }

  mainWindow.webContents.on("did-fail-load", (_e, code, description, url) => {
    process.stderr.write(`Renderer failed to load (${code} ${description}): ${url}\n`);
  });
  mainWindow.webContents.on("render-process-gone", (_e, details) => {
    process.stderr.write(`Renderer process gone: ${JSON.stringify(details)}\n`);
  });
}

// Name must be set BEFORE app.whenReady() so the dock and menu bar pick
// it up — otherwise macOS shows "Electron" until app fully loads.
app.setName("MultiZen");
// Explicit opt-in isolation for development/acceptance tests, never silently
// redirect an installed user’s data. Electron requires this before ready.
const isolatedUserData = process.env.MULTIZEN_USER_DATA_DIR;
if (isolatedUserData) {
  if (!isAbsolute(isolatedUserData)) throw new Error("MULTIZEN_USER_DATA_DIR must be an absolute path");
  mkdirSync(isolatedUserData, { recursive: true });
  app.setPath("userData", isolatedUserData);
}
// The lock uses the selected userData path. Isolated acceptance runs therefore
// cannot activate or quit the user's normal installation.
ownsInstance = app.requestSingleInstanceLock();
if (!ownsInstance) app.quit();
app.on("second-instance", () => { pendingShow = true; showMainWindow(); });
app.setAboutPanelOptions({
  applicationName: "MultiZen",
  applicationVersion: app.getVersion(),
});

startupTask = ownsInstance ? app.whenReady().then(async () => {
  // macOS: explicitly set the dock icon. In packaged .app bundles macOS
  // picks the .icns automatically, but in dev (running ./node_modules/.bin/electron)
  // the dock shows the generic Electron icon unless we override it here.
  if (process.platform === "darwin" && !app.isPackaged) {
    const iconPath = resolveAppIcon();
    if (iconPath) {
      const img = nativeImage.createFromPath(iconPath);
      if (!img.isEmpty()) app.dock?.setIcon(img);
    }
  }

  const userData = app.getPath("userData");
  const dataRoot = join(userData, "data");
  // Shared extension store (deduped extension files loaded into many profiles).
  const extensionStoreRoot = join(dataRoot, "extension-store");

  settingsStore = new SettingsStore(defaultSettingsPath(userData));
  profileManager = new ProfileManager({ dbPath: join(dataRoot, "profiles.db"), profilesRoot: join(dataRoot, "profiles"), proxySecrets, migrationSettingsPath: defaultSettingsPath(userData),
    getDefaultEngine: () => cachedSettings?.browserEngine ?? "cloakbrowser",
    getDefaultSearchProvider: () => cachedSettings?.defaultSearchProvider ?? DEFAULT_SEARCH_PROVIDER });
  setAppProxyCatalogResolver(id => profileManager.proxies.resolve(id));
  xrayRuntime=new VlessRuntimeService(profileManager,()=>xrayResourceDirectory({
    isPackaged:app.isPackaged,
    resourcesPath:process.resourcesPath,
    appPath:app.getAppPath(),
    preparedDirectory:app.isPackaged?undefined:process.env.MULTIZEN_XRAY_PREPARED_DIRECTORY,
  }),kind=>{sendToRenderer("xray:changed");if(kind!=="usage")sendToRenderer("network:changed");});
  setAppXrayRuntime(xrayRuntime);
  profileManager.validateInstanceReady=id=>{xrayRuntime.inspect(id);};
  profileManager.xrayInstances.externalUsage=id=>xrayRuntime.hasOwnedResources(id)||(cachedSettings?.appProxyMode==="xray"&&cachedSettings.appXrayInstanceId===id);
  profileNetwork = new ProfileNetworkService({ profiles: profileManager,xray:xrayRuntime, getApplicationRoute: () => {
    const settings = cachedSettings!;
    if(settings.appProxyMode==="xray")return {mode:"xray",instanceId:settings.appXrayInstanceId};
    if (settings.appProxyMode === "system" || settings.appProxyMode === "direct") return { mode: settings.appProxyMode };
    return { mode: "proxy", endpoint: applicationProxyEndpoint(settings)!,
      ...(settings.appProxyMode === "catalog" ? { id: settings.appProxyId, revision: profileManager.proxies.get(settings.appProxyId).revision } : {}) };
  } });
  profileManager.proxies.setExternalUsageProvider(id => [
    ...(cachedSettings?.appProxyMode === "catalog" && cachedSettings.appProxyId === id
      ? [{ kind: "application" as const, id: "application", name: "MultiZen", role: "upstream" as const }] : []),
    ...profileNetwork.usage(id),
  ]);
  profileManager.proxies.onChanged(() => notifyNetworkChanged());
  languageService = new LanguageService({
    store: settingsStore,
    getSystemLocale: () => app.getLocale(),
    onSettings: (settings) => {
      cachedSettings = settings;
      if (!settings.closeToTray && trayService) {
        if (mainWindow && !mainWindow.isVisible()) showMainWindow();
        trayService.destroy();
      }
    },
    onLanguage: (snapshot) => {
      setMainLanguage(snapshot.resolvedLanguage);
      refreshApplicationMenu();
      trayService?.refresh();
      if (mainWindow && !mainWindow.isVisible() && !trayService?.isAvailable) showMainWindow();
      sendToRenderer("language:changed", snapshot);
    },
    onAutoUpdateChanged: () => updater?.onSettingsChanged(),
    onEngineAutoUpdateChanged: () => engineUpdater?.onSettingsChanged(),
  });
  await languageService.initialize();
  await xrayRuntime.restore();
  // Configure networking before any bootstrap or automatic update can start.
  await initializeAppProxy(cachedSettings!);
  const acceptanceName = isolatedUserData ? process.env.MULTIZEN_STARTUP_TEST_NAME : undefined;
  startupService = new StartupService({
    app: {
      isPackaged: app.isPackaged && !isolatedUserData,
      getLoginItemSettings: (options) => app.getLoginItemSettings(options),
      setLoginItemSettings: (settings) => app.setLoginItemSettings(settings),
    },
    acceptanceName,
  });
  if (!cachedSettings?.startupInitialized && startupService.get().supported) {
    try {
      // Commit the first-run decision BEFORE touching the OS. On future runs,
      // respect changes made in Windows Startup Apps/System Settings.
      await languageService.updateSettings({ startupInitialized: true });
      const result = await startupService.set(true);
      startupRegistrationError = result.errorCode;
    } catch {
      startupRegistrationError = "STARTUP_WRITE_FAILED";
    }
    if (startupRegistrationError) process.stderr.write(`[multizen] login startup initialization: ${startupRegistrationError}\n`);
  }
  const trayIcon = app.isPackaged
    ? join(process.resourcesPath, "tray", process.platform === "win32" ? "icon.ico" : "icon.png")
    : join(__dirname, "../../resources/tray", process.platform === "win32" ? "icon.ico" : "icon.png");
  trayService = new TrayService({ iconPath: trayIcon, onOpen: showMainWindow, onQuit: requestQuit });
  if (cachedSettings?.closeToTray && !trayService.enable()) {
    dialog.showErrorBox(nativeText("tray.tooltip"), nativeText("tray.unavailable"));
  }

  // Reclaim shared store entries no profile references any more (e.g. left by a
  // crash mid-delete) plus stale staging dirs. Best-effort; never blocks startup.
  // Library recovery and reference-aware reclamation run after its repository is ready.
  // Legacy sweeps must never race draft/runtime/job pins or touch v2 storage.

  // Engine registry — owns one Chromium bootstrap per engine, replacing the
  // former single global bootstrap. It downloads each engine's binary on first
  // use and re-emits its download/verify status tagged with the engine.
  // Camoufox has its own bootstrap with a pinned, verified distribution.
  engineRegistry = new EngineRegistry();
  engineRegistry.on("status", (engine, status) => {
    // Preserve the legacy CloakBrowser status channel for existing consumers.
    if (engine === "cloakbrowser") {
      sendToRenderer("chromium:status", status);
    }
    // Per-engine stream for the on-demand engine-download banner. Camoufox
    // fetches its browser the first time a Camoufox profile launches; without
    // this the launch blocks with only a "Launching…" tile and no progress.
    sendToRenderer("engine:status", { engine, status });
  });
  // Discover both local installations before exposing IPC. Missing engines
  // are installed only by an explicit download or a profile launch.
  await engineRegistry.initialize();

  // Browser-ENGINE update manager. Keeps the downloaded Chromium runtime
  // (CloakBrowser) fresh — background check + side-by-side stage that applies
  // on the next profile launch, never interrupting a running browser. Reads
  // settings live so the engineAutoUpdate toggle takes effect without restart.
  // Best-effort: a failed check never blocks a launch. Bound to CloakBrowser,
  // the only Chromium engine in this phase.
  engineUpdater = new EngineUpdateService({
    bootstrap: engineRegistry.getChromiumBootstrap("cloakbrowser"),
    getSettings: () => cachedSettings as AppSettings,
  });
  engineUpdater.on("status", (status: EngineUpdateStatus) => {
    sendToRenderer("engine-update:status", status);
  });
  engineUpdater.init();

  // App self-update (electron-updater). No-op in dev / non-packaged. Reads
  // settings live so the autoUpdate toggle takes effect without restart.
  updater = new UpdaterService({ getSettings: () => cachedSettings as AppSettings });
  updater.on("status", (status: UpdateStatus) => {
    sendToRenderer("update:status", status);
  });
  updater.init();

  // Per-profile extension management. Engine version feeds the Web Store CRX
  // endpoint's prodversion (falls back to a sane default before the runtime is
  // ready).
  extensionsService = new ExtensionsService({
    profileManager,
    extensionStoreRoot,
    getEngine: profile => resolveEngine(profile.engine, cachedSettings?.browserEngine),
    getEngineVersion: engine => engineRegistry.get(engine).getInstalledVersion() ?? undefined,
    isRunning: id => browserDriver?.isRunning(id) ?? false,
    isBusy: id => browserDriver?.isExtensionBusy(id) ?? false,
    reserveStoppedProfile: id => {
      if (!browserDriver) throw extensionError("EXT_SOURCE_BUSY");
      return browserDriver.reserveStoppedProfile(id);
    },
    onJobChanged: job => sendToRenderer("extensions:jobChanged", job),
    trackOperation: operation => lifecycle.run(operation),
    engineVersion: () => {
      // Extensions are Chromium-only, so the Web Store prodversion comes from
      // the CloakBrowser bootstrap.
      const s = engineRegistry.get("cloakbrowser").getStatus();
      return s.kind === "ready" ? s.version : "145.0.0.0";
    },
  });
  extensionRuntime = new ExtensionRuntime({
    profileManager, library: extensionsService, storeRoot: extensionStoreRoot,
    getDefaultEngine: () => cachedSettings?.browserEngine ?? "cloakbrowser",
    onChanged: result => {
      try { sendToRenderer("extensions:runtimeChanged", extensionRuntime.status(result.profileId)); }
      catch { /* the profile may have been removed after a late native inventory */ }
    },
  });

  // Linux AppArmor sandbox manager. Owns detection + the one-time secure-setup
  // flow; the driver calls resolveForLaunch per launch. Prompting + persistence
  // are injected here so the module stays UI-free. All no-ops off Linux.
  const linuxSandbox = new LinuxSandboxManager({
    getState: () => cachedSettings?.linuxSandboxState ?? "unset",
    setState: async (s) => {
      await languageService.updateSettings({ linuxSandboxState: s });
    },
    hasWindow: () => mainWindow !== null && !mainWindow.isDestroyed(),
    promptSetup: async () => {
      const choice = await dialog.showMessageBox(mainWindow!, {
        type: "warning",
        buttons: [nativeText("sandbox.setup"), nativeText("sandbox.without")],
        defaultId: 0,
        cancelId: 1,
        message: nativeText("sandbox.enableTitle"),
        detail: nativeText("sandbox.enableDetail"),
      });
      return choice.response === 0 ? "setup" : "no-sandbox";
    },
    showNotice: async (notice) => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      await dialog.showMessageBox(mainWindow, {
        type: "info",
        buttons: [nativeText("ok")],
        message: nativeText("sandbox.unavailableTitle"),
        detail: nativeText("sandbox.manual", { reason: nativeText(`sandbox.reason.${notice.reason}`), command: notice.manualCommand }),
      });
    },
  });

  const chromiumDriver = new ChromiumBrowserDriver({
    extensionRuntime,
    profileManager,
    networkService: profileNetwork,
    engineRegistry,
    getDefaultEngine: () => cachedSettings?.browserEngine ?? "cloakbrowser",
    extensionStoreRoot,
    onSearchStateChanged: (profileId, result) => sendToRenderer("profiles:search-changed", { profileId, result }),
    resolveSandboxDecision: (ctx) => linuxSandbox.resolveForLaunch(ctx),
    onSandboxInactive: (binaryPath) => linuxSandbox.markBinaryInactive(binaryPath),
    // The companion's "Add to MultiZen" button routes here (profile-scoped).
    // Confirm natively first: any script on the store page could trigger the
    // channel, so an explicit OS dialog makes a drive-by install impossible.
    onCompanionInstall: (profileId, extensionId) => {
      // De-dupe: the companion logs the marker a few times to beat a race, so
      // ignore repeats of the same {profile,extension} within a short window.
      const dedupeKey = `${profileId}:${extensionId}`;
      if (recentCompanionInstalls.has(dedupeKey)) return;
      recentCompanionInstalls.add(dedupeKey);
      setTimeout(() => recentCompanionInstalls.delete(dedupeKey), 15000);
      void lifecycle.run(async () => {
        const profile = profileManager.get(profileId);
        const choice = await dialog.showMessageBox(mainWindow!, {
          type: "question",
          buttons: [nativeText("extension.add"), nativeText("cancel")],
          defaultId: 0,
          cancelId: 1,
          message: nativeText("extension.confirmTitle"),
          detail: nativeText("extension.confirmDetail", { extensionId, profileName: profile?.name ?? profileId }),
        });
        if (choice.response !== 0) return;
        try {
          const extension = await extensionsService.installFromWebStore(profileId, extensionId);
          sendToRenderer("extensions:installed", { ok: true, profileId, extension });
          // A library change applies on the next user-initiated launch.
          sendToRenderer("extensions:runtimeChanged", extensionRuntime.status(profileId));
        } catch (e) {
          sendToRenderer("extensions:installed", {
            ok: false,
            profileId,
            error: (e as Error).message,
            errorCode: "EXTENSION_INSTALL_FAILED",
          });
        }
      }).catch(() => {});
    },
  });

  // Route each profile to its engine's driver. The Chromium driver is built
  // above (it owns the companion-install wiring); the Firefox driver is created
  // lazily on the first Camoufox launch, keeping camoufox-js out of startup.
  browserDriver = new EngineRouter({
    extensionRuntime,
    profileManager,
    networkService: profileNetwork,
    engineRegistry,
    getDefaultEngine: () => cachedSettings?.browserEngine ?? "cloakbrowser",
    chromiumDriver,
  });
  await extensionsService.initialize();
  browserDriver.on("search-changed", change => sendToRenderer("profiles:search-changed", change));

  const mcpNetwork = {
    instances:()=>xrayRuntime.states(),
    state: (id: string) => { const profile = profileManager.get(id); if (!profile) throw new Error("PROFILE_NOT_FOUND"); return profileNetwork.state(profile); },
    testSaved: (id: string) => profileNetwork.testSaved(id),
  };
  automationHost = new AutomationHost({ userDataDir: userData, profiles: profileManager, driver: browserDriver,
    track: operation => lifecycle.run(operation), changed: () => sendToRenderer("automation:changed") });
  await automationHost.initialize();
  const automation = createAutomationGateway(automationHost);
  const onProfileSearchChanged = (profileId: string): void => sendToRenderer("profiles:search-changed", { profileId });
  const mcp = createMultizenMcpServer({ profileManager, browserDriver, network: mcpNetwork, automation, onProfileSearchChanged, runOperation: operation => lifecycle.run(operation) });
  activityLog = mcp.activityLog;

  // Forward activity events to renderer
  activityLog.on("event", (e: ActivityEvent) => {
    sendToRenderer("activity:event", e);
  });

  // Forward profile running-state changes (manual launch, manual close,
  // and — most importantly — external Chromium close where the user quits
  // the browser window directly).
  browserDriver.on("running-changed", (change) => {
    if (change.kind === "closed") {
      automationHost?.service.cancelProfile(change.profileId, "ENVIRONMENT_CLOSING");
      automationHost?.executor.snapshots.invalidateProfile(change.profileId);
    }
    sendToRenderer("profiles:running-changed", change);
  });

  // Background-probe proxies for profiles missing a cached country code
  // (existing rows from before the proxy_country migration, or rows where
  // the user changed proxy and we cleared the stale value). Runs once at
  // startup so the GUI flag chip reflects the proxy egress without forcing
  // the user to click "Test proxy" or relaunch.
  void lifecycle.run(backfillProxyCountries).catch(() => {});

  // Optional embedded HTTP+SSE transport so external Cursor/Claude can connect
  if (cachedSettings?.mcpHttpEnabled) {
    try {
      // Require a bearer token so only clients that hold the locally-stored
      // secret (not a random local process, not a DNS-rebinding web page) can
      // drive the browser-control tools. Generated + persisted 0600 on first run.
      mcpAuthToken = loadOrCreateMcpToken(userData);
      httpTransport = new HttpTransport({
        port: cachedSettings.mcpHttpPort,
        authToken: mcpAuthToken,
        operationsExternallyTracked: true,
      });
      // Streamable HTTP builds a fresh MCP server per request; give it a factory
      // that reuses the same profileManager/browserDriver AND the shared
      // activityLog, so every transport's tool calls land in the one live feed.
      await httpTransport.start(
        () => createMultizenMcpServer({ profileManager, browserDriver, network: mcpNetwork, activityLog, automation, onProfileSearchChanged, runOperation: operation => lifecycle.run(operation) }).server,
      );
    } catch (e) {
      // Port collision is non-fatal — log and continue
      process.stderr.write(`MCP HTTP transport failed to start: ${String(e)}\n`);
      httpTransport = null;
    }
  }

  // Profile IPC
  handle("profiles:list", () =>
    profileManager.list().map((p) => ({
      ...p,
      isRunning: browserDriver.isRunning(p.id),
      privacyState: getPrivacyApplication(p.id, browserDriver.isRunning(p.id) || browserDriver.isLaunching(p.id)),
      networkState: p.network ? profileNetwork.state(profileManager.get(p.id)!) : undefined,
      engine: resolveEngine(p.engine, cachedSettings?.browserEngine ?? "cloakbrowser"),
    })),
  );
  handle("profiles:get", (_e, id: string) => {
    const profile = profileManager.get(id);
    return profile ? { ...profile, privacyState: getPrivacyApplication(id, browserDriver.isRunning(id) || browserDriver.isLaunching(id)) } : profile;
  });
  uiHandle("profiles:searchState", "PROFILE_UPDATE_FAILED", (_e, id: string) => {
    const profile = profileManager.get(id);
    if (!profile) throw Object.assign(new Error("PROFILE_NOT_FOUND"), { errorCode: "PROFILE_NOT_FOUND" });
    return profileSearchStatus(profile, browserDriver.isRunning(id), browserDriver.getSearchState(id));
  });
  uiHandle("profiles:create", "PROFILE_UPDATE_FAILED", async (event, input: Parameters<ProfileManager["create"]>[0], automation?: { jevEnabled: boolean }) => {
    if (automation && (event.sender !== mainWindow?.webContents || typeof automation.jevEnabled !== "boolean")) throw new Error("INVALID_AUTOMATION_POLICY");
    return extensionsService.withStoreCommit(async () => {
    await extensionsService.validateBindingsForEngine(input.extensions ?? [], resolveEngine(input.engine, cachedSettings?.browserEngine));
    return (
    profileManager.create({
      ...input,
      // New profiles inherit the app-wide default engine unless one was picked.
      engine: input.engine ?? cachedSettings?.browserEngine ?? "cloakbrowser",
    }, automation ? { automation: { schemaVersion: 1, jevEnabled: automation.jevEnabled } } : undefined)
    );
    });
  });
  uiHandle(
    "profiles:update", "PROFILE_UPDATE_FAILED",
    async (_e, id: string, patch: Parameters<ProfileManager["update"]>[1]) => {
      // A profile's engine can't change while it's running — the live browser
      // is tied to the current engine's binary + user-data-dir. Reject only a
      // real change (the edit sheet autosaves the whole form, so an unrelated
      // edit re-sends the unchanged engine, which must still save).
      if (patch.engine !== undefined && (browserDriver.isRunning(id) || browserDriver.isLaunching(id))) {
        const current = profileManager.get(id);
        const defaultEngine = cachedSettings?.browserEngine ?? "cloakbrowser";
        if (resolveEngine(current?.engine, defaultEngine) !== resolveEngine(patch.engine, defaultEngine)) {
          throw Object.assign(new Error("Stop the profile before changing its engine."), { errorCode: "PROFILE_RUNNING_ENGINE_CHANGE" });
        }
      }
      const before = profileManager.get(id);
      const changesExtensions = patch.extensions !== undefined || (patch.engine !== undefined && resolveEngine(patch.engine, cachedSettings?.browserEngine) !== resolveEngine(before?.engine, cachedSettings?.browserEngine));
      const update = async () => {
        if (changesExtensions) {
          if (browserDriver.isExtensionBusy(id)) throw extensionError("EXT_SOURCE_BUSY");
          await extensionsService.validateBindingsForEngine(patch.extensions ?? before?.extensions ?? [], resolveEngine(patch.engine === undefined ? before?.engine : patch.engine, cachedSettings?.browserEngine));
        }
        return profileManager.update(id, patch);
      };
      const updated = changesExtensions ? await extensionsService.withStoreCommit(update) : await update();
      if (before?.searchProvider !== updated.searchProvider || before?.searchProviderManaged !== updated.searchProviderManaged) {
        sendToRenderer("profiles:search-changed", { profileId: id });
      }
      if (JSON.stringify(before?.network) !== JSON.stringify(updated.network) || JSON.stringify(before?.proxy) !== JSON.stringify(updated.proxy)) sendToRenderer("network:changed");
      return updated;
    },
  );
  handle("profiles:delete", async (_e, id: string) => {
    await automationHost!.service.closeEnvironment(id, () => browserDriver.close(id));
    profileManager.delete(id);
    // Reclaim shared store entries this profile referenced that no other profile
    // still uses (delete() only removed the profile's own dataDir). Best-effort.
    void extensionsService.collectGarbage().catch(() => {});
  });
  uiHandle("profiles:launch", "PROFILE_LAUNCH_FAILED", (_e, id: string) => browserDriver.launch(id));
  handle("profiles:close", (_e, id: string) => automationHost!.service.closeEnvironment(id, () => browserDriver.close(id)));

  const automationUi = (channel: string, listener: (host: AutomationHost, ...args: any[]) => unknown): void => {
    uiHandle(channel, "AUTOMATION_FAILED", (event, ...args) => {
      if (event.sender !== mainWindow?.webContents || event.senderFrame !== mainWindow?.webContents.mainFrame)
        throw Object.assign(new Error("FORBIDDEN"), { errorCode: "FORBIDDEN" });
      if (!automationHost) throw new Error("AUTOMATION_UNAVAILABLE");
      return listener(automationHost, ...args);
    });
  };
  const profileId = (id: unknown): string => {
    if (typeof id !== "string" || !id || id.length > 128) throw new Error("INVALID_PROFILE_ID");
    return id;
  };
  automationUi("automation:profile:get", (host, id) => host.profileGet(profileId(id)));
  automationUi("automation:profile:set", (host, id, revision, enabled) => {
    if (!Number.isInteger(revision) || revision < 0 || typeof enabled !== "boolean") throw new Error("INVALID_AUTOMATION_POLICY");
    return host.profileSet(profileId(id), revision, enabled);
  });
  automationUi("automation:jobs:list", host => host.service.list());
  automationUi("automation:jobs:cancel", (host, id, jobId) => host.service.cancel(profileId(id), profileId(jobId)));
  automationUi("automation:reports:get", (host, input) => queryAutomationReport(host.reports, "getReport", input));
  automationUi("automation:reports:list", (host, input) => queryAutomationReport(host.reports, "listTasks", input));
  automationUi("automation:reports:trace", (host, input) => queryAutomationReport(host.reports, "trace", input));
  automationUi("jev:status", host => host.status());
  automationUi("jev:credential:save", (host, value) => {
    if (typeof value !== "string") throw new Error("INVALID_CREDENTIAL");
    return host.saveKey(value);
  });
  automationUi("jev:credential:delete", host => host.deleteKey());
  automationUi("jev:test", host => host.test());
  automationUi("jev:rules:open", (host, method) => host.editor.open({ method }));
  automationUi("jev:rules:reveal", host => host.editor.reveal());
  automationUi("jev:rules:reload", async host => { await host.rules.reload(); return host.status(); });

  // Settings IPC
  handle("settings:get", () => settingsStore.load());
  uiHandle("settings:update", "SETTINGS_SAVE_FAILED", (_e, patch: Partial<AppSettings>) => updateAppSettings(patch));
  uiHandle("settings:testProxy", "APP_PROXY_TEST_FAILED", async () => {
    await settingUpdates;
    return testAppProxy();
  });

  // Catalog mutations share the settings queue so a referenced proxy cannot be
  // deleted or changed concurrently with the application binding transaction.
  const catalogWrite = <T>(operation: () => T | Promise<T>): Promise<T> => {
    const pending = settingUpdates.then(operation);
    settingUpdates = pending.then(() => {}, () => {});
    return pending;
  };
  uiHandle("xray:capabilities","XRAY_CAPABILITY_UNAVAILABLE",()=>getXrayCapabilities());
  uiHandle("xray:nodes","VLESS_INVALID",()=>profileManager.proxies.vless.list());
  uiHandle("xray:parse","VLESS_INVALID",(_e,uri:unknown)=>parseVlessUri(uri));
  uiHandle("xray:saveNode","VLESS_INVALID",(_e,input:VlessInput,id?:string,revision?:number)=>catalogWrite(()=>id?profileManager.proxies.vless.update(id,revision!,input):profileManager.proxies.vless.create(input)));
  uiHandle("xray:deleteNode","PROXY_IN_USE",(_e,id:string,revision:number)=>catalogWrite(()=>profileManager.proxies.vless.delete(id,revision)));
  uiHandle("xray:list","XRAY_NOT_READY",()=>xrayRuntime.states().map(s=>({...s,references:profileManager.xrayInstances.references(s.id)})));
  uiHandle("xray:create","VLESS_INVALID",(_e,name:string,proxyId:string)=>catalogWrite(()=>{const i=profileManager.xrayInstances.create(name,proxyId);sendToRenderer("network:changed");return i;}));
  uiHandle("xray:createConfigured","VLESS_INVALID",(_e,input:VlessInput,independent=false)=>catalogWrite(()=>{
    const result=profileManager.xrayInstances.createConfigured(input,independent);sendToRenderer("network:changed");return result;
  }));
  uiHandle("xray:delete","XRAY_IN_USE",(_e,id:string)=>catalogWrite(()=>{profileManager.xrayInstances.delete(id);sendToRenderer("network:changed");}));
  uiHandle("xray:action","XRAY_START_FAILED",async(_e,id:string,action:string)=>{
    if(!["enable","disable","restart"].includes(action))throw new Error("Invalid action");
    if(action==="enable")await xrayRuntime.enable(id);else if(action==="disable")await xrayRuntime.disable(id);else await xrayRuntime.restart(id);
    if(cachedSettings?.appProxyMode==="xray"&&cachedSettings.appXrayInstanceId===id)await initializeAppProxy(cachedSettings);
    sendToRenderer("network:changed");
  });
  uiHandle("xray:preflight","XRAY_PREFLIGHT_FAILED",()=>xrayRuntime.preflight());
  uiHandle("xray:test","PROXY_TEST_FAILED",(_e,id:string)=>profileNetwork.testDraft({version:1,mode:"xray",instanceId:id}));
  uiHandle("xray:testNode","PROXY_TEST_FAILED",(_e,input:VlessInput,id?:string)=>{
    const clean=normalizeVless(input,id?profileManager.proxies.vless.resolve(id).uuid:undefined);
    return xrayRuntime.testDraft({...clean,id:"draft",revision:0,createdAt:"",updatedAt:""},instanceId=>profileNetwork.testDraft({version:1,mode:"xray",instanceId}));
  });
  uiHandle("network:list", "NETWORK_INVALID", () => profileManager.proxies.list().map(proxy => ({ ...proxy, usage: profileManager.proxies.usage(proxy.id) })));
  uiHandle("network:create", "PROXY_CONFIG_INVALID", (_event, input: CatalogProxyInput) => catalogWrite(() => {
    const created = profileManager.proxies.create(input); sendToRenderer("network:changed"); return created;
  }));
  uiHandle("network:update", "PROXY_CONFIG_INVALID", (_event, id: string, revision: number, input: CatalogProxyInput) => catalogWrite(async () => {
    const selected = cachedSettings?.appProxyMode === "catalog" && cachedSettings.appProxyId === id;
    try {
      if (selected) {
        const draft = profileManager.proxies.preview(input, id);
        if (draft.username || draft.password) throw Object.assign(new Error("PROXY_UPSTREAM_AUTH_UNSUPPORTED"), { errorCode: "PROXY_UPSTREAM_AUTH_UNSUPPORTED" });
        const host = draft.host.includes(":") ? `[${draft.host}]` : draft.host;
        await applyAppProxy({ appProxyMode: "manual", appProxyUrl: `${draft.type}://${host}:${draft.port}` });
      }
      return profileManager.proxies.update(id, revision, input);
    } catch (error) { if (selected) await initializeAppProxy(cachedSettings!); throw error; }
  }));
  uiHandle("network:delete", "PROXY_IN_USE", (_event, id: string, revision: number) => catalogWrite(() => profileManager.proxies.delete(id, revision)));
  uiHandle("network:adoptProfile", "PROXY_CONFIG_INVALID", (_event, id: string, name: string) => catalogWrite(() => {
    const updated = profileManager.adoptLegacyProxy(id, name); sendToRenderer("network:changed"); return updated;
  }));
  uiHandle("network:adoptApplication", "PROXY_CONFIG_INVALID", (_event, name: string) => catalogWrite(async () => {
    if (cachedSettings?.appProxyMode !== "manual") throw Object.assign(new Error("NETWORK_LEGACY_CONFLICT"), { errorCode: "NETWORK_LEGACY_CONFLICT" });
    const endpoint = applicationProxyEndpoint(cachedSettings)!;
    const created = profileManager.proxies.create({ name, ...endpoint });
    try {
      const saved = await languageService.updateSettings({ appProxyMode: "catalog", appProxyId: created.id });
      notifyNetworkChanged(); return saved;
    } catch (error) { profileManager.proxies.delete(created.id, created.revision); throw error; }
  }));
  uiHandle("network:testEndpoint", "PROXY_TEST_FAILED", (_event, input: CatalogProxyInput, id?: string) => profileNetwork.testEndpoint(profileManager.proxies.preview(input, id), id));
  uiHandle("network:testCatalog", "PROXY_TEST_FAILED", async (_event, id: string) => {
    const before = profileManager.proxies.get(id);
    const result = await profileNetwork.testEndpoint(profileManager.proxies.resolve(id), id);
    return { ...result, revision: before.revision, stale: profileManager.proxies.get(id).revision !== before.revision };
  });
  uiHandle("network:preview", "NETWORK_INVALID", (_event, network?: ProfileNetwork) => profileNetwork.resolve({ network }).summary);
  uiHandle("network:testDraft", "PROXY_TEST_FAILED", (_event, network?: ProfileNetwork) => profileNetwork.testDraft(network));
  uiHandle("network:diagnose", "PROXY_TEST_FAILED", (_event, request: import("@multizen/types").DiagnosticRequest) => profileNetwork.diagnose(request));
  uiHandle("network:testSaved", "PROXY_TEST_FAILED", (_event, id: string) => profileNetwork.testSaved(id));
  uiHandle("network:testRunning", "PROXY_TEST_FAILED", (_event, id: string) => profileNetwork.testRunning(id));
  uiHandle("network:state", "NETWORK_INVALID", (_event, id: string) => {
    const profile = profileManager.get(id); if (!profile) throw Object.assign(new Error("PROFILE_NOT_FOUND"), { errorCode: "PROFILE_NOT_FOUND" });
    return profileNetwork.state(profile);
  });
  const verifyStartupSender = (event: Electron.IpcMainInvokeEvent): void => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error("Invalid startup IPC sender");
    }
  };
  handle("startup:get", (event) => {
    verifyStartupSender(event);
    const current = startupService!.get();
    const initialError = startupRegistrationError;
    startupRegistrationError = undefined;
    return initialError && !current.enabled ? { ...current, errorCode: current.errorCode ?? initialError } : current;
  });
  handle("startup:set", async (event, enabled: boolean) => {
    verifyStartupSender(event);
    startupRegistrationError = undefined;
    if (typeof enabled !== "boolean") return startupService!.set(enabled);
    if (startupService!.get().supported && !cachedSettings?.startupInitialized) {
      await updateAppSettings({ startupInitialized: true });
    }
    return startupService!.set(enabled);
  });
  handle("language:get", (event) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error("Invalid language IPC sender");
    }
    return languageService.get();
  });
  handle("language:set", (event, preference: UiLanguage) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error("Invalid language IPC sender");
    }
    return languageService.set(preference);
  });

  // Activity IPC
  handle("activity:recent", () => activityLog.recent());

  // Chromium bootstrap IPC
  handle("chromium:status", () => engineRegistry.get("cloakbrowser").getStatus());
  handle("chromium:retry", () => engineRegistry.get("cloakbrowser").ensure());
  uiHandle("engine:status", "ENGINE_STATUS_FAILED", (_event, engine: unknown) => {
    if (!isBrowserEngine(engine)) throw new Error("Invalid browser engine");
    return engineRegistry.getStatus(engine);
  });
  uiHandle("engine:download", "ENGINE_DOWNLOAD_FAILED", (_event, engine: unknown) => {
    if (!isBrowserEngine(engine)) throw new Error("Invalid browser engine");
    return engineRegistry.ensure(engine);
  });
  const kernelTransfers = new KernelTransferService(engineRegistry, engine => browserDriver.isEngineInUse(engine), engine => {
    if (engine === "cloakbrowser") engineUpdater.onOfflineInstalled();
  });
  kernelTransfers.on("status", payload => sendToRenderer("engine:transfer-status", payload));
  uiHandle("engine:transfer-status", "KERNEL_TRANSFER_FAILED", (event, engine: unknown) => {
    verifyStartupSender(event); if (!isBrowserEngine(engine)) throw new Error("Invalid browser engine");
    return kernelTransfers.status(engine);
  });
  uiHandle("engine:export", "KERNEL_TRANSFER_FAILED", async (event, engine: unknown) => {
    verifyStartupSender(event); if (!isBrowserEngine(engine)) throw new Error("Invalid browser engine");
    const result = await dialog.showSaveDialog(mainWindow!, { title: nativeText("kernel.exportTitle"),
      defaultPath: join(app.getPath("downloads"), `MultiZen-${engine}.mzkernel`),
      filters: [{ name: nativeText("kernel.package"), extensions: ["mzkernel"] }],
    });
    if (result.canceled || !result.filePath) return { cancelled: true };
    return kernelTransfers.export(engine, result.filePath);
  });
  uiHandle("engine:import", "KERNEL_TRANSFER_FAILED", async (event, engine: unknown) => {
    verifyStartupSender(event); if (!isBrowserEngine(engine)) throw new Error("Invalid browser engine");
    const result = await dialog.showOpenDialog(mainWindow!, { title: nativeText("kernel.importTitle"), properties: ["openFile"],
      filters: [{ name: nativeText("kernel.package"), extensions: ["mzkernel"] }],
    });
    if (result.canceled || !result.filePaths[0]) return { cancelled: true };
    return kernelTransfers.import(engine, result.filePaths[0], async manifest => {
      const answer = await dialog.showMessageBox(mainWindow!, { type: "warning", title: nativeText("kernel.confirmTitle"),
        message: `${manifest.engine === "cloakbrowser" ? "CloakBrowser" : "Camoufox"} ${manifest.version} · ${manifest.platform}/${manifest.arch}`,
        detail: nativeText("kernel.confirmDetail"), buttons: [nativeText("kernel.cancel"), nativeText("kernel.importButton")], defaultId: 0, cancelId: 0,
      });
      return answer.response === 1;
    });
  });

  // Linux sandbox IPC. `status` drives the Settings row (live-computed, hidden
  // off affected systems); `setup` runs the one-time secure setup on demand.
  const resolveEngineBinaryPath = (): string | null => {
    try {
      const b = engineRegistry.get("cloakbrowser");
      const kind = b.getStatus().kind;
      return kind === "ready" || kind === "dev-system" ? b.resolveBinaryPath() : null;
    } catch {
      return null;
    }
  };
  handle("sandbox:status", () => localizeSandboxStatus(linuxSandbox.getStatus(resolveEngineBinaryPath())));
  handle("sandbox:setup", async () => {
    try {
      const b = engineRegistry.get("cloakbrowser");
      await b.ensure();
      return localizeSandboxStatus(await linuxSandbox.setupFromSettings(b.resolveBinaryPath()));
    } catch (e) {
      // The engine must be downloaded before we can target its binary; surface
      // that as a status instead of rejecting the invoke (unhandled in renderer).
      console.warn("[multizen] sandbox:setup failed:", (e as Error).message);
      return {
        state: "needs-setup",
        reasonText: nativeText("sandbox.downloadFirst"),
        reasonCode: "downloadFirst",
      } satisfies SandboxStatus & { reasonCode: string };
    }
  });

  // Extensions IPC (per-profile)
  uiHandle("extensions:libraryList", "EXTENSION_INSTALL_FAILED", (_e, query?: ExtensionLibraryQuery) => extensionsService.libraryList(query));
  uiHandle("extensions:scanInstalled", "EXTENSION_INSTALL_FAILED", (_e, profileId: string) => extensionsService.scanInstalled(profileId));
  uiHandle("extensions:extract", "EXTENSION_INSTALL_FAILED", (_e, input: ExtensionExtractInput) => extensionsService.extract(input));
  uiHandle("extensions:importFile", "EXTENSION_INSTALL_FAILED", async (_e, options?: ExtensionImportOptions) => {
    const selected = await dialog.showOpenDialog(mainWindow!, { title: nativeText("extension.fileTitle"), properties: ["openFile"], filters: [{ name: nativeText("extension.filter"), extensions: ["crx", "zip", "xpi", "mzext"] }] });
    if (selected.canceled || !selected.filePaths[0]) return [];
    return extensionsService.importFile(selected.filePaths[0], options);
  });
  uiHandle("extensions:importFolder", "EXTENSION_INSTALL_FAILED", async (_e, options?: ExtensionImportOptions) => {
    const selected = await dialog.showOpenDialog(mainWindow!, { title: nativeText("extension.folderTitle"), properties: ["openDirectory"] });
    if (selected.canceled || !selected.filePaths[0]) return [];
    return extensionsService.importFile(selected.filePaths[0], options);
  });
  uiHandle("extensions:exportItems", "EXTENSION_INSTALL_FAILED", async (_e, input: ExtensionExportInput) => {
    if (!["zip", "xpi", "mzext"].includes(input?.format)) throw extensionError("EXT_ARCHIVE_UNSAFE");
    const selected = await dialog.showSaveDialog(mainWindow!, { title: nativeText("extension.exportTitle"), defaultPath: `extensions.${input.format}`, buttonLabel: nativeText("save"), filters: [{ name: nativeText("extension.filter"), extensions: [input.format] }] });
    if (selected.canceled || !selected.filePath) return null;
    return extensionsService.exportItems(input, selected.filePath);
  });
  uiHandle("extensions:previewApply", "EXTENSION_INSTALL_FAILED", (_e, artifactIds: string[], profileIds: string[]) => extensionsService.previewApply(artifactIds, profileIds));
  uiHandle("extensions:apply", "EXTENSION_INSTALL_FAILED", (_e, input: ExtensionApplyInput) => extensionsService.apply(input));
  uiHandle("extensions:jobStatus", "EXTENSION_INSTALL_FAILED", (_e, jobId: string) => extensionsService.jobStatus(jobId));
  uiHandle("extensions:listJobs", "EXTENSION_INSTALL_FAILED", (_e, query?: { profileId?: string }) => extensionsService.listJobs(query));
  uiHandle("extensions:cancelJob", "EXTENSION_INSTALL_FAILED", (_e, jobId: string) => extensionsService.cancelJob(jobId));
  uiHandle("extensions:revealOutput", "EXTENSION_INSTALL_FAILED", (_e, jobId: string) => {
    const job = extensionsService.jobStatus(jobId);
    if (!job || job.state !== "completed" || !job.outputPath || !existsSync(job.outputPath)) throw extensionError("EXT_EXPORT_NOT_FOUND");
    shell.showItemInFolder(job.outputPath);
  });
  uiHandle("extensions:runtimeStatus", "EXTENSION_INSTALL_FAILED", (_e, profileId: string) => extensionRuntime.status(profileId));
  uiHandle("extensions:unpinLibraryEntry", "EXTENSION_INSTALL_FAILED", (_e, artifactId: string) => extensionsService.unpinLibraryEntry(artifactId));
  uiHandle("extensions:prepareBindings", "EXTENSION_INSTALL_FAILED", (_e, artifactIds: string[], leaseId?: string) => extensionsService.prepareBindings(artifactIds, leaseId));
  uiHandle("extensions:renewDraft", "EXTENSION_INSTALL_FAILED", (_e, leaseId: string) => extensionsService.renewDraft(leaseId));
  uiHandle("extensions:releaseDraft", "EXTENSION_INSTALL_FAILED", (_e, leaseId: string) => extensionsService.releaseDraft(leaseId));
  handle("extensions:list", (_e, profileId: string) =>
    extensionsService.list(profileId),
  );
  uiHandle("extensions:addFromFile", "EXTENSION_INSTALL_FAILED", async (_e, profileId: string) => {
    const r = await dialog.showOpenDialog(mainWindow!, {
      title: nativeText("extension.fileTitle"),
      buttonLabel: nativeText("open"),
      properties: ["openFile"],
      filters: [{ name: nativeText("extension.filter"), extensions: ["crx", "zip"] }],
    });
    if (r.canceled || !r.filePaths[0]) return extensionsService.list(profileId);
    await extensionsService.installFromFile(profileId, r.filePaths[0]);
    return extensionsService.list(profileId);
  });
  uiHandle("extensions:addFromFolder", "EXTENSION_INSTALL_FAILED", async (_e, profileId: string) => {
    const r = await dialog.showOpenDialog(mainWindow!, {
      title: nativeText("extension.folderTitle"),
      buttonLabel: nativeText("open"),
      properties: ["openDirectory"],
    });
    if (r.canceled || !r.filePaths[0]) return extensionsService.list(profileId);
    await extensionsService.installFromFile(profileId, r.filePaths[0]);
    return extensionsService.list(profileId);
  });
  uiHandle("extensions:addFromWebStore", "EXTENSION_INSTALL_FAILED", async (_e, profileId: string, urlOrId: string) => {
    try {
      await extensionsService.installFromWebStore(profileId, urlOrId);
    } catch (e) {
      process.stderr.write(`[extensions] addFromWebStore FAILED: ${(e as Error).stack ?? (e as Error).message}\n`);
      throw e;
    }
    return extensionsService.list(profileId);
  });
  handle("extensions:remove", async (_e, profileId: string, extId: string) => {
    await extensionsService.remove(profileId, extId);
    return extensionsService.list(profileId);
  });
  handle(
    "extensions:toggle",
    (_e, profileId: string, extId: string, enabled: boolean) => {
      extensionsService.setEnabled(profileId, extId, enabled);
      return extensionsService.list(profileId);
    },
  );

  // Staging IPC (no profile id yet) — used by the create sheet to attach or
  // install extensions before the profile exists. `prepare*` unpack into the
  // shared store and return the single ref; the renderer holds the staged list
  // and passes it to profiles:create as `extensions`.
  // Shared staging helper: unpack a local source into the store, logging
  // failures like prepareFromWebStore does (the dialogs above call this).
  const prepareStaged = async (sourcePath: string): Promise<ExtensionConfig | null> => {
    try {
      return await extensionsService.prepareFromFile(sourcePath);
    } catch (e) {
      process.stderr.write(
        `[extensions] prepareFromFile FAILED: ${(e as Error).stack ?? (e as Error).message}\n`,
      );
      throw e;
    }
  };

  handle("extensions:storeEntries", () => extensionsService.storeEntries());
  // Real icon from an extension's own manifest, as a data URI (or null → the
  // renderer shows the generic glyph). Lets non-catalog extensions show their
  // actual icon. Shared entries resolve from the store; profile-scoped ones
  // need the owning profile's dataDir.
  handle(
    "extensions:icon",
    async (_e, ext: ExtensionConfig, profileId: string | null): Promise<string | null> => {
      const dataDir = profileId ? profileManager.get(profileId)?.dataDir : undefined;
      if (ext.scope !== "shared" && !dataDir) return null;
      const dir = resolveLoadDir(ext, dataDir ?? "", extensionStoreRoot);
      // Defense-in-depth: a crafted archive could carry a profile-scope ext.dir
      // that escapes the profile. Keep the resolved dir inside its expected root
      // before reading any file from it.
      const root = resolve(ext.scope === "shared" ? extensionStoreRoot : (dataDir ?? ""));
      const abs = resolve(dir);
      if (abs !== root && !abs.startsWith(root + sep)) return null;
      return readManifestIcon(abs);
    },
  );
  uiHandle("extensions:prepareFromWebStore", "EXTENSION_INSTALL_FAILED", async (_e, urlOrId: string) => {
    try {
      return await extensionsService.prepareFromWebStore(urlOrId);
    } catch (e) {
      process.stderr.write(
        `[extensions] prepareFromWebStore FAILED: ${(e as Error).stack ?? (e as Error).message}\n`,
      );
      throw e;
    }
  });
  uiHandle("extensions:prepareFromFile", "EXTENSION_INSTALL_FAILED", async () => {
    const r = await dialog.showOpenDialog(mainWindow!, {
      title: nativeText("extension.fileTitle"),
      buttonLabel: nativeText("open"),
      properties: ["openFile"],
      filters: [{ name: nativeText("extension.filter"), extensions: ["crx", "zip"] }],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    return prepareStaged(r.filePaths[0]);
  });
  uiHandle("extensions:prepareFromFolder", "EXTENSION_INSTALL_FAILED", async () => {
    const r = await dialog.showOpenDialog(mainWindow!, {
      title: nativeText("extension.folderTitle"),
      buttonLabel: nativeText("open"),
      properties: ["openDirectory"],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    return prepareStaged(r.filePaths[0]);
  });

  // App self-update IPC
  handle("update:status", () => updater.getStatus());
  handle("update:lastChecked", () => updater.getLastCheckedAt());
  handle("update:check", () => updater.checkForUpdates({ manual: true }));
  // Do not count the quit request itself as work that must drain before quit.
  ipcMain.handle("update:install", (event) => {
    verifyStartupSender(event);
    if (!lifecycle.isRunning || updater.getStatus().kind !== "ready") throw new Error("Update is not ready");
    return lifecycle.requestQuit("install-update");
  });
  handle("update:download", (_e, version: string) =>
    shell.openExternal(updater.downloadUrlFor(version)),
  );

  // Browser-engine update IPC (distinct from the app self-update above).
  handle("engine-update:status", () => engineUpdater.getStatus());
  handle("engine-update:check", () => engineUpdater.checkOnly());
  handle("engine-update:install", () => engineUpdater.updateNow());

  // Fingerprint generator IPC — called from create + edit forms when the
  // user hits Regen. Returns a fresh, internally-consistent preset.
  handle("fingerprint:generate", () => generateFingerprint());
  handle("fingerprint:devices", () => deviceCatalog());
  handle("fingerprint:locales", () => localeCatalog());
  handle("fingerprint:localeForCountry", (_e, cc: string) =>
    findLocaleIdByCountry(cc),
  );
  handle(
    "fingerprint:reconcile",
    (
      _e,
      current: Parameters<typeof reconcileFingerprint>[0],
      patch: Parameters<typeof reconcileFingerprint>[1],
    ) => {
      // reconcileFingerprint now throws on invalid input (the honest contract
      // for MCP). GUI patches are all catalog-sourced so this "can't happen"
      // in normal use, but the renderer calls this as `void reconcile(...)`,
      // so a throw would surface as an unhandled rejection and silently no-op
      // the edit. Degrade gracefully: on a reconcile rejection (e.g. a corrupt
      // or legacy persisted fingerprint) return `current` unchanged; rethrow
      // anything else.
      try {
        return reconcileFingerprint(current, patch);
      } catch (e) {
        if (e instanceof FingerprintReconcileError) {
          console.warn("[multizen] fingerprint reconcile rejected:", e.message);
          return current;
        }
        throw e;
      }
    },
  );

  // Proxy geo-IP probe — verifies that the profile's locale + timezone are
  // coherent with the proxy IP's country. Detection vendors flag mismatches
  // like "Accept-Language: ru-RU + IP in US" as suspicious.
  handle(
    "proxy:detectGeo",
    async (
      _e,
      proxy: ProxyConfig,
      profileId?: string,
    ): Promise<{ ok: true; geo: ProxyGeoResult } | ({ ok: false; error: string } & UiErrorDetails)> => {
      try {
        // Legacy form calls are draft tests. Never commit their results onto a
        // saved profile, even when the old caller supplied a profileId.
        const { geo } = await profileNetwork.testDraft(undefined, proxy);
        return { ok: true, geo };
      } catch (e) {
        return { ok: false, error: (e as Error).message, errorCode: (e as { errorCode?: string }).errorCode ?? "PROXY_TEST_FAILED" };
      }
    },
  );

  // Profile import / export
  handle(
    "profiles:export",
    async (_e, id: string, passphrase: string): Promise<{ ok: true; path: string } | ({ ok: false; reason: string } & UiErrorDetails)> => {
      const profile = profileManager.get(id);
      if (!profile) return { ok: false, reason: "not_found", errorCode: "PROFILE_NOT_FOUND" };
      const result = await dialog.showSaveDialog(mainWindow ?? undefined!, {
        title: nativeText("archive.export"),
        buttonLabel: nativeText("save"),
        defaultPath: `${profile.name.replace(/[^a-z0-9-_]+/gi, "_")}.mzar`,
        filters: [{ name: nativeText("archive.filter"), extensions: ["mzar"] }],
      });
      if (result.canceled || !result.filePath) return { ok: false, reason: "cancelled" };
      let releaseBrowser: (() => void) | undefined, releaseData: (() => void) | undefined, releaseArtifacts: (() => void) | undefined;
      try {
        releaseBrowser = browserDriver.reserveStoppedProfile(id);
        releaseData = profileManager.reserveProfileData(id);
        const snapshot = profileManager.get(id); if (!snapshot) throw extensionError("PROFILE_NOT_FOUND");
        const ids = [...new Set((snapshot.extensions ?? []).flatMap(e => e.artifactId ? [e.artifactId] : []))];
        releaseArtifacts = extensionsService.retainArtifacts(ids, `archive:${id}:${Date.now()}`, "job");
        const extensionArtifacts = await Promise.all(ids.map(async artifactId => {
          await extensionsService.verifyArtifact(artifactId);
          const artifact = extensionsService.getArtifact(artifactId); if (!artifact) throw extensionError("EXT_ARTIFACT_MISSING");
          return { artifact, dir: dirname(extensionsService.artifactPath(artifactId)) };
        }));
        const extensions = (snapshot.extensions ?? []).filter(e => e.scope === "shared" && !e.artifactId).map(e => ({ id: e.id, version: e.version, dir: storeEntryDir(extensionStoreRoot, e.id, e.version) }));
        const instanceId=networkInstanceId(snapshot.network);const instance=instanceId?profileManager.xrayInstances.get(instanceId):undefined;
        await exportProfile(snapshot, passphrase, result.filePath, { extensions, extensionArtifacts, proxies: profileManager.proxies.archive(networkProxyIds(snapshot.network)),xray:instance?{instances:[{...instance,enabled:false}],nodes:[profileManager.proxies.vless.resolve(instance.proxyId)]}:undefined });
        return { ok: true, path: result.filePath };
      } catch (e) {
        return { ok: false, reason: e instanceof Error ? e.message : String(e), errorCode: "ARCHIVE_EXPORT_FAILED" };
      } finally { releaseArtifacts?.(); releaseData?.(); releaseBrowser?.(); }
    },
  );

  handle(
    "profiles:import",
    async (_e, passphrase: string): Promise<{ ok: true; id: string } | ({ ok: false; reason: string } & UiErrorDetails)> => {
      const result = await dialog.showOpenDialog(mainWindow ?? undefined!, {
        title: nativeText("archive.import"),
        buttonLabel: nativeText("open"),
        filters: [{ name: nativeText("archive.filter"), extensions: ["mzar"] }],
        properties: ["openFile"],
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { ok: false, reason: "cancelled" };
      }
      const archivePath = result.filePaths[0];
      if (!archivePath) return { ok: false, reason: "cancelled" };
      let importedDirectory: string | undefined, importedId: string | undefined;
      try {
        return await extensionsService.withStoreCommit(async () => {
        // Restore the full user-data-dir to disk. If the archive's id already
        // exists here, importProfile mints a fresh id + dataDir so it never
        // overwrites the existing profile. The returned Profile carries every
        // field (extensions, icon, startUrl, searchProvider, fingerprint,
        // proxy) and its dataDir points at the restored files.
        const restored = await importProfile(archivePath, passphrase, join(dataRoot, "profiles"), {
          idTaken: (id) => Boolean(profileManager.get(id)),
          // Restore bundled (v2) extensions into the shared store so they work
          // on this machine without the user re-adding them.
          extensionStoreRoot,
          validateExtensionArtifact: (artifact, stagedRoot) => extensionsService.validateArtifactDirectory(artifact, stagedRoot),
        });
        importedDirectory = restored.dataDir; importedId = restored.id;
        // If the archive recorded an engine this build can't run (a legacy
        // "cft" export, or a newer engine), clear it so the profile resolves to
        // the app default at launch instead of handing the registry an unknown
        // engine. Tell the user rather than silently changing their setup.
        const recordedEngine: unknown = restored.engine;
        if (recordedEngine !== undefined && !isBrowserEngine(recordedEngine)) {
          restored.engine = undefined;
          void dialog.showMessageBox(mainWindow ?? undefined!, {
            type: "info",
            message: nativeText("archive.engineUnavailable"),
            buttons: [nativeText("ok")],
            detail: nativeText("archive.engineFallback", { engine: String(recordedEngine) }),
          });
        }
        // Insert the row verbatim so the DB entry points at the restored files
        // (the old create()-based path minted a new id/dataDir and orphaned the
        // cookies/logins that were just restored).
        const inserted = restored.proxyArchive
          ? profileManager.insertImportedNetwork(restored, restored.proxyArchive,restored.xrayArchive, { extensionArtifacts: restored.extensionArtifacts })
          : profileManager.insertImported(restored, { extensionArtifacts: restored.extensionArtifacts });
        return { ok: true, id: inserted.id };
        });
      } catch (e) {
        // importProfile publishes a fresh directory; DB registration may still fail.
        // Only clean this import's verified direct child if no profile owns it.
        if (importedDirectory && importedId && !profileManager.get(importedId)) {
          const parent = resolve(dataRoot, "profiles"), candidate = resolve(importedDirectory);
          if (dirname(candidate) === parent && candidate === resolve(parent, importedId)) {
            const info = await lstat(candidate).catch(() => undefined);
            if (info?.isDirectory() && !info.isSymbolicLink()) await rm(candidate, { recursive: true, force: true }).catch(() => {});
          }
        }
        return { ok: false, reason: (e as Error).message, errorCode: archiveErrorCode(e) };
      }
    },
  );

  // System info
  handle("system:info", () => ({
    mcpHttpUrl: httpTransport ? `http://127.0.0.1:${cachedSettings?.mcpHttpPort}` : null,
    // Bearer token an MCP client must send as `Authorization: Bearer <token>`.
    // Surfaced so the in-app panel can show a ready-to-paste client config.
    mcpAuthToken: httpTransport ? mcpAuthToken : null,
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
  }));

  initialized = true;
  if (lifecycle.isRunning) createWindow();

  app.on("activate", () => {
    showMainWindow();
  });
}).catch((e: unknown) => {
  // A failure anywhere in the async startup would otherwise reject SILENTLY:
  // createWindow() is the last step, so the dock icon appears but no window and
  // no error ever shows. The known trigger is the native better-sqlite3 binding
  // failing to load when a wrong-arch .node ships (an arm64 binary in the x64
  // build → crashes on Intel Macs). Surface it as a visible dialog and quit
  // cleanly instead of a mystery no-window.
  const detail = e instanceof Error ? (e.stack ?? e.message) : String(e);
  process.stderr.write(`[multizen] fatal startup error:\n${detail}\n`);
  if (!cachedSettings) {
    let systemLocale = "en";
    try { systemLocale = app.getLocale(); } catch { /* early startup fallback */ }
    setMainLanguage(resolveLanguage("system", systemLocale));
  }
  dialog.showErrorBox(nativeText("startup.title"), nativeText("startup.detail", {
    message: e instanceof Error ? e.message : String(e),
  }));
  app.quit();
}) : null;

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") requestQuit();
});

/**
 * Probe geo for every profile that has a proxy but no cached country code
 * yet. Each probe takes ~1-3s; we run them sequentially so we don't hammer
 * the same upstream proxy with parallel requests, and emit a renderer
 * event after each one so the flag chip updates as soon as the result
 * lands. Failures are non-fatal — the next launch will re-probe.
 */
async function backfillProxyCountries(): Promise<void> {
  if (!profileManager) return;
  const profiles = profileManager.list();
  for (const summary of profiles) {
    if (!lifecycle.isRunning) break;
    if ((!summary.proxy && !summary.network) || summary.proxyCountry || summary.network?.mode === "direct") continue;
    try {
      const { geo, stale } = await profileNetwork.testSaved(summary.id);
      if (!stale && geo.country && lifecycle.isRunning) {
        // Nudge the renderer so it refetches the list and re-renders flags.
        sendToRenderer("profiles:proxy-country-updated", {
          id: summary.id,
          country: geo.country.toLowerCase(),
        });
      }
    } catch {
      // Proxy down / probe service rate-limited — skip silently.
    }
  }
}

app.on("before-quit", (e) => {
  if (!ownsInstance || lifecycle.canQuit) return;
  e.preventDefault();
  requestQuit();
});
