import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import CDP from "chrome-remote-interface";
import {
  getSearchProviderDefinition, isSearchProviderId, SEARCH_PROVIDERS,
  type SearchApplicationResult, type SearchProviderId, type StoredSearchConfig,
} from "@multizen/types";

export const CHROMIUM_SEARCH_ADAPTER_VERSION = "native-settings-v2";
const SETTINGS_URL = "chrome://settings/searchEngines";
/** ChoiceMadeLocation.SEARCH_ENGINE_SETTINGS, read from the pinned resources.pak. */
const SEARCH_ENGINE_SETTINGS = 1;
const KNOWN_FILES = {
  "chrome.exe": "03f53661a5c47e7b0a661bee2bce8a0d302b7a60834c328df417561fa0636d80",
  "chrome.dll": "ed7009a70d76fa4da222a5b37c34012d77fcc04092ef8df5fb572062940fa4dd",
  "resources.pak": "0c8ae2a6c432f088dc995efc6023eb31f4f665475b14a187fed8fda12e9d19b6",
} as const;

export interface ChromiumSearchEntry {
  modelIndex: number;
  /** Stable within one profile, unlike modelIndex which changes with list ordering. */
  id?: number;
  name: string;
  keyword: string;
  url: string;
  default: boolean;
  canBeDefault: boolean;
}
export interface ChromiumSearchList {
  defaults: ChromiumSearchEntry[];
  actives: ChromiumSearchEntry[];
  others: ChromiumSearchEntry[];
  extensions?: ChromiumSearchEntry[];
}
export interface ChromiumSearchClient {
  read(): Promise<ChromiumSearchList>;
  add(input: { name: string; keyword: string; url: string }): Promise<void>;
  setDefault(modelIndex: number): Promise<void>;
}

const entries = (list: ChromiumSearchList): ChromiumSearchEntry[] => [
  ...list.defaults, ...list.actives, ...list.others, ...(list.extensions ?? []),
];
const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const expectedUrl = (id: SearchProviderId): string => getSearchProviderDefinition(id).searchUrl.replace("{searchTerms}", "%s");

/** Read the running browser's protocol product, never a fingerprint/user-agent string. */
export async function readChromiumSearchVersion(
  readVersion: () => Promise<unknown>,
  timeoutMs = 3000,
): Promise<string | undefined> {
  try {
    const response = await bounded(readVersion(), timeoutMs);
    if (!response || typeof response !== "object") return undefined;
    const product = (response as { product?: unknown }).product;
    return typeof product === "string" ? /^(?:Chrome|Chromium|HeadlessChrome)\/(\d+\.\d+\.\d+\.\d+)$/.exec(product)?.[1] : undefined;
  } catch { return undefined; }
}

/** Exact templates exclude lookalike domains, extra query parameters and injected fragments. */
export function searchProviderFromTemplate(url: string): SearchProviderId | undefined {
  return SEARCH_PROVIDERS.find(provider => expectedUrl(provider.id) === url)?.id;
}
function actual(entry: ChromiumSearchEntry | undefined): Partial<SearchApplicationResult> {
  return entry ? { actualName: entry.name, actualSearchUrl: entry.url, actualProvider: searchProviderFromTemplate(entry.url) } : {};
}
function errorCode(error: unknown): string {
  return error instanceof Error && /^SEARCH_[A-Z_]+$/.test(error.message) ? error.message : "SEARCH_APPLY_FAILED";
}
function sameEntry(a: ChromiumSearchEntry, b: ChromiumSearchEntry): boolean {
  return (a.id === undefined || b.id === undefined || a.id === b.id) && a.keyword === b.keyword && a.url === b.url;
}

