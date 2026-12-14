import { contextBridge, ipcRenderer } from "electron";
import type { AppProxyTestResult } from "../shared/appNetwork";
import type {
  CreateProfileInput,
  ProfileId,
  ProfileSummary,
  Profile,
  UpdateProfileInput,
  LaunchedProfile,
  FingerprintConfig,
} from "@multizen/types";
import type { ActivityEvent } from "@multizen/mcp-server";
import type { AppSettings } from "@multizen/settings-store";
import type { LanguageSnapshot, UiLanguage, UiErrorDetails, UiErrorEnvelope } from "../shared/i18n/types";
import { UI_ERROR_MESSAGE_PREFIX } from "../shared/i18n/types";
import type {VlessInput,VlessSummary,XrayInstance,XrayState,XrayCapabilities,XrayPreflightResult} from "@multizen/types";
import type { CatalogProxyInput, CatalogProxySummary, ProxyUsage, ProfileNetwork, NetworkRouteSummary, ProfileNetworkState } from "@multizen/types";
import type { StartupStatus } from "../shared/startup";
import type { AutomationProfileStatus, JevUiStatus, RuleEditorMethod, RuleEditorResult,
  GetAutomationReportInput, AutomationListTasksInput, AutomationTraceInput, AutomationReport, AutomationReportTasks, AutomationReportTrace } from "../shared/automation";
import type {
  BrowserEngine,
  ChromiumStatus,
  DeviceFamily,
  EngineUpdateStatus,
  ExtensionConfig,
  ExtensionManagementApi,
  ExtensionJob,
  ProxyConfig,
  SandboxStatus,
  UpdateStatus,
} from "@multizen/types";

/** Payload for the `extensions:installed` push (companion "Add to MultiZen"). */
export type ExtensionInstalledEvent =
  | { ok: true; profileId: string; extension: ExtensionConfig }
  | ({ ok: false; profileId: string; error: string } & UiErrorDetails);

export interface ProxyGeoResult {
  country: string;
  countryName: string;
  timezone: string;
  city: string;
  ip: string;
  /** Round-trip time (ms) of the test request through the proxy. */
  latencyMs?: number;
}

/** Mirror of the catalog types from @multizen/profile-manager. */
export interface DeviceCatalogEntry {
  family: DeviceFamily;
  label: string;
  screens: ReadonlyArray<{ width: number; height: number; label: string }>;
}
export interface LocaleCatalogEntry {
  id: string;
  label: string;
  locale: string;
  country: string;
  timezones: ReadonlyArray<string>;
}
export interface FingerprintReconcilePatch {
  device?: DeviceFamily;
  localeId?: string;
  screen?: { width: number; height: number };
  timezone?: string;
  timezonePolicy?: "fixed" | "proxy";
  hardwareConcurrency?: number;
  deviceMemory?: number;
}

interface SystemInfo {
  mcpHttpUrl: string | null;
  appVersion: string;
  platform: NodeJS.Platform;
  arch: string;
}

export type RunningStateChange =
  | { kind: "launched"; profileId: ProfileId }
  | { kind: "closed"; profileId: ProfileId; reason: "user-close" | "external-exit" };

async function invokeUi<T>(channel: string, ...args: unknown[]): Promise<T> {
  const result: unknown = await ipcRenderer.invoke(channel, ...args);
  if (result && typeof result === "object" && "__multizenUiError" in result && result.__multizenUiError === true) {
    const failure = result as UiErrorEnvelope;
    // contextBridge recreates rejected Error values and can drop custom fields.
    // Only machine metadata crosses via message; raw diagnostic text may
    // contain paths or credentials and must not be included in this marker.
    const details: UiErrorDetails = { errorCode: failure.errorCode, params: failure.params };
    throw Object.assign(new Error(UI_ERROR_MESSAGE_PREFIX + JSON.stringify(details)), details);
  }
  return result as T;
}

