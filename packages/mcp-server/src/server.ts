import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ProfileManager } from "@multizen/profile-manager";
import {
  generateFingerprintForEngine,
  reconcileFingerprint,
  FingerprintReconcileError,
  deviceCatalog,
  localeCatalog,
} from "@multizen/profile-manager";
import type {
  LaunchedProfile,
  ProfileId,
  CreateProfileInput,
  UpdateProfileInput,
  FingerprintConfig,
  ProxyConfig,
  SearchApplicationResult,
  StoredSearchConfig,
  BrowserPrivacyPolicyV1,
} from "@multizen/types";
import { ActivityLog } from "./ActivityLog.js";
import { resolveProfileNumber, withProfileNumber } from "./ProfileSelector.js";
import { AUTOMATION_TOOLS, AUTOMATION_TOOL_NAMES, AUTOMATION_REPORT_TOOL_NAMES, LEGACY_TASK_CONTEXT_TOOL_NAMES, TASK_CONTEXT_INPUT_SCHEMA, MAX_REPORT_RESPONSE_BYTES, type AutomationMcpGateway } from "./automation.js";
import { normalizeProfileNetwork, profileSearchStatus, SEARCH_PROVIDER_IDS } from "@multizen/types";
import { parseBrowserPrivacyPolicy, FONT_PRESET_REVISIONS, FONT_PRESET_COUNTRIES } from "@multizen/types";
import type { ProfileNetworkState } from "@multizen/types";

// ── Security gates (engine-independent, enforced in the MCP dispatch layer) ──

/**
 * Raised when a CDP call / URL is refused by a security gate (denylisted
 * method, privileged URL scheme). Mapped to the "FORBIDDEN" audit code in the
 * dispatch catch — distinct from INVALID_INPUT (bad shape) and INTERNAL_ERROR.
 */
class CdpPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CdpPolicyError";
  }
}

/**
 * URL schemes an MCP-driven navigation must never reach: local files and
 * privileged browser surfaces. A prompt-injected agent could otherwise read
 * `file:///…` or drive `chrome://`/`devtools://` internals.
 */
const BLOCKED_URL_SCHEMES = ["file:", "chrome:", "devtools:", "view-source:"];

/**
 * Mirror Chromium's GURL normalization BEFORE the scheme prefix test, or the
 * scan is trivially bypassed: GURL strips ALL tab/CR/LF from anywhere in the
 * URL and strips every leading byte <= 0x20 (not just ASCII whitespace). A
 * plain trimStart()+lowercase prefix test misses `fi\tle:///…` and `file:…`,
 * both of which still navigate.
 */
function normalizeUrlForScan(s: string): string {
  return s
    .replace(/[\t\n\r]/g, "") // GURL strips these globally
    .replace(/^[\x00-\x20]+/, "") // strip ALL leading control chars, not just whitespace
    .toLowerCase();
}

function hasBlockedScheme(s: string): boolean {
  const n = normalizeUrlForScan(s);
  if (BLOCKED_URL_SCHEMES.some((p) => n.startsWith(p))) return true;
  // Belt-and-suspenders: where the original string parses as a URL, reject on
  // its protocol too (handles percent/host-form oddities the prefix scan misses).
  try {
    if (BLOCKED_URL_SCHEMES.includes(new URL(s).protocol)) return true;
  } catch {
    // unparseable → rely on the prefix scan
  }
  return false;
}

function assertSafeUrl(url: string): void {
  if (hasBlockedScheme(url)) {
    throw new CdpPolicyError(
      `Refusing URL with a blocked scheme: ${url}. ` +
        `file:/chrome:/devtools:/view-source: are not allowed.`,
    );
  }
}

/**
 * Recursively scan every string value in a CDP params object (key-agnostic,
 * so `url`, `urls[]`, nested history-entry urls, … are all covered) and reject
 * any that carries a blocked scheme.
 */
function assertNoBlockedSchemeInParams(params?: Record<string, unknown>): void {
  if (!params) return;
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      if (hasBlockedScheme(v)) {
        throw new CdpPolicyError(`Refusing CDP params containing a blocked URL scheme: ${v}`);
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    if (v && typeof v === "object") {
      for (const item of Object.values(v as Record<string, unknown>)) walk(item);
    }
  };
  walk(params);
}

/**
 * Methods raw `cdp_send` must never invoke. Denylist (not allowlist) because
 * the escape-hatch's value is breadth. Two classes:
 *  - host filesystem / response interception (no stealth-safe agent use);
 *  - cross-origin browser-secret readers an agent CANNOT already reach via
 *    evaluate_js (same-origin policy), plus destructive-without-a-tool methods.
 * LIVING list — extend when CDP adds storage/host-reaching methods.
 */
const CDP_DENY_METHODS = new Set([
  // host filesystem / response-content read (host FS reach beyond the page):
  "IO.read",
  "IO.resolveBlob",
  "DOM.getFileInfo",
  "DOM.setFileInputFiles", // reads arbitrary host files (paths) into a page input → exfil
  "Network.loadNetworkResource",
  "Page.getResourceContent",
  "Page.searchInResource", // line-by-line read of loaded (incl. cross-origin/file://) resource content
  "Page.setDownloadBehavior",
  "Browser.setDownloadBehavior",
  // cross-origin BROWSER-SECRET exfil (reachable only via raw CDP, not from
  // evaluate_js due to same-origin policy). NOTE the same capability exists in
  // BOTH the Storage and Network domains — deny every spelling, exact-match:
  "Storage.getCookies", // ALL cookies incl httpOnly, every origin
  "Network.getAllCookies", // the classic bulk cookie dumper (Storage.getCookies' predecessor)
  "DOMStorage.getDOMStorageItems", // any origin's localStorage without navigating
  "IndexedDB.requestData", // any origin's IndexedDB
  "CacheStorage.requestEntries",
  "CacheStorage.requestCachedResponse",
  // destructive-without-a-tool (a prompt-injected agent could wipe/tamper/quit).
  // Cross-origin storage WRITE/WIPE siblings of the denied readers above — all
  // reach another origin's storage without navigating, beyond evaluate_js:
  "Storage.clearDataForOrigin",
  "Storage.clearCookies",
  "Network.clearBrowserCookies",
  "Network.deleteCookies",
  "Network.clearBrowserCache",
  "DOMStorage.clear",
  "DOMStorage.setDOMStorageItem",
  "DOMStorage.removeDOMStorageItem",
  "IndexedDB.deleteDatabase",
  "IndexedDB.clearObjectStore",
  "IndexedDB.deleteObjectStoreEntries",
  "CacheStorage.deleteCache",
  "CacheStorage.deleteEntry",
  // browser lifecycle / DoS:
  "Browser.close",
  "Browser.crash",
  "Browser.crashGpuProcess",
]);

function assertCdpMethodAllowed(method: string, params?: Record<string, unknown>): void {
  if (CDP_DENY_METHODS.has(method) || method.startsWith("Fetch.")) {
    throw new CdpPolicyError(
      `CDP method ${method} is denied: it can reach the host filesystem, ` +
        `intercept traffic, or read cross-origin browser secrets.`,
    );
  }
  assertNoBlockedSchemeInParams(params);
}

