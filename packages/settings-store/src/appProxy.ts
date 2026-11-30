export type AppProxyMode = "system" | "direct" | "manual" | "catalog" | "xray";

/** One proxy endpoint, not Chromium's proxy-rule language. Credentials are
 * deliberately unsupported: settings.json must not become a password store. */
export function normalizeAppProxyUrl(value: unknown): string {
  const invalid = () => Object.assign(new Error("Invalid application proxy URL"), { errorCode: "APP_PROXY_INVALID" });
  if (typeof value !== "string") throw invalid();
  const text = value.trim();
  if (!text) return "";
  if (!/^(https?|socks5):\/\/[^\s/?#]+\/?$/.test(text)) throw invalid();
  let url: URL;
  try { url = new URL(text); } catch { throw invalid(); }
  if (!url.hostname || url.username || url.password || url.search || url.hash || url.pathname && url.pathname !== "/") throw invalid();
  const authority = text.replace(/^[^:]+:\/\//, "").replace(/\/$/, "");
  // Require an explicit port (URL.port removes default HTTP/HTTPS ports).
  const port = /:(\d+)$/.exec(authority)?.[1];
  if (!port || Number(port) < 1 || Number(port) > 65535) throw invalid();
  return `${url.protocol}//${url.hostname}:${Number(port)}`;
}

export function isAppProxyMode(value: unknown): value is AppProxyMode {
  return value === "system" || value === "direct" || value === "manual" || value === "catalog" || value === "xray";
}
