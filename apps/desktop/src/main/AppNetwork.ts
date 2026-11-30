import electronUpdater from "electron-updater";
import { normalizeAppProxyUrl, isAppProxyMode, type AppSettings } from "@multizen/settings-store";
import type { ProxyConfig } from "electron";
import { networkError, normalizeProxyEndpoint } from "@multizen/types";
import type { ProxyEndpoint } from "@multizen/types";

export type AppNetworkSettings = Pick<AppSettings, "appProxyMode" | "appProxyUrl"> & { appProxyId?: string };
let catalogResolver: ((id: string) => ProxyEndpoint) | undefined;
export function setAppProxyCatalogResolver(resolve: (id: string) => ProxyEndpoint): void { catalogResolver = resolve; }

/** Shared by application requests and profile-route planning. No credentials in URL. */
export function applicationProxyEndpoint(settings: AppNetworkSettings): ProxyEndpoint | null {
  if (settings.appProxyMode === "direct") return null;
  if (settings.appProxyMode === "system") throw networkError("NETWORK_SYSTEM_UNSUPPORTED");
  if (settings.appProxyMode === "catalog") {
    if (!settings.appProxyId || !catalogResolver) throw networkError("APP_PROXY_INVALID");
    const endpoint = normalizeProxyEndpoint(catalogResolver(settings.appProxyId));
    if (endpoint.username || endpoint.password) throw networkError("PROXY_UPSTREAM_AUTH_UNSUPPORTED");
    return endpoint;
  }
  if (settings.appProxyMode !== "manual") throw networkError("APP_PROXY_INVALID");
  const text = normalizeAppProxyUrl(settings.appProxyUrl);
  if (!text) throw networkError("APP_PROXY_INVALID");
  const url = new URL(text);
  // URL strips protocol-default ports, which remain valid explicit endpoints.
  return normalizeProxyEndpoint({ type: url.protocol.slice(0, -1), host: url.hostname, port: Number(url.port || (url.protocol === "https:" ? 443 : 80)) });
}

/** Use electron-updater's public session accessor so metadata, differential
 * updates, installers, engine manifests, hashes and archives share one route.
 * Never touch the default renderer session or per-profile browser proxies. */
export function appNetworkSession(): Electron.Session {
  return electronUpdater.autoUpdater.netSession;
}

export function appProxyConfig(settings: AppNetworkSettings): ProxyConfig {
  if (!isAppProxyMode(settings.appProxyMode)) throw Object.assign(new Error("Invalid proxy mode"), { errorCode: "APP_PROXY_INVALID" });
  if (settings.appProxyMode === "system" || settings.appProxyMode === "direct") return { mode: settings.appProxyMode };
  const endpoint = applicationProxyEndpoint(settings)!;
  const host = endpoint.host.includes(":") ? `[${endpoint.host}]` : endpoint.host;
  return { mode: "fixed_servers", proxyRules: `${endpoint.type}://${host}:${endpoint.port}`, proxyBypassRules: "<-loopback>" };
}

export async function applyAppProxy(settings: AppNetworkSettings): Promise<void> {
  await appNetworkSession().setProxy(appProxyConfig(settings));
  // Do not close active sockets: ongoing downloads must retain their progress.
}

export async function initializeAppProxy(settings: AppNetworkSettings): Promise<void> {
  try { await applyAppProxy(settings); }
  catch (error) {
    if (!['APP_PROXY_INVALID', 'PROXY_NOT_FOUND', 'PROXY_SECRET_UNAVAILABLE', 'PROXY_UPSTREAM_AUTH_UNSUPPORTED', 'PROXY_CONFIG_INVALID'].includes((error as { errorCode?: string }).errorCode ?? "")) throw error;
    // A damaged manual setting must not bypass the requested proxy. Keep the
    // shell usable so it can be repaired, with network requests failing closed.
    await appNetworkSession().setProxy({ mode: "fixed_servers", proxyRules: "http://127.0.0.1:1", proxyBypassRules: "<-loopback>" });
  }
}

export function appFetch(url: string, options: RequestInit = {}): Promise<Response> {
  return appNetworkSession().fetch(url, options);
}

/** Probe only a fixed update endpoint; the renderer cannot supply arbitrary URLs. */
export async function testAppProxy(): Promise<{ latencyMs: number }> {
  const started = Date.now();
  try {
    const response = await appFetch("https://api.github.com/repos/multizenteam/multizen-browser/releases/latest", {
      headers: { accept: "application/vnd.github+json" },
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { latencyMs: Date.now() - started };
  } catch {
    throw Object.assign(new Error("Update endpoint connection failed"), { errorCode: "APP_PROXY_TEST_FAILED" });
  }
}