/**
 * Raw `cdp_send` is OPT-IN. By default an agent gets only the curated wrappers
 * (navigate/click/type/extract/evaluate_js/get_cookies-scoped/tabs/waits), which
 * use fixed CDP methods and can't be redirected to a dangerous one. Raw protocol
 * access is the field norm to keep OUT of an autonomous agent's reach (Playwright
 * MCP / Claude / OpenAI computer-use all curate the surface; OWASP/MCP prescribe
 * least-privilege + allowlists over denylists). A power user in a trusted context
 * enables it explicitly. Read the env dynamically so it's togglable per process.
 */
function rawCdpEnabled(): boolean {
  // Fail-closed + unsurprising: only an explicit truthy value enables it, so
  // `=0` / `=false` / `=` (empty) / unset all stay OFF. (Avoids the `!!env`
  // footgun where any non-empty string — including "0" — reads as true.)
  const v = (process.env.MULTIZEN_MCP_ALLOW_RAW_CDP ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/**
 * BrowserDriver is the surface that the MCP server delegates real
 * browser work to. The desktop app implements it on top of patched
 * Chromium + CDP. The standalone dev mode implements a mock so the
 * MCP server can be exercised without a browser.
 */
export interface BrowserDriver {
  /** Optional for legacy/mock drivers; observes configuration and never changes it. */
  getSearchState?(profileId: ProfileId): SearchApplicationResult | undefined;
  launch(profileId: ProfileId): Promise<LaunchedProfile>;
  close(profileId: ProfileId): Promise<void>;
  isRunning(profileId: ProfileId): boolean;
  navigate(profileId: ProfileId, url: string): Promise<{ url: string }>;
  click(profileId: ProfileId, selector: string): Promise<{ ok: true }>;
  type(profileId: ProfileId, selector: string, text: string): Promise<{ ok: true }>;
  extract(profileId: ProfileId): Promise<{ result: unknown }>;
  screenshot(profileId: ProfileId): Promise<{ pngBase64: string }>;
  /**
   * Send a raw CDP command. `opts.safe` (default true) auto-disables any
   * domain the call had to enable so the stealth baseline is preserved; the
   * convenience CDP tools compose on top of this single primitive.
   */
  cdpSend(
    profileId: ProfileId,
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    opts?: { safe?: boolean },
  ): Promise<unknown>;
  // ── Engine-neutral curated verbs. Chromium implements these via CDP; a
  //    non-CDP engine (Firefox/Camoufox) implements them its own way. The MCP
  //    tool layer calls these instead of composing CDP, so the curated tools
  //    run on every engine. (wait_for_* stay composed on evaluateJs above.)
  evaluateJs(profileId: ProfileId, expression: string, sessionId?: string): Promise<unknown>;
  getCookies(profileId: ProfileId, urls: string[], sessionId?: string): Promise<unknown>;
  setCookies(profileId: ProfileId, cookies: unknown[], sessionId?: string): Promise<unknown>;
  listTabs(profileId: ProfileId, sessionId?: string): Promise<unknown>;
  newTab(profileId: ProfileId, url?: string, sessionId?: string): Promise<unknown>;
  activateTab(profileId: ProfileId, targetId: string, sessionId?: string): Promise<unknown>;
  closeTab(profileId: ProfileId, targetId: string, sessionId?: string): Promise<unknown>;
}

export interface MultizenMcpServerOptions {
  /** Committed search changes only. Notification failure never rolls back the profile. */
  onProfileSearchChanged?: (profileId: ProfileId) => void;
  automation?: AutomationMcpGateway;
  network?: { state(id: string): ProfileNetworkState; testSaved(id: string): Promise<unknown>;instances?():unknown };
  profileManager: ProfileManager;
  browserDriver: BrowserDriver;
  /** Optional activity log; if not provided, a fresh one is created */
  activityLog?: ActivityLog;
  /** Optional host lifecycle accounting. Tracks the actual asynchronous tool
   * execution even if its caller cancels or disconnects before the reply. */
  runOperation?: <T>(operation: () => Promise<T>) => Promise<T>;
}

export interface MultizenMcpServer {
  server: Server;
  activityLog: ActivityLog;
}

const ProfileIdSchema = z.object({ profile_id: z.string().min(1) });
const NavigateSchema = ProfileIdSchema.extend({ url: z.string().url() });
const ClickSchema = ProfileIdSchema.extend({ selector: z.string().min(1) });
const TypeSchema = ProfileIdSchema.extend({
  selector: z.string().min(1),
  text: z.string(),
});
const ExtractSchema = ProfileIdSchema;

// ── CDP convenience tool schemas ────────────────────────────────────────────
const EvaluateJsSchema = ProfileIdSchema.extend({
  expression: z.string().min(1),
  sessionId: z.string().optional(),
});
const WaitForSelectorSchema = ProfileIdSchema.extend({
  selector: z.string().min(1),
  timeout_ms: z.number().int().positive().optional(),
  sessionId: z.string().optional(),
});
const ListTabsSchema = ProfileIdSchema.extend({ sessionId: z.string().optional() });
const TabIdSchema = ProfileIdSchema.extend({
  target_id: z.string().min(1),
  sessionId: z.string().optional(),
});
const WaitForLoadSchema = ProfileIdSchema.extend({
  timeout_ms: z.number().int().positive().optional(),
  sessionId: z.string().optional(),
});

// ── Security-gated CDP tool schemas ─────────────────────────────────────────
const CdpSendSchema = ProfileIdSchema.extend({
  method: z.string().min(1),
  params: z.record(z.unknown()).optional(),
  sessionId: z.string().optional(),
});
const GetCookiesSchema = ProfileIdSchema.extend({
  // Required & non-empty: no dump-all default. Bulk cookie reads must go
  // through an explicit, scheme-scanned URL scope.
  urls: z.array(z.string().url()).min(1),
  sessionId: z.string().optional(),
});
const SetCookiesSchema = ProfileIdSchema.extend({
  cookies: z.array(z.object({ name: z.string(), value: z.string() }).passthrough()).min(1),
  sessionId: z.string().optional(),
});
const NewTabSchema = ProfileIdSchema.extend({
  url: z.string().optional(),
  sessionId: z.string().optional(),
});

/** Real device families a fingerprint can impersonate. MUST stay in lockstep
 *  with the `DeviceFamily` union in @multizen/types (and the DEVICES catalog);
 *  call `list_fingerprint_options` for the human-readable catalog. */
const DEVICE_FAMILIES = [
  "macbook-pro-14-m3",
  "macbook-pro-14-m3-pro",
  "macbook-pro-16-m3-pro",
  "macbook-air-13-m3",
  "macbook-air-15-m3",
  "imac-24-m3",
  "mac-mini-m2",
  "windows-laptop-intel",
  "windows-laptop-intel-uhd",
  "windows-laptop-amd",
  "windows-laptop-nvidia",
  "windows-laptop-nvidia-4050",
  "windows-desktop-nvidia",
  "windows-desktop-nvidia-4080",
  "windows-desktop-amd",
  "windows-desktop-intel",
  "linux-desktop-intel",
  "linux-desktop-amd",
  "linux-desktop-nvidia",
] as const;

const ProxySchema = z.object({
  type: z.enum(["http", "socks5"]),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  username: z.string().optional(),
  password: z.string().optional(),
});
const NetworkSchema = z.unknown().transform(value => normalizeProfileNetwork(value));

/**
 * User-facing fingerprint knobs. We deliberately do NOT accept the raw
 * `FingerprintConfig` (userAgent, clientHints, webgl, …): those surfaces must
 * stay mutually coherent or detection vendors flag the mismatch. Instead the
 * caller picks high-level dimensions and `reconcileFingerprint` derives a
 * coherent config — throwing FingerprintReconcileError (→ INVALID_INPUT) on an
 * incoherent combination rather than silently substituting a default.
 */
const FingerprintInputSchema = z
  .object({
    privacy: z.unknown().transform(value => parseBrowserPrivacyPolicy(value)).optional(),
    device: z.enum(DEVICE_FAMILIES).optional(),
    localeId: z.string().min(1).optional(),
    timezone: z.string().min(1).optional(),
    timezonePolicy: z.enum(["fixed", "proxy"]).optional(),
    screen: z
      .object({
        width: z.number().int().positive(),
        height: z.number().int().positive(),
      })
      .optional(),
    hardwareConcurrency: z.number().int().positive().optional(),
    deviceMemory: z.number().positive().optional(),
  })
  .strict();

const CreateProfileSchema = z.object({
  network: NetworkSchema.optional(),
  name: z.string().min(1),
  notes: z.string().optional(),
  tags: z.array(z.string()).optional(),
  proxy: ProxySchema.optional(),
  fingerprint: FingerprintInputSchema.optional(),
  // Optional entropy seed; rotates CloakBrowser canvas/audio/WebGL noise.
  seed: z.string().min(1).optional(),
  search_provider: z.enum(SEARCH_PROVIDER_IDS).optional(),
}).strict();

const UpdateProfileSchema = ProfileIdSchema.extend({
  network: NetworkSchema.optional(),
  name: z.string().min(1).optional(),
  notes: z.string().optional(),
  tags: z.array(z.string()).optional(),
  // `null` clears the proxy; omitted leaves it untouched.
  proxy: ProxySchema.nullable().optional(),
  fingerprint: FingerprintInputSchema.optional(),
  search_provider: z.enum(SEARCH_PROVIDER_IDS).nullable().optional(),
  // The shared public profile selector currently advertises these envelope
  // fields. Preserve compatibility; they cannot set any profile policy.
  tab_id: z.string().optional(),
  request_id: z.string().optional(),
  page_scope: z.record(z.unknown()).optional(),
}).strict();

/**
 * Server-level guidance surfaced to any connecting agent via the MCP
 * `initialize` result. Complements the per-tool descriptions with the workflow
 * and the non-obvious constraints (persistent profiles, visible windows,
 * headful only) that an agent can't infer from tool signatures alone.
 */
const MULTIZEN_MCP_INSTRUCTIONS = [
  "MultiZen drives real, persistent Chromium profiles — each has its own cookies, login state, fingerprint, and proxy, kept on disk between sessions.",
  "",
  "Workflow:",
  "1. Call list_profiles to see available profiles and which are already running.",
  "Profiles also have a stable integer profile_number, independent of names and list order. Use profile_number instead of profile_id for environment selectors. Deleted numbers are never reused. For scoped browser tools, obtain page_scope/refs from browser_snapshot first; a number never replaces the required scope. Conflicting selectors are rejected.",
  "2. Call launch_profile before any page action — navigate/click/type/extract/screenshot fail on a profile that is not running. launch_profile is idempotent.",
  "3. Use extract to read the page (URL, title, trimmed accessibility tree) and derive precise CSS selectors from it BEFORE calling click or type.",
  "For automation use browser_snapshot and its page_scope/ref, then browser_action or browser_batch. These tools NEVER require or call Jev. Multiple tabs require explicit selection.",
  "browser_run delegates a bounded subgoal only when that profile permits Jev. On needs_host, continue from completed_actions on the same tab with ordinary tools; do not require the user to configure a key. Never replay completed or outcome_unknown actions.",
  "After browser_run, long-poll browser_job_status with wait_ms=10000. Jobs belong to the desktop, not the HTTP response; queries renew a 30-second lease. On outcome_unknown, obtain a NEW snapshot, independently check the effect, then browser_reconcile before more writes.",
  "Use automation_get_report with a returned report_ref to read that automation's timings, analysis and decisions. automation_list_tasks locates older tasks; automation_trace follows report continuations. These report queries never call Jev, access a live page, replay actions or renew job leases.",
  "To correlate several browser calls, automation_task begin returns a task_id for each call's task_context; finish closes the reporting window. Client-declared success/timing is separate from independently verified results. Missing metrics are unknown, not zero.",
  "4. Leave the profile running for follow-up actions; close_profile only when done. State persists either way.",
  "Search: create_profile may set search_provider to google, bing, or duckduckgo; omission snapshots the app default. update_profile omission preserves the choice, while null cancels management. get_profile_search separates the saved choice from the current browser's application status; saved or mock-driver state is not proof of applied search. Changes to running profiles apply on the next launch.",
  "Privacy: fingerprint.privacy stores a versioned font/WebRTC request. Omission preserves the entire existing policy; an explicit privacy object replaces the whole policy, so include every choice to retain. Omitting webrtc inside an explicit policy restores legacy engine behavior. Unknown values and null are rejected. A saved request is not proof of applied capability. Unsupported or unverified modes may prevent launch; never retry by changing to real WebRTC without user intent. Changes apply on next launch.",
  "5. In any situation, if you can complete the authorized task independently using the tools and access available to you, continue. Do not stop and ask a human to perform work you can complete yourself. Ask for help only when a concrete missing prerequisite actually prevents progress.",
  "",
  "Constraints:",
  "- Profiles always open as visible desktop windows. There is no headless mode; do not expect one.",
  "- On a CAPTCHA, 2FA prompt, or other human-verification wall, do not attempt to solve or bypass it yourself — pause and let the user handle it, then continue. The session carries over.",
  "- Do not create or launch profiles in bulk to farm accounts; this tool supports autonomous execution of authorized workflows.",
].join("\n");

export function createMultizenMcpServer(opts: MultizenMcpServerOptions): MultizenMcpServer {
  const { profileManager, browserDriver } = opts;
  const activityLog = opts.activityLog ?? new ActivityLog();

  const server = new Server(
    { name: "multizen", version: "0.2.0-pre" },
    {
      capabilities: {
        tools: {},
      },
      // Returned in the `initialize` result so a connecting agent learns the
      // overall workflow up front, not just per-tool descriptions.
      instructions: MULTIZEN_MCP_INSTRUCTIONS,
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    // Hide raw cdp_send from the advertised surface unless it's explicitly
    // enabled — the default agent surface is the curated wrappers only.
    tools: [...(rawCdpEnabled() ? TOOL_DEFINITIONS : TOOL_DEFINITIONS.filter((t) => t.name !== "cdp_send")).map(tool => ({ ...tool,
      inputSchema: withProfileNumber({ ...tool.inputSchema, properties: { ...tool.inputSchema.properties,
        ...(tool.inputSchema.properties?.profile_id ? {
          tab_id: { type: "string", description: "Explicit target tab; required when more than one page is open." },
          request_id: { type: "string", description: "Stable ID for retry lookup; do not replay mutations with a new ID after a lost reply." },
          page_scope: { type: "object", description: "Scope returned by browser_snapshot." },
        } : {}),
        ...(LEGACY_TASK_CONTEXT_TOOL_NAMES.has(tool.name) ? { task_context: TASK_CONTEXT_INPUT_SCHEMA } : {}),
      } } as import("@modelcontextprotocol/sdk/types.js").Tool["inputSchema"]) })), ...AUTOMATION_TOOLS],
  }));

  const runOperation = opts.runOperation ?? (<T>(operation: () => Promise<T>): Promise<T> => operation());
  server.setRequestHandler(CallToolRequestSchema, (req) => runOperation(async () => {
    const name = req.params.name;
    const rawArgs = req.params.arguments ?? {};
    let event: ReturnType<ActivityLog["startCall"]> | undefined;
    const startedAt = Date.now();

    try {
      if (name === "create_profile" && (Object.hasOwn(rawArgs, "profile_number") || Object.hasOwn(rawArgs, "profileNumber")))
        throw Object.assign(new Error("PROFILE_NUMBER_READ_ONLY"), { code: "PROFILE_NUMBER_READ_ONLY" });
      const definition = [...TOOL_DEFINITIONS, ...AUTOMATION_TOOLS].find(tool => tool.name === name);
      const args = resolveProfileNumber(rawArgs, definition?.inputSchema as import("@modelcontextprotocol/sdk/types.js").Tool["inputSchema"] | undefined,
        profileManager, AUTOMATION_REPORT_TOOL_NAMES.has(name));
      event = activityLog.startCall(name, args);
      const result = await dispatch(name, args, { profileManager, browserDriver, network: opts.network, automation: opts.automation, onProfileSearchChanged: opts.onProfileSearchChanged });
      const response = AUTOMATION_REPORT_TOOL_NAMES.has(name) ? reportOk(result) : ok(result);
      activityLog.finish(event, "ok", summarize(result), startedAt);
      return response;
    } catch (e) {
      event ??= activityLog.startCall(name, rawArgs);
      const code =
        e instanceof CdpPolicyError
          ? "FORBIDDEN"
          : e instanceof z.ZodError || e instanceof FingerprintReconcileError
            ? "INVALID_INPUT"
            : typeof (e as { code?: unknown })?.code === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test((e as { code: string }).code)
              ? (e as { code: string }).code : "INTERNAL_ERROR";
      activityLog.finish(event, "error", code, startedAt);
      const message = code === "INVALID_INPUT" ? "Arguments do not match the tool schema."
        : code === "FORBIDDEN" ? "The requested operation is not allowed."
        : code === "INTERNAL_ERROR" ? "The operation failed. Inspect its status before retrying a write."
        : code;
      return err(code, message);
    }
  }));

  return { server, activityLog };
}

interface DispatchDeps {
  onProfileSearchChanged?: MultizenMcpServerOptions["onProfileSearchChanged"];
  automation?: AutomationMcpGateway;
  network?: MultizenMcpServerOptions["network"];
  profileManager: ProfileManager;
  browserDriver: BrowserDriver;
}

async function dispatch(
  name: string,
  args: Record<string, unknown>,
  deps: DispatchDeps,
): Promise<unknown> {
  const { profileManager } = deps;
  if (AUTOMATION_TOOL_NAMES.has(name)) {
    if (!deps.automation && (AUTOMATION_REPORT_TOOL_NAMES.has(name) || name === "automation_task"))
      throw Object.assign(new Error("Automation reports are unavailable"), { code: "AUTOMATION_REPORTS_UNAVAILABLE" });
    if (!deps.automation) return { state: "needs_host", reason: "AUTOMATION_HOST_UNAVAILABLE", effective_mode: "standard" };
    return deps.automation.call(name, args);
  }
  if (["create_profile", "update_profile"].includes(name) && Object.keys(args).some(key => /^(automation|jev)/i.test(key)))
    throw Object.assign(new Error("Automation policy is managed in the desktop UI"), { code: "AUTOMATION_POLICY_UI_ONLY" });
  const driver = deps.browserDriver;
  const searchStatus = (profile: StoredSearchConfig & { id: ProfileId }) => profileSearchStatus(
    profile, driver.isRunning(profile.id), driver.getSearchState?.(profile.id),
  );
  const notifySearchChanged = (profileId: ProfileId): void => {
    // This is a post-commit notification, not part of the persistence transaction.
    try { void Promise.resolve(deps.onProfileSearchChanged?.(profileId)).catch(() => console.warn("[multizen] profile search notification failed")); }
    catch { console.warn("[multizen] profile search notification failed"); }
  };
  const browserDriver = deps.automation ? new Proxy(driver, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      if (key === "isRunning" || key === "getSearchState") return value.bind(target);
      return (...parameters: unknown[]) => deps.automation!.legacy(name, args, () => value.apply(target, parameters));
    },
  }) : driver;
  switch (name) {
    case "list_proxies": return { proxies: [...profileManager.proxies.list(),...(profileManager.proxies.vless?.list()??[])] };
    case "list_xray_instances": return {instances:deps.network?.instances?.()??[]};
    case "get_profile_network": {
      const input = ProfileIdSchema.parse(args); assertProfileExists(profileManager, input.profile_id);
      if (!deps.network) throw new Error("NETWORK_UNAVAILABLE");
      return deps.network.state(input.profile_id);
    }
    case "test_profile_network": {
      const input = ProfileIdSchema.parse(args); assertProfileExists(profileManager, input.profile_id);
      if (!deps.network) throw new Error("NETWORK_UNAVAILABLE");
      return deps.network.testSaved(input.profile_id);
    }
    case "get_profile_search": {
      const input = ProfileIdSchema.parse(args);
      const profile = profileManager.get(input.profile_id);
      if (!profile) throw Object.assign(new Error("PROFILE_NOT_FOUND"), { code: "PROFILE_NOT_FOUND" });
      return { id: profile.id, profile_number: profile.profileNumber, search: searchStatus(profile) };
    }
    case "list_profiles": {
      const profiles = profileManager.list().map(({ profileNumber, searchProvider, searchProviderManaged, ...p }) => ({
        ...p,
        profile_number: profileNumber,
        // Never echo proxy credentials to the agent — redact the summary's proxy.
        proxy: redactedProxy(p.proxy),
        isRunning: browserDriver.isRunning(p.id),
        search: searchStatus({ id: p.id, searchProvider, searchProviderManaged }),
      }));
      return { profiles };
    }
    case "create_profile": {
      const input = CreateProfileSchema.parse(args);
      const createInput: CreateProfileInput = {
        network: input.network,
        name: input.name,
        notes: input.notes,
        tags: input.tags,
        proxy: input.proxy,
        searchProvider: input.search_provider,
      };
      const seed = input.seed;
      // Build a fingerprint when the caller passes knobs OR a seed. Seed from a
      // fresh coherent fingerprint, apply the high-level knobs (throws on an
      // incoherent combination → INVALID_INPUT), then persist the seed.
      if (input.fingerprint || seed) {
        const reconciled = reconcileFingerprint(generateFingerprintForEngine(seed), input.fingerprint ?? {});
        createInput.fingerprint = seed ? { ...reconciled, seed } : reconciled;
      }
      const created = profileManager.create(createInput);
      notifySearchChanged(created.id);
      return {
        id: created.id,
        profile_number: created.profileNumber,
        name: created.name,
        proxy: redactedProxy(created.proxy),
        network: created.network,
        fingerprint: fingerprintSummary(created.fingerprint),
        search: searchStatus(created),
      };
    }
    case "update_profile": {
      const input = UpdateProfileSchema.parse(args);
      const existing = profileManager.get(input.profile_id);
      if (!existing) throw new Error(`Profile ${input.profile_id} not found`);

      const patch: UpdateProfileInput = {};
      if (input.network !== undefined) patch.network = input.network;
      if (input.name !== undefined) patch.name = input.name;
      if (input.notes !== undefined) patch.notes = input.notes;
      if (input.tags !== undefined) patch.tags = input.tags;
      // `proxy: null` clears it, `proxy: {…}` sets it, omitted leaves as-is.
      if (input.proxy !== undefined) patch.proxy = input.proxy;
      if (input.search_provider !== undefined) patch.searchProvider = input.search_provider;
      if (input.fingerprint !== undefined) {
        patch.fingerprint = reconcileFingerprint(existing.fingerprint, input.fingerprint);
      }

      const updated = profileManager.update(input.profile_id, patch, patch.fingerprint === undefined ? undefined : {
        expectedFingerprintRevision: existing.fingerprint.identity?.revision ?? 0,
      });
      if (updated.searchProvider !== existing.searchProvider || updated.searchProviderManaged !== existing.searchProviderManaged) notifySearchChanged(updated.id);
      return {
        id: updated.id,
        profile_number: updated.profileNumber,
        name: updated.name,
        tags: updated.tags,
        proxy: redactedProxy(updated.proxy),
        network: updated.network,
        fingerprint: fingerprintSummary(updated.fingerprint),
        search: searchStatus(updated),
        // Surface the caveat: a live browser keeps the old proxy/fingerprint.
        appliesOnNextLaunch: browserDriver.isRunning(input.profile_id),
      };
    }
    case "delete_profile": {
      const { profile_id } = ProfileIdSchema.parse(args);
      assertProfileExists(profileManager, profile_id);
      // Close first so Chromium releases the data dir before we remove it
      // (on Windows a live handle would otherwise block the rmSync).
      if (browserDriver.isRunning(profile_id)) {
        await browserDriver.close(profile_id);
      }
      profileManager.delete(profile_id);
      return { deleted: profile_id };
    }
    case "list_fingerprint_options": {
      return { devices: deviceCatalog(), locales: localeCatalog() };
    }
    case "launch_profile": {
      const { profile_id } = ProfileIdSchema.parse(args);
      assertProfileExists(profileManager, profile_id);
      // ChromiumBrowserDriver.launch() handles markOpened internally so
      // every entry-point (UI, MCP, palette) gets the same timestamp.
      const launched = await browserDriver.launch(profile_id);
      const profile = profileManager.get(profile_id)!;
      return { ...launched, profile_number: profile.profileNumber, search: searchStatus(profile) };
    }
    case "close_profile": {
      const { profile_id } = ProfileIdSchema.parse(args);
      await browserDriver.close(profile_id);
      return { closed: profile_id };
    }
    case "navigate": {
      const { profile_id, url } = NavigateSchema.parse(args);
      assertProfileRunning(browserDriver, profile_id);
      // z.string().url() accepts file://; reject privileged schemes here.
      assertSafeUrl(url);
      return await browserDriver.navigate(profile_id, url);
    }
    case "click": {
      const { profile_id, selector } = ClickSchema.parse(args);
      assertProfileRunning(browserDriver, profile_id);
      return await browserDriver.click(profile_id, selector);
    }
    case "type": {
      const { profile_id, selector, text } = TypeSchema.parse(args);
      assertProfileRunning(browserDriver, profile_id);
      return await browserDriver.type(profile_id, selector, text);
    }
    case "extract": {
      const { profile_id } = ExtractSchema.parse(args);
      assertProfileRunning(browserDriver, profile_id);
      return await browserDriver.extract(profile_id);
    }
    case "screenshot": {
      const { profile_id } = ProfileIdSchema.parse(args);
      assertProfileRunning(browserDriver, profile_id);
      return await browserDriver.screenshot(profile_id);
    }
    case "evaluate_js": {
      const { profile_id, expression, sessionId } = EvaluateJsSchema.parse(args);
      assertProfileRunning(browserDriver, profile_id);
      return await browserDriver.evaluateJs(profile_id, expression, sessionId);
    }
    case "wait_for_selector": {
      const { profile_id, selector, timeout_ms, sessionId } = WaitForSelectorSchema.parse(args);
      assertProfileRunning(browserDriver, profile_id);
      const expression = `!!document.querySelector(${JSON.stringify(selector)})`;
      const found = await pollUntil(
        async () => {
          const res = (await browserDriver.evaluateJs(profile_id, expression, sessionId)) as {
            result?: { value?: unknown };
          };
          return res?.result?.value === true;
        },
        timeout_ms ?? 30000,
      );
      return { found, selector };
    }
    case "list_tabs": {
      const { profile_id, sessionId } = ListTabsSchema.parse(args);
      assertProfileRunning(browserDriver, profile_id);
      return await browserDriver.listTabs(profile_id, sessionId);
    }
    case "activate_tab": {
      const { profile_id, target_id, sessionId } = TabIdSchema.parse(args);
      assertProfileRunning(browserDriver, profile_id);
      return await browserDriver.activateTab(profile_id, target_id, sessionId);
    }
    case "close_tab": {
      const { profile_id, target_id, sessionId } = TabIdSchema.parse(args);
      assertProfileRunning(browserDriver, profile_id);
      return await browserDriver.closeTab(profile_id, target_id, sessionId);
    }
    case "wait_for_navigation":
    case "wait_for_load": {
      const { profile_id, timeout_ms, sessionId } = WaitForLoadSchema.parse(args);
      assertProfileRunning(browserDriver, profile_id);
      // `Page` is enabled at connect, but waiting on the loadEventFired event
      // requires an event subscription the single cdpSend primitive can't
      // express. Polling document.readyState gives the same readiness signal
      // purely through Runtime.evaluate (no domain enable).
      const loaded = await pollUntil(
        async () => {
          const res = (await browserDriver.evaluateJs(
            profile_id,
            "document.readyState",
            sessionId,
          )) as { result?: { value?: unknown } };
          return res?.result?.value === "complete";
        },
        timeout_ms ?? 30000,
      );
      return { loaded };
    }
    case "cdp_send": {
      // Opt-in only: raw CDP is off by default. Reject even a direct call (the
      // tool is also hidden from tools/list) unless explicitly enabled.
      if (!rawCdpEnabled()) {
        throw new CdpPolicyError(
          "raw cdp_send is disabled. Set MULTIZEN_MCP_ALLOW_RAW_CDP=1 to enable it " +
            "(power-user / trusted context); the curated tools (evaluate_js, get_cookies, " +
            "list_tabs, wait_for_*, …) cover normal use.",
        );
      }
      const { profile_id, method, params, sessionId } = CdpSendSchema.parse(args);
      assertProfileRunning(browserDriver, profile_id);
      // Engine-independent gate: denylisted method or blocked URL scheme in any
      // param → CdpPolicyError (FORBIDDEN), driver never called.
      assertCdpMethodAllowed(method, params);
      return await browserDriver.cdpSend(profile_id, method, params, sessionId, { safe: true });
    }
    case "get_cookies": {
      const { profile_id, urls, sessionId } = GetCookiesSchema.parse(args);
      assertProfileRunning(browserDriver, profile_id);
      for (const u of urls) assertSafeUrl(u);
      // Network.getCookies works without Network.enable; the urls scope is
      // required (no dump-all) — bulk reads must be explicitly scoped.
      return await browserDriver.getCookies(profile_id, urls, sessionId);
    }
    case "set_cookies": {
      const { profile_id, cookies, sessionId } = SetCookiesSchema.parse(args);
      assertProfileRunning(browserDriver, profile_id);
      // Network.setCookies (plural) sets the whole batch in one call without
      // Network.enable.
      return await browserDriver.setCookies(profile_id, cookies, sessionId);
    }
    case "new_tab": {
      const { profile_id, url, sessionId } = NewTabSchema.parse(args);
      assertProfileRunning(browserDriver, profile_id);
      if (url) assertSafeUrl(url);
      return await browserDriver.newTab(profile_id, url, sessionId);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const PROXY_JSON_SCHEMA = {
  type: "object",
  description: "Per-profile proxy. DNS is resolved remotely via a local SOCKS5 bridge.",
  required: ["type", "host", "port"],
  properties: {
    type: { type: "string", enum: ["http", "socks5"] },
    host: { type: "string" },
    port: { type: "integer", minimum: 1, maximum: 65535 },
    username: { type: "string" },
    password: { type: "string" },
  },
} as const;

const PRIVACY_JSON_SCHEMA = {
  type: "object", additionalProperties: false, required: ["schemaVersion"],
  description: "Saved privacy request only. Omit privacy to preserve it; an explicit object replaces the entire policy. Include each choice to retain; schemaVersion:1 alone restores legacy behavior. Engine and network capability are checked at launch; masked WebRTC remains unavailable until public transport verification passes.",
  properties: {
    schemaVersion: { const: 1 },
    webrtc: { type: "string", enum: ["disabled", "masked", "real"] },
    fonts: { anyOf: [
      { type: "object", additionalProperties: false, required: ["mode"], properties: { mode: { const: "engine-default" } } },
      { type: "object", additionalProperties: false, required: ["mode", "regionSource", "presetRevision"], properties: {
        mode: { const: "region-preset" }, regionSource: { const: "proxy" }, presetRevision: { enum: [...FONT_PRESET_REVISIONS] },
      } },
      { type: "object", additionalProperties: false, required: ["mode", "regionSource", "country", "presetRevision"], properties: {
        mode: { const: "region-preset" }, regionSource: { const: "fixed" }, presetRevision: { enum: [...FONT_PRESET_REVISIONS] },
        country: { type: "string", pattern: `^(?:${FONT_PRESET_COUNTRIES.map(country => [...country].map(char => `[${char}${char.toLowerCase()}]`).join("")).join("|")})$`, description: "Supported fixed region, normalized to uppercase." },
      } },
    ] },
  },
} as const;

const FINGERPRINT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  description:
    "High-level fingerprint dimensions. The server derives a coherent UA / Client-Hints / WebGL / locale story from these — raw surfaces cannot be set individually. All fields optional; an incoherent combination is rejected (INVALID_INPUT).",
  properties: {
    privacy: PRIVACY_JSON_SCHEMA,
    device: {
      type: "string",
      enum: [...DEVICE_FAMILIES],
      description: "Device family to impersonate (see list_fingerprint_options).",
    },
    localeId: {
      type: "string",
      description: "Locale group id, e.g. 'en-US', 'de-DE' (see list_fingerprint_options).",
    },
    timezone: {
      type: "string",
      description: "IANA timezone; must belong to the chosen locale.",
    },
    timezonePolicy: {
      type: "string",
      enum: ["fixed", "proxy"],
      description: "fixed (default) preserves the saved timezone. proxy resolves it through the active complete route before launch; unavailable geography prevents launch. This does not change the chosen language.",
    },
    screen: {
      type: "object",
      required: ["width", "height"],
      properties: {
        width: { type: "integer", minimum: 1 },
        height: { type: "integer", minimum: 1 },
      },
    },
    hardwareConcurrency: { type: "integer", minimum: 1 },
    deviceMemory: { type: "number", minimum: 1 },
  },
} as const;

const NETWORK_JSON_SCHEMA = {
  description: "Explicit network route. Proxy IDs come from list_proxies. Ordinary HTTP/SOCKS5 exit; anonymous HTTP/HTTPS/SOCKS5 upstream. Changes apply next launch. System/PAC inheritance is unsupported for environments.",
  anyOf: [
    { type: "object", required: ["version", "mode", "instanceId"], additionalProperties: false, properties: {version:{const:1},mode:{const:"xray"},instanceId:{type:"string"}} },
    { type: "object", required: ["version", "mode"], additionalProperties: false, properties: { version: { const: 1 }, mode: { enum: ["direct", "app"] } } },
    { type: "object", required: ["version", "mode", "proxyId"], additionalProperties: false, properties: { version: { const: 1 }, mode: { const: "profile" }, proxyId: { type: "string" } } },
    { type: "object", required: ["version", "mode", "upstream", "exitProxyId"], additionalProperties: false, properties: {
      version: { const: 1 }, mode: { const: "chain" }, exitProxyId: { type: "string" }, upstream: { anyOf: [
        { type: "object", required: ["source"], additionalProperties: false, properties: { source: { const: "app" } } },
        { type: "object", required: ["source", "proxyId"], additionalProperties: false, properties: { source: { const: "catalog" }, proxyId: { type: "string" } } },
        { type: "object", required: ["source", "instanceId"], additionalProperties: false, properties: { source: { const: "xray" }, instanceId: { type: "string" } } },
      ] },
    } },
  ],
} as const;

const TOOL_DEFINITIONS = [
  { name: "get_profile_search", description: "Read this profile's saved default search choice, current launch application result and appliesOnNextLaunch. Does not launch a browser, open settings, send a search or mutate configuration. A pending/unverified result is not applied search.", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }, inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: { type: "string" } } } },
  {name:"list_xray_instances",description:"List independently enabled shared Xray instances and consumers. Selecting an instance never starts it. Manage lifecycle in the desktop UI.",inputSchema:{type:"object",properties:{}}},
  { name: "list_proxies", description: "List saved ordinary proxy IDs, protocols, addresses and authentication presence. Credentials are never returned. Manage proxy records in the desktop Proxy Management page.", inputSchema: { type: "object", properties: {} } },
  { name: "get_profile_network", description: "Read saved and running route summaries and whether a restart is needed. No credentials.", inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: { type: "string" } } } },
  { name: "test_profile_network", description: "Test the saved complete route against fixed public geo endpoints. Does not launch a browser or change routing. A stale result is not committed.", inputSchema: { type: "object", required: ["profile_id"], properties: { profile_id: { type: "string" } } } },
  {
    name: "list_profiles",
    description:
      "List all browser profiles available on this machine. Returns id, stable profile_number, name, tags, last opened, running state, and search (saved choice and current application result). Use profile_number to address an environment without copying its UUID.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_profile",
    description:
      "Create a new browser profile with an automatically assigned, non-reused profile_number. Only `name` is required; a coherent default fingerprint is generated. Optional search_provider is google, bing or duckduckgo; omission copies the current app default into this new profile. The response's saved search is pending until native application is confirmed at launch. Optionally pass a proxy, fingerprint knobs, or seed. Call list_fingerprint_options for fingerprint choices.",
    inputSchema: {
      type: "object",
      required: ["name"],
      additionalProperties: false,
      properties: {
        name: { type: "string", description: "Human-readable name" },
        notes: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        proxy: PROXY_JSON_SCHEMA,
        network: NETWORK_JSON_SCHEMA,
        fingerprint: FINGERPRINT_JSON_SCHEMA,
        seed: { type: "string", description: "Optional entropy seed for the native fingerprint noise." },
        search_provider: { type: "string", enum: [...SEARCH_PROVIDER_IDS], description: "Address-bar default search engine. Omit to snapshot the app default. Independent of the start page." },
      },
    },
  },
  {
    name: "launch_profile",
    description:
      "Launch a profile with its configured browser engine. Returns its endpoint and saved/current search application status. Idempotent when already running; it does not reapply a newly saved search choice to a live browser.",
    inputSchema: {
      type: "object",
      required: ["profile_id"],
      properties: { profile_id: { type: "string" } },
    },
  },
  {
    name: "close_profile",
    description: "Close a running profile. Cookies and state remain on disk.",
    inputSchema: {
      type: "object",
      required: ["profile_id"],
      properties: { profile_id: { type: "string" } },
    },
  },
  {
    name: "navigate",
    description: "Navigate the profile's browser to a URL. Waits for page load.",
    inputSchema: {
      type: "object",
      required: ["profile_id", "url"],
      properties: {
        profile_id: { type: "string" },
        url: { type: "string", format: "uri" },
      },
    },
  },
  {
    name: "click",
    description:
      "Click an element by CSS selector. The selector must be precise — call extract first to inspect the page accessibility tree, then derive a selector from it.",
    inputSchema: {
      type: "object",
      required: ["profile_id", "selector"],
      properties: {
        profile_id: { type: "string" },
        selector: {
          type: "string",
          description: "CSS selector, e.g. 'button[type=submit]' or 'input[name=email]'",
        },
      },
    },
  },
  {
    name: "type",
    description: "Type text into an input element by CSS selector.",
    inputSchema: {
      type: "object",
      required: ["profile_id", "selector", "text"],
      properties: {
        profile_id: { type: "string" },
        selector: { type: "string", description: "CSS selector for the input element" },
        text: { type: "string" },
      },
    },
  },
  {
    name: "extract",
    description:
      "Snapshot the current page: returns the URL, title, and a trimmed accessibility tree. The calling LLM is responsible for parsing this into whatever structured data it needs. MultiZen does not call any external API.",
    inputSchema: {
      type: "object",
      required: ["profile_id"],
      properties: {
        profile_id: { type: "string" },
      },
    },
  },
  {
    name: "screenshot",
    description: "Capture a PNG screenshot of the current viewport. Returns base64.",
    inputSchema: {
      type: "object",
      required: ["profile_id"],
      properties: { profile_id: { type: "string" } },
    },
  },
  {
    name: "update_profile",
    description:
      "Update a profile's name, notes, tags, proxy, fingerprint or search_provider. Omitted fields stay unchanged. search_provider accepts google, bing, duckduckgo, or null to cancel MultiZen search management while preserving the browser's current default. Running profiles apply saved choices on next launch; search separates saved/current state. Set proxy to null to remove it. Proxy credentials are never returned.",
    inputSchema: {
      type: "object",
      required: ["profile_id"],
      additionalProperties: false,
      properties: {
        profile_id: { type: "string" },
        name: { type: "string" },
        notes: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        proxy: {
          description: "Proxy object to set, or null to clear. Omit to leave unchanged.",
          anyOf: [PROXY_JSON_SCHEMA, { type: "null" }],
        },
        network: NETWORK_JSON_SCHEMA,
        fingerprint: FINGERPRINT_JSON_SCHEMA,
        search_provider: { description: "Omit to keep the saved choice; null stops management; a supported ID adopts that choice on next launch.", anyOf: [{ type: "string", enum: [...SEARCH_PROVIDER_IDS] }, { type: "null" }] },
      },
    },
  },
  {
    name: "delete_profile",
    description:
      "Permanently delete a profile and its on-disk data (cookies, Chromium state, installed extensions). Closes the browser first if it's running. This cannot be undone.",
    inputSchema: {
      type: "object",
      required: ["profile_id"],
      properties: { profile_id: { type: "string" } },
    },
  },
  {
    name: "list_fingerprint_options",
    description:
      "List the valid fingerprint building blocks: device families (with their real screen sizes) and locale groups (locale, country, plausible timezones). Use these values for the `device`, `localeId`, `timezone`, and `screen` fields of create_profile / update_profile.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "evaluate_js",
    description:
      "Evaluate a JavaScript expression in the page and return the result by value. Runs via Runtime.evaluate without enabling the Runtime domain (stealth-safe).",
    inputSchema: {
      type: "object",
      required: ["profile_id", "expression"],
      properties: {
        profile_id: { type: "string" },
        expression: { type: "string", description: "JavaScript expression to evaluate" },
        sessionId: { type: "string" },
      },
    },
  },
  {
    name: "wait_for_selector",
    description:
      "Poll the page until an element matching the CSS selector exists, or the timeout elapses. Returns { found, selector }. Uses Runtime.evaluate polling (no domain enable).",
    inputSchema: {
      type: "object",
      required: ["profile_id", "selector"],
      properties: {
        profile_id: { type: "string" },
        selector: { type: "string", description: "CSS selector to wait for" },
        timeout_ms: { type: "integer", minimum: 1, description: "Wait budget in ms (default 30000)" },
        sessionId: { type: "string" },
      },
    },
  },
  {
    name: "list_tabs",
    description: "List open targets (tabs/pages) via Target.getTargets.",
    inputSchema: {
      type: "object",
      required: ["profile_id"],
      properties: { profile_id: { type: "string" }, sessionId: { type: "string" } },
    },
  },
  {
    name: "activate_tab",
    description: "Bring a tab to the foreground via Target.activateTarget.",
    inputSchema: {
      type: "object",
      required: ["profile_id", "target_id"],
      properties: {
        profile_id: { type: "string" },
        target_id: { type: "string", description: "Target id from list_tabs" },
        sessionId: { type: "string" },
      },
    },
  },
  {
    name: "close_tab",
    description: "Close a tab via Target.closeTarget.",
    inputSchema: {
      type: "object",
      required: ["profile_id", "target_id"],
      properties: {
        profile_id: { type: "string" },
        target_id: { type: "string", description: "Target id from list_tabs" },
        sessionId: { type: "string" },
      },
    },
  },
  {
    name: "wait_for_navigation",
    description:
      "Wait until the page finishes loading (document.readyState === 'complete'), or the timeout elapses. Returns { loaded }. Polls via Runtime.evaluate (no domain enable).",
    inputSchema: {
      type: "object",
      required: ["profile_id"],
      properties: {
        profile_id: { type: "string" },
        timeout_ms: { type: "integer", minimum: 1, description: "Wait budget in ms (default 30000)" },
        sessionId: { type: "string" },
      },
    },
  },
  {
    name: "wait_for_load",
    description:
      "Alias of wait_for_navigation: wait until document.readyState === 'complete' or the timeout elapses. Returns { loaded }.",
    inputSchema: {
      type: "object",
      required: ["profile_id"],
      properties: {
        profile_id: { type: "string" },
        timeout_ms: { type: "integer", minimum: 1, description: "Wait budget in ms (default 30000)" },
        sessionId: { type: "string" },
      },
    },
  },
  {
    name: "cdp_send",
    description:
      "OPT-IN (requires MULTIZEN_MCP_ALLOW_RAW_CDP=1; off by default — prefer the curated tools). Send a raw Chrome DevTools Protocol command (stealth-safe). Any domain this call had to enable is auto-disabled afterwards so the anti-detect baseline is preserved; domains enabled at connect (Page) are never touched. On anti-detect engines, enabling a DCHECK-sensitive domain (Runtime/Network) is refused — use the convenience wrappers (evaluate_js, get_cookies, …) which need no enable. For safety, host-reaching and cross-origin-secret methods (IO.read, Fetch.*, Storage.getCookies, …) and privileged/local URL schemes (file:/chrome:/devtools:/view-source:) are rejected.",
    inputSchema: {
      type: "object",
      required: ["profile_id", "method"],
      properties: {
        profile_id: { type: "string" },
        method: { type: "string", description: "CDP method, e.g. 'Runtime.evaluate'" },
        params: { type: "object", description: "CDP command params" },
        sessionId: { type: "string", description: "Optional flattened CDP sessionId for a sub-target" },
      },
    },
  },
  {
    name: "get_cookies",
    description:
      "Get cookies for one or more URLs via Network.getCookies (no Network.enable needed). `urls` is REQUIRED and non-empty — the scope must be explicit; dumping the entire cookie store is not allowed.",
    inputSchema: {
      type: "object",
      required: ["profile_id", "urls"],
      properties: {
        profile_id: { type: "string" },
        urls: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Required non-empty list of URLs to scope the cookie read to.",
        },
        sessionId: { type: "string" },
      },
    },
  },
  {
    name: "set_cookies",
    description:
      "Set one or more cookies via Network.setCookies (no Network.enable needed). Each cookie needs at least name and value; CDP fields like url, domain, path, expires, httpOnly, secure, sameSite are also accepted.",
    inputSchema: {
      type: "object",
      required: ["profile_id", "cookies"],
      properties: {
        profile_id: { type: "string" },
        cookies: {
          type: "array",
          items: {
            type: "object",
            required: ["name", "value"],
            properties: {
              name: { type: "string" },
              value: { type: "string" },
              url: { type: "string" },
              domain: { type: "string" },
              path: { type: "string" },
            },
          },
        },
        sessionId: { type: "string" },
      },
    },
  },
  {
    name: "new_tab",
    description:
      "Open a new tab via Target.createTarget. Defaults to about:blank if no url is given. Rejects file:/chrome:/devtools:/view-source: URLs.",
    inputSchema: {
      type: "object",
      required: ["profile_id"],
      properties: {
        profile_id: { type: "string" },
        url: { type: "string", description: "URL to open (default about:blank)" },
        sessionId: { type: "string" },
      },
    },
  },
];