/** Browser-independent orchestration, tested against stateful native-service substitutes. */
export async function applyChromiumSearchWithClient(
  client: ChromiumSearchClient,
  provider: SearchProviderId,
  options: { timeoutMs?: number; initializationTimeoutMs?: number; pollMs?: number } = {},
): Promise<SearchApplicationResult> {
  let deadline = Date.now() + (options.initializationTimeoutMs ?? options.timeoutMs ?? 30000);
  const poll = options.pollMs ?? 100;
  const base: SearchApplicationResult = { state: "pending", requestedProvider: provider, adapterVersion: CHROMIUM_SEARCH_ADAPTER_VERSION, capability: "configuration-proven" };
  const result = (state: SearchApplicationResult["state"], extra: Partial<SearchApplicationResult> = {}): SearchApplicationResult => ({ ...base, ...extra, state, checkedAt: new Date().toISOString() });
  let previous: ChromiumSearchEntry | undefined;
  let selected: ChromiumSearchEntry | undefined;
  const requireTime = (): void => { if (Date.now() >= deadline) throw new Error("SEARCH_MODEL_TIMEOUT"); };
  const readUntil = async (predicate: (items: ChromiumSearchEntry[]) => boolean): Promise<ChromiumSearchEntry[]> => {
    for (;;) {
      requireTime();
      const items = entries(await client.read());
      if (predicate(items)) return items;
      await delay(poll);
    }
  };
  try {
    // The native model initially resolves [] while its database is still loading.
    let items = await readUntil(items => items.length > 0);
    // Startup template loading and mutations have independent budgets. Slow
    // first-run database initialization must not consume the write/readback budget.
    deadline = Date.now() + (options.timeoutMs ?? 10000);
    previous = items.find(entry => entry.default);
    const url = expectedUrl(provider);
    if (previous?.url === url) return result("applied", actual(previous));
    selected = items.find(entry => entry.url === url && entry.canBeDefault);
    if (!selected) {
      const definition = getSearchProviderDefinition(provider);
      let keyword = definition.keyword;
      for (let suffix = 2; items.some(entry => entry.keyword === keyword); suffix++) keyword = `${definition.keyword}-${suffix}`;
      requireTime();
      // Exactly one attempt: an uncertain completion is observed, never blindly replayed.
      await client.add({ name: definition.name, keyword, url });
      items = await readUntil(items => items.some(entry => entry.keyword === keyword && entry.url === url && entry.canBeDefault));
      selected = items.find(entry => entry.keyword === keyword && entry.url === url && entry.canBeDefault)!;
    }
    // Refresh dynamic indices immediately before mutating the default.
    items = entries(await client.read());
    const current = items.find(entry => sameEntry(entry, selected!) && entry.canBeDefault);
    if (!current) throw new Error("SEARCH_ENTRY_CHANGED");
    requireTime();
    await client.setDefault(current.modelIndex);
    items = await readUntil(items => items.some(entry => entry.default && sameEntry(entry, current)));
    return result("applied", actual(items.find(entry => entry.default)));
  } catch (error) {
    let current: ChromiumSearchEntry | undefined;
    try {
      const items = entries(await client.read());
      current = items.find(entry => entry.default);
      // A lost acknowledgement may still have succeeded. Readback is the authority.
      if (current?.url === expectedUrl(provider)) return result("applied", actual(current));
      // A different value may be a concurrent user change. No rollback can safely
      // infer ownership from a stale modelIndex; retain and report the actual value.
    } catch { current = undefined; }
    return result("failed", { ...actual(current), reasonCode: errorCode(error) });
  }
}

const capabilityCache = new Map<string, Promise<boolean>>();
export async function isKnownChromiumSearchBinary(binaryPath: string, version: string | null | undefined): Promise<boolean> {
  if (process.platform !== "win32" || process.arch !== "x64" || basename(binaryPath).toLowerCase() !== "chrome.exe" || !["146.0.7680.177", "146.0.7680.177.5"].includes(version ?? "")) return false;
  try {
    const directory = dirname(binaryPath);
    const paths = Object.keys(KNOWN_FILES).map(name => join(directory, name));
    // A same-version modified binary is not the candidate we verified.
    const signatures = await Promise.all(paths.map(async path => { const info = await stat(path); return `${path}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`; }));
    const key = signatures.join("|");
    let cached = capabilityCache.get(key);
    if (!cached) {
      cached = (async () => {
        for (const [name, expected] of Object.entries(KNOWN_FILES)) {
          const hash = createHash("sha256");
          for await (const chunk of createReadStream(join(directory, name))) hash.update(chunk);
          if (hash.digest("hex") !== expected) return false;
        }
        return true;
      })();
      // Keep only a small session cache; don't persist success across app runs.
      if (capabilityCache.size >= 8) capabilityCache.clear();
      capabilityCache.set(key, cached);
    }
    return await cached;
  } catch { return false; }
}

async function bounded<T>(operation: Promise<T>, timeout = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("SEARCH_NATIVE_TIMEOUT")), timeout); })]); }
  finally { clearTimeout(timer); }
}

/**
 * A timed-out target acquisition can finish later. Keep its creation promise
 * owned and do not disconnect its client until the resulting target is closed.
 * The caller has a bounded wait; a late completion drains in the background.
 */
