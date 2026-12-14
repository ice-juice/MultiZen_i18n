import type { AppProxyTestResult } from "../../shared/appNetwork";
import type {
  CatalogProxyInput, CatalogProxySummary, ProxyUsage, ProfileNetwork, NetworkRouteSummary, ProfileNetworkState,
  CreateProfileInput,
  ProfileId,
  ProfileSummary,
  Profile,
  ProxyConfig,
  FingerprintConfig,
  UpdateProfileInput,
  LaunchedProfile,
  ChromiumStatus,
  DeviceFamily,
  UpdateStatus,
  EngineUpdateStatus,
  ExtensionConfig,
  ExtensionManagementApi,
  BrowserEngine,
  SandboxStatus,
} from "@multizen/types";

/** Payload for the `extensions:installed` push (companion "Add to MultiZen"). */
export type ExtensionInstalledEvent =
  | { ok: true; profileId: string; extension: ExtensionConfig }
  | ({ ok: false; profileId: string; error: string } & UiErrorDetails);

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
export interface ProxyGeoResult {
  country: string;
  countryName: string;
  timezone: string;
  city: string;
  ip: string;
  /** Round-trip time (ms) of the test request through the proxy. */
  latencyMs?: number;
}
import type { ActivityEvent } from "@multizen/mcp-server";
import type { AppSettings } from "@multizen/settings-store";
import type { LanguageApi, UiErrorDetails } from "../../shared/i18n/types";
import type { StartupStatus } from "../../shared/startup";

export interface SystemInfo {
  mcpHttpUrl: string | null;
  mcpAuthToken: string | null;
  appVersion: string;
  platform: string;
  arch: string;
}

export type RunningStateChange =
  | { kind: "launched"; profileId: ProfileId }
  | { kind: "closing"; profileId: ProfileId }
  | { kind: "closed"; profileId: ProfileId; reason: "user-close" | "external-exit" };

