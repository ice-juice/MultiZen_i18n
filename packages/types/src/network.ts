/** Phase one supports ordinary proxy tunnels only. Unknown protocols fail closed. */
export type ProxyProtocol = "http" | "https" | "socks5";
export interface ProxyEndpoint {
  type: ProxyProtocol;
  host: string;
  port: number;
  username?: string;
  password?: string;
}
export type ProfileNetwork =
  | { version: 1; mode: "direct" }
  | { version: 1; mode: "app" }
  | { version: 1; mode: "profile"; proxyId: string }
  | { version: 1; mode: "xray"; instanceId: string }
  | { version: 1; mode: "chain"; upstream: { source: "app" } | { source: "catalog"; proxyId: string } | { source: "xray"; instanceId: string }; exitProxyId: string };

export interface CatalogProxySummary {
  id: string;
  revision: number;
  name: string;
  type: ProxyProtocol;
  host: string;
  port: number;
  hasAuth: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface CatalogProxyInput {
  name: string;
  type: ProxyProtocol;
  host: string;
  port: number;
  /** Omitted/empty on edit retains existing credentials; clearAuth removes both. */
  username?: string;
  password?: string;
  clearAuth?: boolean;
}
export interface ProxyUsage {
  kind: "profile" | "application" | "running" | "test";
  id: string;
  name: string;
  role: "upstream" | "exit" | "single";
}
/** Only placed INSIDE an encrypted archive; never an ordinary UI/MCP result. */
export interface ArchivedProxy {
  id: string;
  name: string;
  endpoint: ProxyEndpoint;
}

export interface NetworkRouteSummary {
  mode: "legacy" | "direct" | "app" | "profile" | "chain" | "xray";
  fingerprint: string;
  hops: Array<{ id?: string; name: string; type: ProxyProtocol | "vless"; host: string; port: number; hasAuth: boolean }>;
}
export interface ProfileNetworkState {
  saved?: NetworkRouteSummary;
  savedError?: string;
  running?: NetworkRouteSummary;
  pending: boolean;
}

export function networkError(errorCode: string): Error & { errorCode: string } {
  return Object.assign(new Error(errorCode), { errorCode });
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw networkError("NETWORK_INVALID");
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw networkError("NETWORK_INVALID");
}
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw networkError("NETWORK_INVALID");
  return value;
}

/** Returns a detached, strictly validated value, including at DB/import boundaries. */
export function normalizeProfileNetwork(value: unknown): ProfileNetwork {
  const raw = object(value);
  if (raw.version !== 1) throw networkError("NETWORK_INVALID");
  if (raw.mode === "direct" || raw.mode === "app") {
    keys(raw, ["version", "mode"]);
    return { version: 1, mode: raw.mode };
  }
  if (raw.mode === "profile") {
    keys(raw, ["version", "mode", "proxyId"]);
    return { version: 1, mode: "profile", proxyId: identifier(raw.proxyId) };
  }
  if (raw.mode === "xray") {
    keys(raw, ["version", "mode", "instanceId"]);
    return { version: 1, mode: "xray", instanceId: identifier(raw.instanceId) };
  }
  if (raw.mode === "chain") {
    keys(raw, ["version", "mode", "upstream", "exitProxyId"]);
    const upstream = object(raw.upstream);
    const exitProxyId = identifier(raw.exitProxyId);
    if (upstream.source === "xray") {
      keys(upstream,["source","instanceId"]);
      return { version:1, mode:"chain", upstream:{source:"xray",instanceId:identifier(upstream.instanceId)},exitProxyId };
    }
    if (upstream.source === "app") {
      keys(upstream, ["source"]);
      return { version: 1, mode: "chain", upstream: { source: "app" }, exitProxyId };
    }
    if (upstream.source === "catalog") {
      keys(upstream, ["source", "proxyId"]);
      const proxyId = identifier(upstream.proxyId);
      if (proxyId === exitProxyId) throw networkError("NETWORK_LOOP");
      return { version: 1, mode: "chain", upstream: { source: "catalog", proxyId }, exitProxyId };
    }
  }
  throw networkError("NETWORK_INVALID");
}

export function networkInstanceId(n: ProfileNetwork | undefined): string | undefined {
  return n?.mode === "xray" ? n.instanceId : n?.mode === "chain" && n.upstream.source === "xray" ? n.upstream.instanceId : undefined;
}

export function networkProxyIds(network: ProfileNetwork | undefined): string[] {
  if (!network) return [];
  const valid = normalizeProfileNetwork(network);
  if (valid.mode === "profile") return [valid.proxyId];
  if (valid.mode === "chain") return valid.upstream.source === "catalog"
    ? [valid.upstream.proxyId, valid.exitProxyId] : [valid.exitProxyId];
  return [];
}

export function normalizeProxyEndpoint(value: unknown): ProxyEndpoint {
  const raw = object(value);
  keys(raw, ["type", "host", "port", "username", "password"]);
  if (!["http", "https", "socks5"].includes(String(raw.type))) throw networkError("PROXY_CONFIG_INVALID");
  if (typeof raw.host !== "string" || !raw.host.trim() || /[\s\x00-\x1f\x7f/@?#\\%]/.test(raw.host.trim())) throw networkError("PROXY_CONFIG_INVALID");
  if (!Number.isInteger(raw.port) || Number(raw.port) < 1 || Number(raw.port) > 65535) throw networkError("PROXY_CONFIG_INVALID");
  const host = raw.host.trim().replace(/^\[|\]$/g, "");
  let normalizedHost: string;
  try {
    const parsed = new URL(`http://${host.includes(":") ? `[${host}]` : host}:${raw.port}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || !parsed.hostname) throw new Error();
    normalizedHost = parsed.hostname.replace(/^\[|\]$/g, "");
  } catch { throw networkError("PROXY_CONFIG_INVALID"); }
  for (const field of ["username", "password"] as const) {
    const text = raw[field];
    if (text !== undefined && (typeof text !== "string" || /[\x00-\x1f\x7f]/.test(text) || new TextEncoder().encode(text).length > 255)) throw networkError("PROXY_CONFIG_INVALID");
  }
  if (raw.password && !raw.username) throw networkError("PROXY_CONFIG_INVALID");
  return { type: raw.type as ProxyProtocol, host: normalizedHost, port: raw.port as number,
    ...(raw.username ? { username: raw.username as string } : {}), ...(raw.password ? { password: raw.password as string } : {}) };
}

export function assertProxyRole(proxy: Pick<CatalogProxySummary, "type" | "hasAuth">, role: "upstream" | "exit"): void {
  if (role === "upstream" && proxy.hasAuth) throw networkError("PROXY_UPSTREAM_AUTH_UNSUPPORTED");
  if (role === "exit" && proxy.type === "https") throw networkError("PROXY_EXIT_HTTPS_UNSUPPORTED");
}