export async function cleanupOwnedSearchPage(
  creation: Promise<{ isClosed(): boolean; close(options?: { runBeforeUnload: boolean }): Promise<unknown> }> | undefined,
  browser: { close(): Promise<unknown> } | undefined,
  timeoutMs = 5000,
): Promise<boolean> {
  const cleanup = (async () => {
    try {
      const page = await creation;
      if (page && !page.isClosed()) await page.close({ runBeforeUnload: false });
    } finally {
      await browser?.close();
    }
  })();
  // A stalled acquisition can only be cleaned once it resolves or the browser
  // disconnects. Retaining this handler avoids both unhandled rejections and
  // disconnect-before-late-close, without blocking environment startup forever.
  void cleanup.catch(() => {});
  try { await bounded(cleanup, timeoutMs); return true; }
  catch { return false; }
}

export interface ChromiumSearchConnection {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any>;
  close(): Promise<unknown>;
}

function localControlUrl(value: string, protocols: readonly string[]): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("SEARCH_CONTROL_ENDPOINT_INVALID"); }
  if (!protocols.includes(url.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.username || url.password || !url.port) throw new Error("SEARCH_CONTROL_ENDPOINT_INVALID");
  return url;
}

/** Only the browser socket is connected; existing page initialization is irrelevant. */
export async function connectChromiumSearchControl(endpoint: string): Promise<ChromiumSearchConnection> {
  const url = localControlUrl(endpoint, ["http:", "ws:"]);
  let socketUrl = url;
  if (url.protocol === "http:") {
    // CRI uses Node's direct local HTTP transport, never the app download proxy.
    const version = await bounded(CDP.Version({ host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port) }));
    socketUrl = localControlUrl(version.webSocketDebuggerUrl, ["ws:"]);
    if (socketUrl.port !== url.port) throw new Error("SEARCH_CONTROL_ENDPOINT_INVALID");
  }
  if (!socketUrl.pathname.startsWith("/devtools/browser/")) throw new Error("SEARCH_CONTROL_ENDPOINT_INVALID");
  const connecting = CDP({ target: socketUrl.href, local: true });
  try { return await bounded(connecting, 10000); }
  catch (error) {
    // Retain ownership if the socket handshake finishes after the deadline.
    void connecting.then(client => client.close()).catch(() => {});
    throw error;
  }
}

/** Serialized into only the owned settings target; intentionally has no module captures. */
async function nativeSearchOperation(request: Record<string, unknown>): Promise<unknown> {
    function find(root: Document | ShadowRoot): Element | undefined {
      const match = root.querySelector("settings-search-engines-page");
      if (match) return match;
      for (const child of root.querySelectorAll("*")) {
        if (child.shadowRoot) { const nested = find(child.shadowRoot); if (nested) return nested; }
      }
      return undefined;
    }
    const element = find(document);
    const proxy = (element as unknown as { browserProxy_?: {
      getSearchEnginesList(): Promise<ChromiumSearchList>;
      validateSearchEngineInput(field: string, value: string): Promise<boolean>;
      searchEngineEditStarted(index: number): void;
      searchEngineEditCancelled(): void;
      searchEngineEditCompleted(name: string, keyword: string, url: string, suggestionsUrl: string): void;
      setDefaultSearchEngine(index: number, location: number, guest: boolean): void;
    } } | undefined)?.browserProxy_;
    if (!proxy) {
      if (request.action === "read") return { defaults: [], actives: [], others: [] };
      throw new Error("SEARCH_MODEL_NOT_READY");
    }
    if (request.action === "read") return proxy.getSearchEnginesList();
    if (request.action === "default") { const args = request as Record<string, unknown>; proxy.setDefaultSearchEngine(args.index as number, args.location as number, false); return; }
    const { name, keyword, url } = request as unknown as { name: string; keyword: string; url: string };
    proxy.searchEngineEditStarted(-1);
    const valid = await Promise.all([
      proxy.validateSearchEngineInput("searchEngine", name),
      proxy.validateSearchEngineInput("keyword", keyword),
      proxy.validateSearchEngineInput("queryUrl", url),
    ]);
    if (valid.some(value => !value)) { proxy.searchEngineEditCancelled(); throw new Error("SEARCH_ENTRY_INVALID"); }
    proxy.searchEngineEditCompleted(name, keyword, url, "");
}

