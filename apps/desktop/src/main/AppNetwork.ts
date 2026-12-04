import electronUpdater from "electron-updater";
import { normalizeAppProxyUrl, isAppProxyMode, type AppSettings } from "@multizen/settings-store";
import type { ProxyConfig } from "electron";
import { networkError, normalizeProxyEndpoint } from "@multizen/types";
import type { ProxyEndpoint } from "@multizen/types";
import { net, session } from "electron";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import type { VlessRuntimeService, XrayLease } from "./xray/VlessRuntimeService";
import { startRouteBridge, type BridgeHandle } from "./socks5Bridge";
import { randomUUID } from "node:crypto";
import type { AppProxyTestResult } from "../shared/appNetwork";
import { APPLICATION_LATEST_RELEASE_API } from "../shared/releaseSource";

export type AppNetworkSettings = Pick<AppSettings, "appProxyMode" | "appProxyUrl"> & {
  appProxyId?: string;
  appXrayInstanceId?: string;
};
let runtime: VlessRuntimeService | undefined;
let selected: { session: Electron.Session; id: string; generation: string } | undefined;
let unavailable = false;
let networkRevision = randomUUID();
let networkChange = new AbortController();
let networkChanging = false;
const networkListeners = new Set<() => void>();

/** Read-only consumer contract. Jev borrows this route; it never has proxy settings. */
export function applicationNetworkState(): { revision: string; available: boolean; signal: AbortSignal } {
  return { revision: networkRevision, available: !unavailable && !networkChanging, signal: networkChange.signal };
}
export function onApplicationNetworkChanged(listener: () => void): () => void {
  networkListeners.add(listener);
  return () => networkListeners.delete(listener);
}
function changedApplicationNetwork(): void {
  networkChange.abort();
  networkChange = new AbortController();
  networkRevision = randomUUID();
  for (const listener of networkListeners) { try { listener(); } catch { /* consumer cannot break routing */ } }
}
const routes = new Map<string, { session: Electron.Session; bridge: BridgeHandle }>();
let updating: ReturnType<typeof beginApplicationOperation> | undefined;
export function setAppXrayRuntime(value: VlessRuntimeService): void {
  runtime = value;
  // One update operation pins its session across redirects and differential ranges.
  class RoutedExecutor extends ElectronHttpExecutor {
    override createRequest(
      options: any,
      callback: (response: any) => void,
    ): Electron.ClientRequest {
      if (options.headers?.Host) {
        options.host = options.headers.Host;
        delete options.headers.Host;
      }
      updating?.assert();
      const request = net.request({
        ...options,
        session: updating?.session ?? appNetworkSession(),
      });
      request.on("response", callback);
      return request;
    }
  }
  (electronUpdater.autoUpdater as unknown as { httpExecutor: ElectronHttpExecutor }).httpExecutor =
    new RoutedExecutor((auth, callback) =>
      electronUpdater.autoUpdater.emit("login", auth, callback),
    );
}
export function beginApplicationOperation(): {
  session: Electron.Session;
  signal?:AbortSignal;
  assert(): void;
  release(): void;
} {
  if (unavailable) throw networkError("XRAY_NOT_READY");
  const captured = selected;
  const lease = captured
    ? runtime!.acquire(
        captured.id,
        { id: randomUUID(), name: "Application network", kind: "application" },
        captured.generation,
      )
    : undefined;
  return {
    session: captured?.session ?? appNetworkSession(),
    signal:lease?.signal,
    assert: () => lease?.assert(),
    release: () => lease?.release(),
  };
}
export async function withUpdaterNetwork<T>(run: () => Promise<T>): Promise<T> {
  const operation = beginApplicationOperation();
  updating = operation;
  try {
    return await run();
  } finally {
    if (updating === operation) updating = undefined;
    operation.release();
  }
}
export function appRequest(
  options: Electron.ClientRequestConstructorOptions,
): Electron.ClientRequest {
  const op = beginApplicationOperation();
  let done = false;
  const release = () => {
    if (!done) {
      done = true;
      op.release();
    }
  };
  try {
    const request = net.request({ ...options, session: op.session });
    request.once("error", release);
    request.once("abort", release);
    request.once("response", (res) => {
      res.once("end", release);
      res.once("error", release);
      res.once("aborted", release);
    });
    return request;
  } catch (e) {
    release();
    throw e;
  }
}
export async function closeAppNetwork(): Promise<void> {
  unavailable = true;
  changedApplicationNetwork();
  for (const r of routes.values()) {
    await r.session.closeAllConnections();
    await r.bridge.close();
  }
  routes.clear();
}
let catalogResolver: ((id: string) => ProxyEndpoint) | undefined;
export function setAppProxyCatalogResolver(resolve: (id: string) => ProxyEndpoint): void {
  catalogResolver = resolve;
}