export interface MultizenApi {
  automation: {
    profileGet(id: string): Promise<import("../../shared/automation").AutomationProfileStatus>;
    profileSet(id: string, revision: number, enabled: boolean): Promise<import("../../shared/automation").AutomationProfileStatus>;
    jobs(): Promise<unknown[]>;
    cancel(profileId: string, jobId: string): Promise<unknown>;
    getReport(input: import("../../shared/automation").GetAutomationReportInput): Promise<import("../../shared/automation").AutomationReport>;
    listTasks(input?: import("../../shared/automation").AutomationListTasksInput): Promise<import("../../shared/automation").AutomationReportTasks>;
    trace(input: import("../../shared/automation").AutomationTraceInput): Promise<import("../../shared/automation").AutomationReportTrace>;
  };
  jev: {
    status(): Promise<import("../../shared/automation").JevUiStatus>;
    saveKey(value: string): Promise<import("../../shared/automation").JevUiStatus>;
    deleteKey(): Promise<import("../../shared/automation").JevUiStatus>;
    test(): Promise<import("../../shared/automation").JevUiStatus>;
    rulesOpen(method: import("../../shared/automation").RuleEditorMethod): Promise<import("../../shared/automation").RuleEditorResult>;
    rulesReveal(): Promise<{ status: "revealed" | "failed"; message: string }>;
    rulesReload(): Promise<import("../../shared/automation").JevUiStatus>;
    onChanged(callback: () => void): () => void;
  };
  startup: {
    get: () => Promise<StartupStatus>;
    set: (enabled: boolean) => Promise<StartupStatus>;
  };
  language: LanguageApi;
  profiles: {
    createIdentityCopy: (id: string, name: string) => Promise<Profile>;
    searchState: (id: ProfileId) => Promise<import("@multizen/types").ProfileSearchStatus>;
    onSearchChanged: (cb: (profileId: ProfileId) => void) => () => void;
    list: () => Promise<ProfileSummary[]>;
    get: (id: ProfileId) => Promise<Profile | null>;
    create: (input: CreateProfileInput, automation?: { jevEnabled: boolean }) => Promise<Profile>;
    update: (id: ProfileId, patch: UpdateProfileInput, expectedFingerprintRevision?: number) => Promise<Profile>;
    delete: (id: ProfileId) => Promise<void>;
    launch: (id: ProfileId) => Promise<LaunchedProfile>;
    close: (id: ProfileId) => Promise<void>;
    exportArchive: (
      id: ProfileId,
      passphrase: string,
    ) => Promise<{ ok: true; path: string } | ({ ok: false; reason: string } & UiErrorDetails)>;
    importArchive: (
      passphrase: string,
    ) => Promise<{ ok: true; id: ProfileId } | ({ ok: false; reason: string } & UiErrorDetails)>;
    onRunningChanged: (cb: (change: RunningStateChange) => void) => () => void;
    onProxyCountryUpdated: (
      cb: (update: { id: string; country: string }) => void,
    ) => () => void;
  };
  settings: {
    testProxy: () => Promise<AppProxyTestResult>;
    get: () => Promise<AppSettings>;
    update: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  };
  xray: {
    capabilities():Promise<XrayCapabilities>;
    testNode(input:VlessInput,id?:string):Promise<{geo:ProxyGeoResult}>;
    onChanged(callback:()=>void):()=>void;
    nodes():Promise<VlessSummary[]>;
    parse(uri:string):Promise<VlessInput>;
    saveNode(input:VlessInput,id?:string,revision?:number):Promise<VlessSummary>;
    deleteNode(id:string,revision:number):Promise<void>;
    list():Promise<Array<XrayState&{references:{id:string;name:string}[]}>>;
    create(name:string,proxyId:string):Promise<XrayInstance>;
    createConfigured(input:VlessInput,independent?:boolean):Promise<import("@multizen/types").XrayCreateResult>;
    delete(id:string):Promise<void>;
    action(id:string,action:"enable"|"disable"|"restart"):Promise<void>;
    preflight():Promise<XrayPreflightResult>;
    test(id:string):Promise<{geo:ProxyGeoResult}>;
  };
  network: {
    diagnose(request: import("@multizen/types").DiagnosticRequest): Promise<import("@multizen/types").NetworkDiagnosticReport>;
    list(): Promise<Array<CatalogProxySummary & { usage: ProxyUsage[] }>>;
    create(input: CatalogProxyInput): Promise<CatalogProxySummary>;
    update(id: string, revision: number, input: CatalogProxyInput): Promise<CatalogProxySummary>;
    delete(id: string, revision: number): Promise<void>;
    adoptProfile(id: string, name: string): Promise<Profile>;
    adoptApplication(name: string): Promise<AppSettings>;
    testEndpoint(input: CatalogProxyInput, id?: string): Promise<{ geo: ProxyGeoResult }>;
    testCatalog(id: string): Promise<{ geo: ProxyGeoResult; revision: number; stale: boolean }>;
    preview(network?: ProfileNetwork): Promise<NetworkRouteSummary>;
    testDraft(network?: ProfileNetwork): Promise<{ route: NetworkRouteSummary; geo: ProxyGeoResult }>;
    testSaved(id: string): Promise<{ route: NetworkRouteSummary; geo: ProxyGeoResult; stale: boolean }>;
    testRunning(id: string): Promise<{ route: NetworkRouteSummary; geo: ProxyGeoResult }>;
    state(id: string): Promise<ProfileNetworkState>;
    onChanged(callback: () => void): () => void;
  };
  activity: {
    recent: () => Promise<ActivityEvent[]>;
    onEvent: (cb: (e: ActivityEvent) => void) => () => void;
  };
  system: {
    info: () => Promise<SystemInfo>;
  };
  chromium: {
    status: () => Promise<ChromiumStatus>;
    retry: () => Promise<ChromiumStatus>;
    onStatus: (cb: (s: ChromiumStatus) => void) => () => void;
  };
  engine: {
    exportPackage: (engine: BrowserEngine) => Promise<import("@multizen/types").KernelTransferResult>;
    importPackage: (engine: BrowserEngine) => Promise<import("@multizen/types").KernelTransferResult>;
    transferStatus: (engine: BrowserEngine) => Promise<import("@multizen/types").KernelTransferStatus>;
    onTransferStatus: (cb: (payload: { engine: BrowserEngine; status: import("@multizen/types").KernelTransferStatus }) => void) => () => void;
    status: (engine: BrowserEngine) => Promise<ChromiumStatus>;
    download: (engine: BrowserEngine) => Promise<ChromiumStatus>;
    /** Per-engine download/verify status — drives the on-demand engine download
     *  banner (currently Camoufox, fetched on first launch of a Camoufox profile). */
    onDownloadStatus: (
      cb: (e: { engine: BrowserEngine; status: ChromiumStatus }) => void,
    ) => () => void;
  };
  extensions: ExtensionManagementApi & {
    list: (profileId: string) => Promise<ExtensionConfig[]>;
    addFromFile: (profileId: string) => Promise<ExtensionConfig[]>;
    addFromFolder: (profileId: string) => Promise<ExtensionConfig[]>;
    addFromWebStore: (profileId: string, urlOrId: string) => Promise<ExtensionConfig[]>;
    remove: (profileId: string, extId: string) => Promise<ExtensionConfig[]>;
    toggle: (profileId: string, extId: string, enabled: boolean) => Promise<ExtensionConfig[]>;
    /** Staging (create sheet, no profile id yet). */
    storeEntries: () => Promise<ExtensionConfig[]>;
    prepareFromWebStore: (urlOrId: string) => Promise<ExtensionConfig>;
    prepareFromFile: () => Promise<ExtensionConfig | null>;
    prepareFromFolder: () => Promise<ExtensionConfig | null>;
    /** Real icon from the extension's manifest, as a data URI (or null). */
    icon: (ext: ExtensionConfig, profileId: string | null) => Promise<string | null>;
    onInstalled: (cb: (e: ExtensionInstalledEvent) => void) => () => void;
  };
  update: {
    status: () => Promise<UpdateStatus>;
    lastChecked: () => Promise<number>;
    check: () => Promise<UpdateStatus>;
    install: () => Promise<void>;
    download: (version: string) => Promise<void>;
    onStatus: (cb: (s: UpdateStatus) => void) => () => void;
  };
  engineUpdate: {
    status: () => Promise<EngineUpdateStatus>;
    check: () => Promise<EngineUpdateStatus>;
    install: () => Promise<EngineUpdateStatus>;
    onStatus: (cb: (s: EngineUpdateStatus) => void) => () => void;
  };
  sandbox: {
    status: () => Promise<SandboxStatus>;
    setup: () => Promise<SandboxStatus>;
  };
  fingerprint: {
    revisions: (id: string) => Promise<Array<{ revision: number; createdAt: string; reason: string }>>;
    restore: (id: string, revision: number, expectedRevision?: number) => Promise<Profile>;
    generate: (engine?: BrowserEngine) => Promise<FingerprintConfig>;
    devices: () => Promise<ReadonlyArray<DeviceCatalogEntry>>;
    locales: () => Promise<ReadonlyArray<LocaleCatalogEntry>>;
    reconcile: (
      current: FingerprintConfig,
      patch: FingerprintReconcilePatch,
    ) => Promise<FingerprintConfig>;
    localeForCountry: (cc: string) => Promise<string | null>;
  };
  proxy: {
    detectGeo: (
      proxy: ProxyConfig,
      profileId?: string,
    ) => Promise<{ ok: true; geo: ProxyGeoResult } | ({ ok: false; error: string } & UiErrorDetails)>;
  };
}

declare global {
  interface Window {
    multizen: MultizenApi;
  }
}

export type {
  ActivityEvent,
  AppSettings,
  Profile,
  ProfileSummary,
  ProxyConfig,
  FingerprintConfig,
  LaunchedProfile,
  ChromiumStatus,
  DeviceFamily,
  UpdateStatus,
  EngineUpdateStatus,
  ExtensionConfig,
  UpdateProfileInput,
  BrowserEngine,
  SandboxStatus,
};
import type {VlessInput,VlessSummary,XrayInstance,XrayState,XrayCapabilities,XrayPreflightResult} from "@multizen/types";