function nativeClient(connection: ChromiumSearchConnection, sessionId: string): ChromiumSearchClient {
  let modelReady = false;
  const run = async <T>(action: "read" | "add" | "default", input: Record<string, unknown> = {}): Promise<T> => {
    let response: any;
    try {
      response = await bounded(connection.send("Runtime.evaluate", {
        expression: `(${nativeSearchOperation.toString()})(${JSON.stringify({ ...input, action })})`,
        awaitPromise: true, returnByValue: true,
      }, sessionId));
    } catch (error) {
      // Page.navigate acknowledges before the settings document commits. Only
      // its initial read-only readiness checks may cross that context switch.
      // Once the model is ready, an uncertain mutation is never replayed.
      if (action === "read" && !modelReady && error instanceof Error
        && /Execution context was destroyed|Cannot find (?:default execution )?context|Cannot find context with specified id/i.test(error.message)) {
        return { defaults: [], actives: [], others: [] } as T;
      }
      throw error;
    }
    if (response.exceptionDetails) {
      const description = response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? "";
      throw new Error(/\bSEARCH_[A-Z_]+\b/.exec(description)?.[0] ?? "SEARCH_APPLY_FAILED");
    }
    const value = response.result?.value;
    if (action === "read" && value && entries(value as ChromiumSearchList).length > 0) modelReady = true;
    return value as T;
  };
  return { read: () => run<ChromiumSearchList>("read"), add: input => run<void>("add", input), setDefault: index => run<void>("default", { index, location: SEARCH_ENGINE_SETTINGS }) };
}

/** Own exactly one background target and one client; never attach to user pages. */
export async function applyChromiumSearchWithConnection(connection: ChromiumSearchConnection, provider: SearchProviderId): Promise<SearchApplicationResult> {
  let creation: Promise<{ isClosed(): boolean; close(): Promise<unknown> }> | undefined;
  let result: SearchApplicationResult;
  try {
    const created = connection.send("Target.createTarget", { url: "about:blank", background: true });
    creation = created.then(({ targetId }) => ({ isClosed: () => false, close: () => connection.send("Target.closeTarget", { targetId }) }));
    const { targetId } = await bounded(created);
    const { sessionId } = await bounded(connection.send("Target.attachToTarget", { targetId, flatten: true }));
    const navigation = await bounded(connection.send("Page.navigate", { url: SETTINGS_URL }, sessionId));
    if (navigation.errorText) throw new Error("SEARCH_APPLY_FAILED");
    result = await applyChromiumSearchWithClient(nativeClient(connection, sessionId), provider);
  } catch (error) {
    result = { state: "failed", requestedProvider: provider, adapterVersion: CHROMIUM_SEARCH_ADAPTER_VERSION,
      capability: "configuration-proven", reasonCode: errorCode(error), checkedAt: new Date().toISOString() };
  } finally {
    // CRI.close disconnects only this client. The target promise is retained so
    // a late creation is closed before disconnect, with bounded caller waiting.
    if (!(await cleanupOwnedSearchPage(creation, connection))) result = { ...result!, state: "failed", reasonCode: "SEARCH_SETTINGS_CLEANUP_FAILED" };
  }
  return result;
}

/** Applies before the driver exposes the environment to the UI or MCP. */
export async function applyChromiumSearchProvider(input: {
  cdpEndpoint: string;
  binaryPath: string;
  engineVersion?: string | null;
  profile: StoredSearchConfig;
}): Promise<SearchApplicationResult> {
  const base = { engineVersion: input.engineVersion ?? undefined, adapterVersion: CHROMIUM_SEARCH_ADAPTER_VERSION, checkedAt: new Date().toISOString() };
  if (input.profile.searchProviderManaged !== true) return { ...base, state: "unmanaged" };
  if (!isSearchProviderId(input.profile.searchProvider)) return { ...base, state: "failed", reasonCode: "SEARCH_PROVIDER_INVALID" };
  const requestedProvider = input.profile.searchProvider;
  if (!(await isKnownChromiumSearchBinary(input.binaryPath, input.engineVersion))) return { ...base, state: "unverified", requestedProvider, capability: "unknown", reasonCode: "SEARCH_ENGINE_UNVERIFIED" };
  try {
    const connection = await connectChromiumSearchControl(input.cdpEndpoint);
    return { ...base, ...await applyChromiumSearchWithConnection(connection, requestedProvider) };
  } catch (error) {
    return { ...base, state: "failed", requestedProvider, capability: "configuration-proven", reasonCode: errorCode(error) };
  }
}