/** Coherent, non-secret view of a fingerprint for tool responses. */
function fingerprintSummary(fp: FingerprintConfig): {
  device: string;
  locale: string;
  timezone: string;
  timezonePolicy: "fixed" | "proxy";
  identityRevision?: number;
  screen: { width: number; height: number };
  userAgent: string;
  /** Saved request, never an assertion that a running browser applied it. */
  privacy?: BrowserPrivacyPolicyV1;
} {
  return {
    device: fp.device,
    locale: fp.locale,
    timezone: fp.timezone,
    timezonePolicy: fp.timezonePolicy ?? "fixed",
    ...(fp.identity ? { identityRevision: fp.identity.revision } : {}),
    screen: fp.screen,
    userAgent: fp.userAgent,
    ...(fp.privacy !== undefined ? { privacy: parseBrowserPrivacyPolicy(fp.privacy) } : {}),
  };
}

/**
 * Proxy view safe to return to an MCP caller: NEVER echo username/password.
 * Redacting the response also defeats the `update_profile {name}`-only
 * password read-back (a caller must never learn a stored proxy's secret it
 * didn't itself just set).
 */
function redactedProxy(
  proxy: ProxyConfig | null | undefined,
): { type: string; host: string; port: number; hasAuth: boolean } | null {
  if (!proxy) return null;
  return {
    type: proxy.type,
    host: proxy.host,
    port: proxy.port,
    hasAuth: Boolean(proxy.username || proxy.password),
  };
}

