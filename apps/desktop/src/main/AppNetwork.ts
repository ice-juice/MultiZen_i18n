import electronUpdater from "electron-updater";
import { normalizeAppProxyUrl, isAppProxyMode, type AppSettings } from "@multizen/settings-store";
import type { ProxyConfig } from "electron";

export type AppNetworkSettings = Pick<AppSettings, "appProxyMode" | "appProxyUrl">;

/** Use electron-updater's public session accessor so metadata, differential
 * updates, installers, engine manifests, hashes and archives share one route.
 * Never touch the default renderer session or per-profile browser proxies. */
export function appNetworkSession(): Electron.Session {
  return electronUpdater.autoUpdater.netSession;
}

export function appProxyConfig(settings: AppNetworkSettings): ProxyConfig {
  if (!isAppProxyMode(settings.appProxyMode)) throw Object.assign(new Error("Invalid proxy mode"), { errorCode: "APP_PROXY_INVALID" });
  if (settings.appProxyMode !== "manual") return { mode: settings.appProxyMode };
  const endpoint = normalizeAppProxyUrl(settings.appProxyUrl);
  if (!endpoint) throw Object.assign(new Error("Proxy endpoint required"), { errorCode: "APP_PROXY_INVALID" });
  return { mode: "fixed_servers", proxyRules: endpoint, proxyBypassRules: "<-loopback>" };
}

export async function applyAppProxy(settings: AppNetworkSettings): Promise<void> {
  await appNetworkSession().setProxy(appProxyConfig(settings));
  // Do not close active sockets: ongoing downloads must retain their progress.
}

export async function initializeAppProxy(settings: AppNetworkSettings): Promise<void> {
  try { await applyAppProxy(settings); }
  catch (error) {
    if ((error as { errorCode?: string }).errorCode !== "APP_PROXY_INVALID") throw error;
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