const api = {
  automation: {
    profileGet: (id: string): Promise<AutomationProfileStatus> => invokeUi("automation:profile:get", id),
    profileSet: (id: string, revision: number, enabled: boolean): Promise<AutomationProfileStatus> => invokeUi("automation:profile:set", id, revision, enabled),
    jobs: (): Promise<unknown[]> => invokeUi("automation:jobs:list"),
    cancel: (profileId: string, jobId: string): Promise<unknown> => invokeUi("automation:jobs:cancel", profileId, jobId),
    getReport: (input: GetAutomationReportInput): Promise<AutomationReport> => invokeUi("automation:reports:get", input),
    listTasks: (input: AutomationListTasksInput = {}): Promise<AutomationReportTasks> => invokeUi("automation:reports:list", input),
    trace: (input: AutomationTraceInput): Promise<AutomationReportTrace> => invokeUi("automation:reports:trace", input),
  },
  jev: {
    status: (): Promise<JevUiStatus> => invokeUi("jev:status"),
    saveKey: (value: string): Promise<JevUiStatus> => invokeUi("jev:credential:save", value),
    deleteKey: (): Promise<JevUiStatus> => invokeUi("jev:credential:delete"),
    test: (): Promise<JevUiStatus> => invokeUi("jev:test"),
    rulesOpen: (method: RuleEditorMethod): Promise<RuleEditorResult> => invokeUi("jev:rules:open", method),
    rulesReveal: (): Promise<{ status: "revealed" | "failed"; message: string }> => invokeUi("jev:rules:reveal"),
    rulesReload: (): Promise<JevUiStatus> => invokeUi("jev:rules:reload"),
    onChanged: (callback: () => void): (() => void) => {
      const listener = () => callback(); ipcRenderer.on("automation:changed", listener);
      return () => ipcRenderer.off("automation:changed", listener);
    },
  },
  startup: {
    get: (): Promise<StartupStatus> => ipcRenderer.invoke("startup:get"),
    set: (enabled: boolean): Promise<StartupStatus> => ipcRenderer.invoke("startup:set", enabled),
  },
  language: {
    get: (): Promise<LanguageSnapshot> => ipcRenderer.invoke("language:get"),
    set: (preference: UiLanguage): Promise<LanguageSnapshot> => ipcRenderer.invoke("language:set", preference),
    onChanged: (cb: (snapshot: LanguageSnapshot) => void): (() => void) => {
      const listener = (_: unknown, snapshot: LanguageSnapshot): void => cb(snapshot);
      ipcRenderer.on("language:changed", listener);
      return () => ipcRenderer.off("language:changed", listener);
    },
  },
  profiles: {
    createIdentityCopy: (id: string, name: string): Promise<Profile> => invokeUi("profiles:createIdentityCopy", id, name),
    searchState: (id: ProfileId): Promise<import("@multizen/types").ProfileSearchStatus> => invokeUi("profiles:searchState", id),
    onSearchChanged: (cb: (profileId: ProfileId) => void): (() => void) => {
      const listener = (_: unknown, change: { profileId: ProfileId }): void => cb(change.profileId);
      ipcRenderer.on("profiles:search-changed", listener);
      return () => ipcRenderer.off("profiles:search-changed", listener);
    },
    list: (): Promise<ProfileSummary[]> => ipcRenderer.invoke("profiles:list"),
    get: (id: ProfileId): Promise<Profile | null> => ipcRenderer.invoke("profiles:get", id),
    create: (input: CreateProfileInput, automation?: { jevEnabled: boolean }): Promise<Profile> =>
      invokeUi("profiles:create", input, automation),
    update: (id: ProfileId, patch: UpdateProfileInput, expectedFingerprintRevision?: number): Promise<Profile> =>
      invokeUi("profiles:update", id, patch, expectedFingerprintRevision),
    delete: (id: ProfileId): Promise<void> => ipcRenderer.invoke("profiles:delete", id),
    launch: (id: ProfileId): Promise<LaunchedProfile> =>
      invokeUi("profiles:launch", id),
    close: (id: ProfileId): Promise<void> => ipcRenderer.invoke("profiles:close", id),
    exportArchive: (
      id: ProfileId,
      passphrase: string,
    ): Promise<{ ok: true; path: string } | ({ ok: false; reason: string } & UiErrorDetails)> =>
      ipcRenderer.invoke("profiles:export", id, passphrase),
    importArchive: (
      passphrase: string,
    ): Promise<{ ok: true; id: ProfileId } | ({ ok: false; reason: string } & UiErrorDetails)> =>
      ipcRenderer.invoke("profiles:import", passphrase),
    onRunningChanged: (cb: (change: RunningStateChange) => void): (() => void) => {
      const listener = (_: unknown, change: RunningStateChange): void => cb(change);
      ipcRenderer.on("profiles:running-changed", listener);
      return () => ipcRenderer.off("profiles:running-changed", listener);
    },
    onProxyCountryUpdated: (
      cb: (update: { id: string; country: string }) => void,
    ): (() => void) => {
      const listener = (
        _: unknown,
        update: { id: string; country: string },
      ): void => cb(update);
      ipcRenderer.on("profiles:proxy-country-updated", listener);
      return () => ipcRenderer.off("profiles:proxy-country-updated", listener);
    },
  },
  settings: {
    testProxy: (): Promise<AppProxyTestResult> => invokeUi("settings:testProxy"),
    get: (): Promise<AppSettings> => ipcRenderer.invoke("settings:get"),
    update: (patch: Partial<AppSettings>): Promise<AppSettings> =>
      invokeUi("settings:update", patch),
  },
  xray: {
    capabilities:():Promise<XrayCapabilities>=>invokeUi("xray:capabilities"),
    testNode:(input:VlessInput,id?:string):Promise<{geo:ProxyGeoResult}>=>invokeUi("xray:testNode",input,id),
    onChanged:(callback:()=>void):(()=>void)=>{const listener=()=>callback();ipcRenderer.on("xray:changed",listener);return()=>ipcRenderer.off("xray:changed",listener);},
    nodes:():Promise<VlessSummary[]>=>invokeUi("xray:nodes"),
    parse:(uri:string):Promise<VlessInput>=>invokeUi("xray:parse",uri),
    saveNode:(input:VlessInput,id?:string,revision?:number):Promise<VlessSummary>=>invokeUi("xray:saveNode",input,id,revision),
    deleteNode:(id:string,revision:number):Promise<void>=>invokeUi("xray:deleteNode",id,revision),
    list:():Promise<Array<XrayState&{references:{id:string;name:string}[]}>>=>invokeUi("xray:list"),
    create:(name:string,proxyId:string):Promise<XrayInstance>=>invokeUi("xray:create",name,proxyId),
    createConfigured:(input:VlessInput,independent=false):Promise<import("@multizen/types").XrayCreateResult>=>invokeUi("xray:createConfigured",input,independent),
    delete:(id:string):Promise<void>=>invokeUi("xray:delete",id),
    action:(id:string,action:"enable"|"disable"|"restart"):Promise<void>=>invokeUi("xray:action",id,action),
    preflight:():Promise<XrayPreflightResult>=>invokeUi("xray:preflight"),
    test:(id:string):Promise<{geo:ProxyGeoResult}>=>invokeUi("xray:test",id),
  },
  network: {
    diagnose: (request: import("@multizen/types").DiagnosticRequest): Promise<import("@multizen/types").NetworkDiagnosticReport> => invokeUi("network:diagnose", request),
    list: (): Promise<Array<CatalogProxySummary & { usage: ProxyUsage[] }>> => invokeUi("network:list"),
    create: (input: CatalogProxyInput): Promise<CatalogProxySummary> => invokeUi("network:create", input),
    update: (id: string, revision: number, input: CatalogProxyInput): Promise<CatalogProxySummary> => invokeUi("network:update", id, revision, input),
    delete: (id: string, revision: number): Promise<void> => invokeUi("network:delete", id, revision),
    adoptProfile: (id: string, name: string): Promise<Profile> => invokeUi("network:adoptProfile", id, name),
    adoptApplication: (name: string): Promise<AppSettings> => invokeUi("network:adoptApplication", name),
    testEndpoint: (input: CatalogProxyInput, id?: string): Promise<{ geo: ProxyGeoResult }> => invokeUi("network:testEndpoint", input, id),
    testCatalog: (id: string): Promise<{ geo: ProxyGeoResult; revision: number; stale: boolean }> => invokeUi("network:testCatalog", id),
    preview: (network?: ProfileNetwork): Promise<NetworkRouteSummary> => invokeUi("network:preview", network),
    testDraft: (network?: ProfileNetwork): Promise<{ route: NetworkRouteSummary; geo: ProxyGeoResult }> => invokeUi("network:testDraft", network),
    testSaved: (id: string): Promise<{ route: NetworkRouteSummary; geo: ProxyGeoResult; stale: boolean }> => invokeUi("network:testSaved", id),
    testRunning: (id: string): Promise<{ route: NetworkRouteSummary; geo: ProxyGeoResult }> => invokeUi("network:testRunning", id),
    state: (id: string): Promise<ProfileNetworkState> => invokeUi("network:state", id),
    onChanged: (callback: () => void): (() => void) => {
      const listener = (): void => callback(); ipcRenderer.on("network:changed", listener);
      return () => ipcRenderer.off("network:changed", listener);
    },
  },
  activity: {
    recent: (): Promise<ActivityEvent[]> => ipcRenderer.invoke("activity:recent"),
    onEvent: (cb: (e: ActivityEvent) => void): (() => void) => {
      const listener = (_: unknown, e: ActivityEvent): void => cb(e);
      ipcRenderer.on("activity:event", listener);
      return () => ipcRenderer.off("activity:event", listener);
    },
  },
  system: {
    info: (): Promise<SystemInfo> => ipcRenderer.invoke("system:info"),
  },
  chromium: {
    status: (): Promise<ChromiumStatus> => ipcRenderer.invoke("chromium:status"),
    retry: (): Promise<ChromiumStatus> => ipcRenderer.invoke("chromium:retry"),
    onStatus: (cb: (status: ChromiumStatus) => void): (() => void) => {
      const listener = (_: unknown, status: ChromiumStatus): void => cb(status);
      ipcRenderer.on("chromium:status", listener);
      return () => ipcRenderer.off("chromium:status", listener);
    },
  },
  sandbox: {
    /** Live Linux sandbox status for the Settings row (hidden off affected
     *  systems). */
    status: (): Promise<SandboxStatus> => ipcRenderer.invoke("sandbox:status"),
    /** Run the one-time secure setup (pkexec); resolves to the new status. */
    setup: (): Promise<SandboxStatus> => ipcRenderer.invoke("sandbox:setup"),
  },
  engine: {
    exportPackage: (engine: BrowserEngine): Promise<import("@multizen/types").KernelTransferResult> => invokeUi("engine:export", engine),
    importPackage: (engine: BrowserEngine): Promise<import("@multizen/types").KernelTransferResult> => invokeUi("engine:import", engine),
    transferStatus: (engine: BrowserEngine): Promise<import("@multizen/types").KernelTransferStatus> => invokeUi("engine:transfer-status", engine),
    onTransferStatus: (cb: (payload: { engine: BrowserEngine; status: import("@multizen/types").KernelTransferStatus }) => void): (() => void) => {
      const listener = (_event: unknown, payload: { engine: BrowserEngine; status: import("@multizen/types").KernelTransferStatus }): void => cb(payload);
      ipcRenderer.on("engine:transfer-status", listener);
      return () => ipcRenderer.off("engine:transfer-status", listener);
    },
    status: (engine: BrowserEngine): Promise<ChromiumStatus> => invokeUi("engine:status", engine),
    download: (engine: BrowserEngine): Promise<ChromiumStatus> => invokeUi("engine:download", engine),
    /** Per-engine download/verify status stream — drives the on-demand engine
     *  download banner (currently Camoufox). */
    onDownloadStatus: (
      cb: (payload: { engine: BrowserEngine; status: ChromiumStatus }) => void,
    ): (() => void) => {
      const listener = (
        _: unknown,
        payload: { engine: BrowserEngine; status: ChromiumStatus },
      ): void => cb(payload);
      ipcRenderer.on("engine:status", listener);
      return () => ipcRenderer.off("engine:status", listener);
    },
  },
  extensions: {
    libraryList: (...args: Parameters<ExtensionManagementApi["libraryList"]>): ReturnType<ExtensionManagementApi["libraryList"]> => invokeUi("extensions:libraryList", ...args),
    scanInstalled: (...args: Parameters<ExtensionManagementApi["scanInstalled"]>): ReturnType<ExtensionManagementApi["scanInstalled"]> => invokeUi("extensions:scanInstalled", ...args),
    extract: (...args: Parameters<ExtensionManagementApi["extract"]>): ReturnType<ExtensionManagementApi["extract"]> => invokeUi("extensions:extract", ...args),
    importFile: (...args: Parameters<ExtensionManagementApi["importFile"]>): ReturnType<ExtensionManagementApi["importFile"]> => invokeUi("extensions:importFile", ...args),
    importFolder: (...args: Parameters<ExtensionManagementApi["importFolder"]>): ReturnType<ExtensionManagementApi["importFolder"]> => invokeUi("extensions:importFolder", ...args),
    exportItems: (...args: Parameters<ExtensionManagementApi["exportItems"]>): ReturnType<ExtensionManagementApi["exportItems"]> => invokeUi("extensions:exportItems", ...args),
    previewApply: (...args: Parameters<ExtensionManagementApi["previewApply"]>): ReturnType<ExtensionManagementApi["previewApply"]> => invokeUi("extensions:previewApply", ...args),
    apply: (...args: Parameters<ExtensionManagementApi["apply"]>): ReturnType<ExtensionManagementApi["apply"]> => invokeUi("extensions:apply", ...args),
    jobStatus: (...args: Parameters<ExtensionManagementApi["jobStatus"]>): ReturnType<ExtensionManagementApi["jobStatus"]> => invokeUi("extensions:jobStatus", ...args),
    listJobs: (...args: Parameters<ExtensionManagementApi["listJobs"]>): ReturnType<ExtensionManagementApi["listJobs"]> => invokeUi("extensions:listJobs", ...args),
    cancelJob: (...args: Parameters<ExtensionManagementApi["cancelJob"]>): ReturnType<ExtensionManagementApi["cancelJob"]> => invokeUi("extensions:cancelJob", ...args),
    revealOutput: (...args: Parameters<ExtensionManagementApi["revealOutput"]>): ReturnType<ExtensionManagementApi["revealOutput"]> => invokeUi("extensions:revealOutput", ...args),
    runtimeStatus: (...args: Parameters<ExtensionManagementApi["runtimeStatus"]>): ReturnType<ExtensionManagementApi["runtimeStatus"]> => invokeUi("extensions:runtimeStatus", ...args),
    unpinLibraryEntry: (...args: Parameters<ExtensionManagementApi["unpinLibraryEntry"]>): ReturnType<ExtensionManagementApi["unpinLibraryEntry"]> => invokeUi("extensions:unpinLibraryEntry", ...args),
    prepareBindings: (...args: Parameters<ExtensionManagementApi["prepareBindings"]>): ReturnType<ExtensionManagementApi["prepareBindings"]> => invokeUi("extensions:prepareBindings", ...args),
    releaseDraft: (...args: Parameters<ExtensionManagementApi["releaseDraft"]>): ReturnType<ExtensionManagementApi["releaseDraft"]> => invokeUi("extensions:releaseDraft", ...args),
    renewDraft: (...args: Parameters<ExtensionManagementApi["renewDraft"]>): ReturnType<ExtensionManagementApi["renewDraft"]> => invokeUi("extensions:renewDraft", ...args),
    onJobChanged: (callback: (job: ExtensionJob) => void): (() => void) => {
      const listener = (_: unknown, job: ExtensionJob): void => callback(job);
      ipcRenderer.on("extensions:jobChanged", listener);
      return () => ipcRenderer.off("extensions:jobChanged", listener);
    },
    onRuntimeChanged: (...args: Parameters<ExtensionManagementApi["onRuntimeChanged"]>): ReturnType<ExtensionManagementApi["onRuntimeChanged"]> => {
      const listener = (_: unknown, report: Parameters<typeof args[0]>[0]): void => args[0](report);
      ipcRenderer.on("extensions:runtimeChanged", listener);
      return () => ipcRenderer.off("extensions:runtimeChanged", listener);
    },
    list: (profileId: string): Promise<ExtensionConfig[]> =>
      ipcRenderer.invoke("extensions:list", profileId),
    addFromFile: (profileId: string): Promise<ExtensionConfig[]> =>
      invokeUi("extensions:addFromFile", profileId),
    addFromFolder: (profileId: string): Promise<ExtensionConfig[]> =>
      invokeUi("extensions:addFromFolder", profileId),
    addFromWebStore: (profileId: string, urlOrId: string): Promise<ExtensionConfig[]> =>
      invokeUi("extensions:addFromWebStore", profileId, urlOrId),
    remove: (profileId: string, extId: string): Promise<ExtensionConfig[]> =>
      ipcRenderer.invoke("extensions:remove", profileId, extId),
    toggle: (profileId: string, extId: string, enabled: boolean): Promise<ExtensionConfig[]> =>
      ipcRenderer.invoke("extensions:toggle", profileId, extId, enabled),
    // Staging (create sheet, no profile id yet).
    storeEntries: (): Promise<ExtensionConfig[]> =>
      ipcRenderer.invoke("extensions:storeEntries"),
    prepareFromWebStore: (urlOrId: string): Promise<ExtensionConfig> =>
      invokeUi("extensions:prepareFromWebStore", urlOrId),
    prepareFromFile: (): Promise<ExtensionConfig | null> =>
      invokeUi("extensions:prepareFromFile"),
    prepareFromFolder: (): Promise<ExtensionConfig | null> =>
      invokeUi("extensions:prepareFromFolder"),
    /** Real icon from the extension's manifest, as a data URI (or null). */
    icon: (ext: ExtensionConfig, profileId: string | null): Promise<string | null> =>
      ipcRenderer.invoke("extensions:icon", ext, profileId),
    onInstalled: (cb: (e: ExtensionInstalledEvent) => void): (() => void) => {
      const listener = (_: unknown, e: ExtensionInstalledEvent): void => cb(e);
      ipcRenderer.on("extensions:installed", listener);
      return () => ipcRenderer.off("extensions:installed", listener);
    },
  },
  update: {
    status: (): Promise<UpdateStatus> => ipcRenderer.invoke("update:status"),
    lastChecked: (): Promise<number> => ipcRenderer.invoke("update:lastChecked"),
    check: (): Promise<UpdateStatus> => ipcRenderer.invoke("update:check"),
    install: (): Promise<void> => ipcRenderer.invoke("update:install"),
    download: (version: string): Promise<void> =>
      ipcRenderer.invoke("update:download", version),
    onStatus: (cb: (status: UpdateStatus) => void): (() => void) => {
      const listener = (_: unknown, status: UpdateStatus): void => cb(status);
      ipcRenderer.on("update:status", listener);
      return () => ipcRenderer.off("update:status", listener);
    },
  },
  engineUpdate: {
    status: (): Promise<EngineUpdateStatus> => ipcRenderer.invoke("engine-update:status"),
    check: (): Promise<EngineUpdateStatus> => ipcRenderer.invoke("engine-update:check"),
    install: (): Promise<EngineUpdateStatus> => ipcRenderer.invoke("engine-update:install"),
    onStatus: (cb: (status: EngineUpdateStatus) => void): (() => void) => {
      const listener = (_: unknown, status: EngineUpdateStatus): void => cb(status);
      ipcRenderer.on("engine-update:status", listener);
      return () => ipcRenderer.off("engine-update:status", listener);
    },
  },
  fingerprint: {
    revisions: (id: string): Promise<Array<{ revision: number; createdAt: string; reason: string }>> => invokeUi("fingerprint:revisions", id),
    restore: (id: string, revision: number, expectedRevision?: number): Promise<Profile> => invokeUi("fingerprint:restore", id, revision, expectedRevision),
    generate: (engine?: BrowserEngine): Promise<FingerprintConfig> =>
      ipcRenderer.invoke("fingerprint:generate", engine),
    devices: (): Promise<ReadonlyArray<DeviceCatalogEntry>> =>
      ipcRenderer.invoke("fingerprint:devices"),
    locales: (): Promise<ReadonlyArray<LocaleCatalogEntry>> =>
      ipcRenderer.invoke("fingerprint:locales"),
    reconcile: (
      current: FingerprintConfig,
      patch: FingerprintReconcilePatch,
    ): Promise<FingerprintConfig> =>
      ipcRenderer.invoke("fingerprint:reconcile", current, patch),
    localeForCountry: (cc: string): Promise<string | null> =>
      ipcRenderer.invoke("fingerprint:localeForCountry", cc),
  },
  proxy: {
    detectGeo: (
      proxy: ProxyConfig,
      profileId?: string,
    ): Promise<{ ok: true; geo: ProxyGeoResult } | ({ ok: false; error: string } & UiErrorDetails)> =>
      ipcRenderer.invoke("proxy:detectGeo", proxy, profileId),
  },
};

contextBridge.exposeInMainWorld("multizen", api);

export type MultizenApi = typeof api;