/** Shared by application requests and profile-route planning. No credentials in URL. */
export function applicationProxyEndpoint(settings: AppNetworkSettings): ProxyEndpoint | null {
  if (settings.appProxyMode === "direct") return null;
  if (settings.appProxyMode === "system") throw networkError("NETWORK_SYSTEM_UNSUPPORTED");
  if (settings.appProxyMode === "xray")
    return runtime!.inspect(settings.appXrayInstanceId!).endpoint;
  if (settings.appProxyMode === "catalog") {
    if (!settings.appProxyId || !catalogResolver) throw networkError("APP_PROXY_INVALID");
    const endpoint = normalizeProxyEndpoint(catalogResolver(settings.appProxyId));
    if (endpoint.username || endpoint.password)
      throw networkError("PROXY_UPSTREAM_AUTH_UNSUPPORTED");
    return endpoint;
  }
  if (settings.appProxyMode !== "manual") throw networkError("APP_PROXY_INVALID");
  const text = normalizeAppProxyUrl(settings.appProxyUrl);
  if (!text) throw networkError("APP_PROXY_INVALID");
  const url = new URL(text);
  // URL strips protocol-default ports, which remain valid explicit endpoints.
  return normalizeProxyEndpoint({
    type: url.protocol.slice(0, -1),
    host: url.hostname,
    port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
  });
}

/** Use electron-updater's public session accessor so metadata, differential
 * updates, installers, engine manifests, hashes and archives share one route.
 * Never touch the default renderer session or per-profile browser proxies. */
export function appNetworkSession(): Electron.Session {
  return selected?.session ?? electronUpdater.autoUpdater.netSession;
}

export function appProxyConfig(settings: AppNetworkSettings): ProxyConfig {
  if (!isAppProxyMode(settings.appProxyMode))
    throw Object.assign(new Error("Invalid proxy mode"), { errorCode: "APP_PROXY_INVALID" });
  if (settings.appProxyMode === "system" || settings.appProxyMode === "direct")
    return { mode: settings.appProxyMode };
  const endpoint = applicationProxyEndpoint(settings)!;
  const host = endpoint.host.includes(":") ? `[${endpoint.host}]` : endpoint.host;
  return {
    mode: "fixed_servers",
    proxyRules: `${endpoint.type}://${host}:${endpoint.port}`,
    proxyBypassRules: "<-loopback>",
  };
}

export async function applyAppProxy(settings: AppNetworkSettings): Promise<void> {
  networkChanging = true;
  changedApplicationNetwork();
  try { await applyAppProxyRoute(settings); }
  catch (error) { unavailable = true; throw error; }
  finally {
    networkChanging = false;
    changedApplicationNetwork();
  }
}

async function applyAppProxyRoute(settings: AppNetworkSettings): Promise<void> {
  if (settings.appProxyMode === "xray") {
    if (!runtime || !settings.appXrayInstanceId) throw networkError("XRAY_NOT_READY");
    const info = runtime.inspect(settings.appXrayInstanceId);
    const id = settings.appXrayInstanceId;
    let route = routes.get(info.generation);
    if (!route) {
      const bridge = await startRouteBridge([info.endpoint], {
        signal: info.signal,
        assertRoute: () => {
          if (runtime!.inspect(id).generation !== info.generation)
            throw networkError("XRAY_GENERATION_EXPIRED");
        },
      });
      const isolated = session.fromPartition(`xray-${info.generation}`, { cache: false });
      await isolated.setProxy({
        mode: "fixed_servers",
        proxyRules: bridge.url,
        proxyBypassRules: "<-loopback>",
      });
      route = { session: isolated, bridge };
      routes.set(info.generation, route);
      info.signal.addEventListener(
        "abort",
        () => {
          void isolated.closeAllConnections();
          if (selected?.generation === info.generation) {
            unavailable = true;
            changedApplicationNetwork();
          }
        },
        { once: true },
      );
    }
    selected = { session: route.session, id, generation: info.generation };
    unavailable = false;
    return;
  }
  await electronUpdater.autoUpdater.netSession.setProxy(appProxyConfig(settings));
  selected = undefined;
  unavailable = false;
  // Do not close active sockets: ongoing downloads must retain their progress.
}