function summarize(result: unknown): string {
  if (typeof result === "string") return `text result (${result.length} characters)`;
  if (result && typeof result === "object") {
    const keys = Object.keys(result).slice(0, 5).join(", ");
    return `keys: ${keys}`;
  }
  return String(result);
}

function ok(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

/** Both formats contain the same bounded report. Keep legacy browser replies
 * unchanged; old MCP clients can continue reading the text representation. */
function reportOk(data: unknown) {
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw Object.assign(new Error("Invalid report response"), { code: "INVALID_REPORT_RESPONSE" });
  const text = JSON.stringify(data);
  if (Buffer.byteLength(text, "utf8") > MAX_REPORT_RESPONSE_BYTES)
    throw Object.assign(new Error("Report exceeds response limit"), { code: "REPORT_RESPONSE_TOO_LARGE" });
  return { content: [{ type: "text" as const, text }], structuredContent: data as Record<string, unknown> };
}

function err(code: string, message: string) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: { code, message } }),
      },
    ],
  };
}

function assertProfileExists(pm: ProfileManager, id: string): void {
  const p = pm.get(id);
  if (!p) throw new Error(`Profile ${id} not found`);
}

function assertProfileRunning(driver: BrowserDriver, id: string): void {
  if (!driver.isRunning(id)) {
    throw new Error(`Profile ${id} is not running. Call launch_profile first.`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Transient CDP failures raised while a target is mid-navigation: the V8
 * execution context is torn down and recreated, so an in-flight Runtime.evaluate
 * can reject even though the page is perfectly fine a moment later. These are
 * safe to swallow and retry; any other error is a genuine failure (e.g. an
 * invalid selector expression) and must surface immediately.
 */
const TRANSIENT_NAVIGATION_ERROR =
  /execution context was destroyed|Cannot find context|Inspected target (navigated|closed)|No execution context/i;

function isTransientNavigationError(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e);
  return TRANSIENT_NAVIGATION_ERROR.test(message);
}

/**
 * Poll `check` on a fixed 150ms backoff until it returns true or the budget is
 * exhausted. Returns the final boolean rather than throwing so wait_* tools
 * can report a clean `{ found/loaded: false }` on a normal timeout.
 *
 * Scoped retry: transient navigation errors (execution context destroyed while
 * the page reloads) are swallowed and retried until the budget runs out — never
 * masking real errors, which propagate immediately. If only transient errors
 * are seen right up to the deadline, a clear timeout error is thrown so the
 * caller is not told the page settled when it never did.
 */
async function pollUntil(check: () => Promise<boolean>, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  let lastTransient: Error | undefined;
  for (;;) {
    try {
      if (await check()) return true;
      lastTransient = undefined; // a clean check ran: not stuck on a transient error
    } catch (e) {
      if (!isTransientNavigationError(e)) throw e;
      lastTransient = e instanceof Error ? e : new Error(String(e));
    }
    if (Date.now() >= deadline) {
      if (lastTransient) {
        throw new Error(
          `Timed out after ${budgetMs}ms waiting for the page to settle; ` +
            `last transient navigation error: ${lastTransient.message}`,
        );
      }
      return false;
    }
    await sleep(150);
  }
}
