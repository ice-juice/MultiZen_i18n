import { networkError, normalizeProxyEndpoint } from "./network.js";

export interface VlessConfig {
  version: 1;
  transport: "tcp" | "ws";
  security: "tls" | "reality";
  serverName: string;
  fingerprint: "chrome" | "firefox" | "safari" | "edge";
  alpn: string[];
  flow: "" | "xtls-rprx-vision";
  publicKey?: string;
  shortId?: string;
  wsHost?: string;
  wsPath?: string;
}
export interface VlessInput {
  name: string;
  type: "vless";
  host: string;
  port: number;
  uuid?: string;
  vless: VlessConfig;
}
export interface VlessSummary {
  id: string;
  revision: number;
  name: string;
  type: "vless";
  host: string;
  port: number;
  hasAuth: true;
  vless: VlessConfig;
  createdAt: string;
  updatedAt: string;
}
export interface VlessNode extends Omit<VlessSummary, "hasAuth"> {
  uuid: string;
}
export interface XrayInstance {
  id: string;
  name: string;
  proxyId: string;
  revision: number;
  enabled: boolean;
}
export interface XrayCreateResult {
  instance: XrayInstance;
  nodeReused: boolean;
  instanceReused: boolean;
}
export interface XrayConsumer {
  id: string;
  name: string;
  kind: "environment" | "application" | "test";
}
export interface XrayCapabilities {
  platformKey: string;
  availability: "supported" | "unsupported" | "disabled";
  reasonCode?: string;
}
export interface XrayPreflightResult {
  version: string;
  platform: string;
  integrity: boolean;
  loopback: boolean;
  storage: boolean;
}
export interface XrayState extends XrayInstance {
  status: "stopped" | "starting" | "ready" | "stopping" | "failed";
  generation?: string;
  port?: number;
  pid?: number;
  nodeRevision?: number;
  pending: boolean;
  consumers: XrayConsumer[];
  errorCode?: string;
  nodeName?: string;
}
export interface ArchivedXray {
  instances: XrayInstance[];
  nodes: VlessNode[];
}
function fail(): never {
  throw networkError("VLESS_INVALID");
}
function text(v: unknown, max = 255): string {
  if (typeof v !== "string" || v.length > max || /[\x00-\x20\x7f]/.test(v)) fail();
  return v;
}
export function normalizeVless(
  value: unknown,
  previousUuid?: string,
): VlessInput & { uuid: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const r = value as Record<string, unknown>;
  if (
    Object.keys(r).some((k) => !["name", "type", "host", "port", "uuid", "vless"].includes(k)) ||
    r.type !== "vless"
  )
    fail();
  if (
    typeof r.name !== "string" ||
    !r.name.trim() ||
    r.name.length > 120 ||
    /[\x00-\x1f\x7f]/.test(r.name)
  )
    fail();
  const endpoint = normalizeProxyEndpoint({ type: "socks5", host: r.host, port: r.port });
  const uuid = r.uuid === undefined || r.uuid === "" ? previousUuid : r.uuid;
  if (typeof uuid !== "string" || !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(uuid)) fail();
  if (!r.vless || typeof r.vless !== "object" || Array.isArray(r.vless)) fail();
  const c = r.vless as Record<string, unknown>;
  if (
    Object.keys(c).some(
      (k) =>
        ![
          "version",
          "transport",
          "security",
          "serverName",
          "fingerprint",
          "alpn",
          "flow",
          "publicKey",
          "shortId",
          "wsHost",
          "wsPath",
        ].includes(k),
    )
  )
    fail();
  if (
    c.version !== 1 ||
    !["tcp", "ws"].includes(String(c.transport)) ||
    !["tls", "reality"].includes(String(c.security))
  )
    fail();
  const serverName = text(c.serverName);
  if (!serverName || /[/:@?#\\]/.test(serverName)) fail();
  if (!["chrome", "firefox", "safari", "edge"].includes(String(c.fingerprint))) fail();
  if (
    !Array.isArray(c.alpn) ||
    c.alpn.length > 2 ||
    c.alpn.some((a) => !["h2", "http/1.1"].includes(a)) ||
    new Set(c.alpn).size !== c.alpn.length
  )
    fail();
  if (c.flow !== "" && c.flow !== "xtls-rprx-vision") fail();
  if (
    c.transport === "ws" &&
    (c.security !== "tls" || c.flow !== "" || c.alpn.some((a) => a !== "http/1.1"))
  )
    fail();
  const config: VlessConfig = {
    version: 1,
    transport: c.transport as VlessConfig["transport"],
    security: c.security as VlessConfig["security"],
    serverName,
    fingerprint: c.fingerprint as VlessConfig["fingerprint"],
    alpn: [...c.alpn],
    flow: c.flow,
  };
  if (c.security === "reality") {
    if (c.transport !== "tcp" || c.alpn.length) fail();
    const pk = text(c.publicKey);
    if (!/^[A-Za-z0-9_-]{43}$/.test(pk) || !/[AEIMQUYcgkosw048]$/.test(pk)) fail();
    const sid = text(c.shortId ?? "");
    if (!/^(?:[\da-f]{2}){0,8}$/i.test(sid)) fail();
    config.publicKey = pk;
    config.shortId = sid.toLowerCase();
  } else if (c.publicKey !== undefined || c.shortId !== undefined) fail();
  if (c.transport === "ws") {
    const host = text(c.wsHost ?? serverName);
    if (!host || /[/@?#\\]/.test(host)) fail();
    const path = text(c.wsPath ?? "/", 2048);
    if (
      !path.startsWith("/") ||
      path.startsWith("//") ||
      /%(?:0a|0d)/i.test(path) ||
      /[?#]/.test(path)
    )
      fail();
    config.wsHost = host;
    config.wsPath = path;
  } else if (c.wsHost !== undefined || c.wsPath !== undefined) fail();
  return {
    type: "vless",
    name: r.name.trim(),
    host: endpoint.host,
    port: endpoint.port,
    uuid: uuid.toLowerCase(),
    vless: config,
  };
}
export function parseVlessUri(value: unknown): VlessInput & { uuid: string } {
  if (
    typeof value !== "string" ||
    value.length > 8192 ||
    /\s|%(?![a-f\d]{2})/i.test(value) ||
    !value.startsWith("vless://")
  )
    fail();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail();
  }
  if (url.password || !url.port || (url.pathname && url.pathname !== "/")) fail();
  const seen = new Set<string>();
  const allowed = [
    "type",
    "security",
    "encryption",
    "sni",
    "fp",
    "alpn",
    "flow",
    "pbk",
    "sid",
    "host",
    "path",
    // v2rayN compatibility: ignored, but validated against their transport/security.
    "spx",
    "headerType",
  ];
  for (const [k] of url.searchParams) {
    if (seen.has(k) || !allowed.includes(k)) throw networkError("VLESS_URI_UNSUPPORTED");
    seen.add(k);
  }
  const q = (k: string, fallback = "") => url.searchParams.get(k) ?? fallback;
  if (q("encryption", "none") !== "none") fail();
  let name: string;
  let id: string;
  try {
    name = decodeURIComponent(url.hash.slice(1)) || url.hostname;
    id = decodeURIComponent(url.username);
  } catch {
    fail();
  }
  const requestedType = q("type", "tcp");
  const transport = requestedType === "raw" ? "tcp" : requestedType;
  const security = q("security");
  try {
    if (/[\x00-\x1f\x7f]/.test(decodeURIComponent(value))) fail();
  } catch {
    fail();
  }
  if (transport !== "ws" && (seen.has("host") || seen.has("path"))) fail();
  if (security !== "reality" && (seen.has("pbk") || seen.has("sid"))) fail();
  // v2rayN always exports these two for TCP/REALITY. They are not part of the
  // normalized node, but accepting the exact defaults avoids rejecting links
  // that Xray itself handles fine (TCP header is always "none"; spiderX is
  // optional and only valid for REALITY).
  if (seen.has("headerType") && (q("headerType") !== "none" || transport !== "tcp")) fail();
  if (seen.has("spx")) {
    if (security !== "reality") fail();
    const spx = q("spx");
    if (!spx.startsWith("/") || spx.length > 2048 || /[?#\x00-\x1f\x7f]/.test(spx)) fail();
  }
  return normalizeVless({
    name,
    type: "vless",
    host: url.hostname,
    port: Number(url.port),
    uuid: id,
    vless: {
      version: 1,
      transport,
      security,
      serverName: q("sni", url.hostname.replace(/^\[|\]$/g, "")),
      fingerprint: q("fp", "chrome"),
      alpn: q("alpn") ? q("alpn").split(",") : transport === "ws" ? ["http/1.1"] : [],
      flow: q("flow"),
      ...(security === "reality" ? { publicKey: q("pbk"), shortId: q("sid") } : {}),
      ...(transport === "ws"
        ? { wsHost: q("host", q("sni", url.hostname)), wsPath: q("path", "/") }
        : {}),
    },
  });
}