export async function initializeAppProxy(settings: AppNetworkSettings): Promise<void> {
  try {
    await applyAppProxy(settings);
  } catch (error) {
    if (settings.appProxyMode === "xray") {
      unavailable = true;
      changedApplicationNetwork();
      return;
    }
    if (
      ![
        "APP_PROXY_INVALID",
        "PROXY_NOT_FOUND",
        "PROXY_SECRET_UNAVAILABLE",
        "PROXY_UPSTREAM_AUTH_UNSUPPORTED",
        "PROXY_CONFIG_INVALID",
      ].includes((error as { errorCode?: string }).errorCode ?? "")
    )
      throw error;
    // A damaged manual setting must not bypass the requested proxy. Keep the
    // shell usable so it can be repaired, with network requests failing closed.
    await appNetworkSession().setProxy({
      mode: "fixed_servers",
      proxyRules: "http://127.0.0.1:1",
      proxyBypassRules: "<-loopback>",
    });
    unavailable = true;
    changedApplicationNetwork();
  }
}

export async function appFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const usesXray = !!selected;
  const op = beginApplicationOperation();
  const originalRelease=op.release;
  let released=false;
  op.release=()=>{if(released)return;released=true;options.signal?.removeEventListener("abort",op.release);op.signal?.removeEventListener("abort",op.release);originalRelease();};
  if(usesXray){options.signal?.addEventListener("abort",op.release,{once:true});op.signal?.addEventListener("abort",op.release,{once:true});}
  if(options.signal?.aborted||op.signal?.aborted)op.release();
  try {
    const response = await op.session.fetch(url, options);
    if (!usesXray || !response.body) {
      op.release();
      return response;
    }
    const reader = response.body.getReader();
    const body = new ReadableStream({
      async pull(controller) {
        try {
          op.assert();
          const r = await reader.read();
          if (r.done) {
            op.release();
            controller.close();
          } else controller.enqueue(r.value);
        } catch (e) {
          op.release();
          controller.error(e);
          await reader.cancel().catch(() => {});
        }
      },
      async cancel() {
        op.release();
        await reader.cancel();
      },
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (e) {
    op.release();
    throw e;
  }
}

/** Probe only a fixed update endpoint; the renderer cannot supply arbitrary URLs. */
export async function testAppProxy(): Promise<AppProxyTestResult> {
  const started = Date.now();
  let response: Response;
  try {
    response = await appFetch(
      APPLICATION_LATEST_RELEASE_API,
      {
        headers: { accept: "application/vnd.github+json" },
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      },
    );
  } catch {
    throw Object.assign(new Error("Update endpoint connection failed"), {
      errorCode: "APP_PROXY_TEST_FAILED",
    });
  }
  const latencyMs = Date.now() - started;
  // Only status and documented headers are needed. Discarding the body must
  // not erase an HTTP response already received or start a second request.
  await response.body?.cancel().catch(() => {});
  const httpStatus = response.status;
  const rateLimited = httpStatus === 429 || (httpStatus === 403 && (
    response.headers.get("x-ratelimit-remaining") === "0" ||
    !!response.headers.get("retry-after")?.trim()
  ));
  const outcome: AppProxyTestResult["outcome"] = response.ok ? "ok"
    : httpStatus === 404 ? "release-unavailable"
    : rateLimited ? "rate-limited"
    : httpStatus === 403 ? "access-denied"
    : httpStatus === 407 ? "proxy-auth-required"
    : "http-error";
  return { latencyMs, httpStatus, outcome };
}
