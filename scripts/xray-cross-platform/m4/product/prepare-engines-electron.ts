import assert from "node:assert/strict";
import { app } from "electron";
import { writeFile } from "node:fs/promises";
import { relative, isAbsolute, sep } from "node:path";
import { ChromiumBootstrap } from "../../../../apps/desktop/src/main/ChromiumBootstrap";
import { CamoufoxBootstrap } from "../../../../apps/desktop/src/main/CamoufoxBootstrap";
import { initializeAppProxy, closeAppNetwork, appFetch, appNetworkSession } from "../../../../apps/desktop/src/main/AppNetwork";

const githubToken = process.env.XRAY_ENGINE_GITHUB_TOKEN;
delete process.env.XRAY_ENGINE_GITHUB_TOKEN;
const authSelfTest = process.env.MULTIZEN_TEST_ENGINE_AUTH_SELF_TEST === "1";
delete process.env.MULTIZEN_TEST_ENGINE_AUTH_SELF_TEST;
const AUTH_CANARY = "test-only-engine-auth-canary-not-a-real-credential";
const cache = process.env.MULTIZEN_TEST_ENGINE_CACHE!, output = process.env.MULTIZEN_TEST_ENGINE_PREP_OUTPUT!;
assert.ok(cache && output);app.setPath("userData", cache);app.setPath("sessionData", cache);
function safeText(value: unknown): string {
  let text = String(value ?? "");
  for (const secret of [githubToken, AUTH_CANARY]) if (secret) text = text.split(secret).join("<redacted-token>");
  for (const [path, label] of [[cache, "<owned-cache>"], [process.env.MULTIZEN_TEST_ENGINE_PROJECT_ROOT, "<project>"]] as const) {
    if (path) text = text.split(path).join(label).split(path.replaceAll("\\", "/")).join(label);
  }
  return text.replace(/https?:\/\/[^\s'"<>]+/gi, value => {
    try { const url = new URL(value);return url.origin + url.pathname; } catch { return "<redacted-url>"; }
  }).replace(/((?:proxy-)?authorization\s*[:=]\s*)[^\r\n]+/gi, "$1<redacted>")
    .replace(/(API rate limit exceeded for )\d{1,3}(?:\.\d{1,3}){3}/gi, "$1<redacted-ip>").slice(0, 8000);
}
const report: any = { schemaVersion: 1, result: "RUNNING", platformKey: process.platform + "-" + process.arch,
  electron: process.versions.electron, networkMode: "system", userSettingsRead: false, userProfilesRead: false, engines: {}, phase: "startup", statuses: {} };
function scopedHeaders(urlText: string, method: string, original: Record<string, string>, token?: string): Record<string, string> {
  const headers = { ...original };
  for (const key of Object.keys(headers)) if (key.toLowerCase() === "authorization") delete headers[key];
  const url = new URL(urlText);
  if (token && method === "GET" && url.origin === "https://api.github.com" && url.username === "" && url.password === ""
      && url.pathname === "/repos/CloakHQ/CloakBrowser/releases"
      && ["?per_page=30", "?per_page=30&page=2"].includes(url.search) && url.hash === "") headers.Authorization = `Bearer ${token}`;
  return headers;
}
let removeAuthHook: (() => void) | undefined;
function installMetadataAuthorization(): void {
  if (authSelfTest && githubToken !== AUTH_CANARY) throw new Error("ENGINE_AUTH_SELF_TEST_CANARY_REQUIRED");
  if (githubToken && !authSelfTest && process.env.GITHUB_ACTIONS !== "true") throw new Error("ENGINE_AUTH_REQUIRES_GITHUB_ACTIONS");
  if (githubToken && (githubToken.length < 10 || githubToken.length > 2048 || !/^[A-Za-z0-9._~+\/-]+=*$/.test(githubToken))) throw new Error("ENGINE_AUTH_TOKEN_FORMAT_INVALID");
  const ownSession = appNetworkSession();
  report.authorization = { enabled: !!githubToken, environmentCleared: process.env.XRAY_ENGINE_GITHUB_TOKEN === undefined,
    scope: "GET exact CloakHQ/CloakBrowser public release metadata queries only; 30 per page, pages 1-2",
    allowedQueries: ["?per_page=30", "?per_page=30&page=2"], observedRequests: 0, authorizedRequests: 0, strippedRequests: 0 };
  ownSession.webRequest.onBeforeSendHeaders({ urls: ["http://*/*", "https://*/*"] }, (details, callback) => {
    report.authorization.observedRequests++;
    let decodedUrl = details.url;try { decodedUrl = decodeURIComponent(details.url); } catch { /* Keep the original valid Chromium URL. */ }
    if (githubToken && (details.url.includes(githubToken) || decodedUrl.includes(githubToken))) { callback({ cancel: true });return; }
    const headers = scopedHeaders(details.url, details.method, details.requestHeaders, githubToken);
    if (headers.Authorization) report.authorization.authorizedRequests++;
    else if (Object.keys(details.requestHeaders).some(key => key.toLowerCase() === "authorization")) report.authorization.strippedRequests++;
    callback({ requestHeaders: headers });
  });
  removeAuthHook = () => ownSession.webRequest.onBeforeSendHeaders(null);
}
async function authorizationSelfTest(): Promise<void> {
  const endpoint = "https://api.github.com/repos/CloakHQ/CloakBrowser/releases?per_page=30";
  const headers = { authorization: "old-origin-auth", AUTHORIZATION: "another-old-auth", Accept: "application/vnd.github+json" };
  assert.deepEqual(scopedHeaders(endpoint, "GET", headers, AUTH_CANARY), { Accept: headers.Accept, Authorization: `Bearer ${AUTH_CANARY}` });
  assert.deepEqual(scopedHeaders(endpoint + "&page=2", "GET", headers, AUTH_CANARY), { Accept: headers.Accept, Authorization: `Bearer ${AUTH_CANARY}` });
  const denied = [
    [endpoint, "POST"], [endpoint.replace("https:", "http:"), "GET"],
    [endpoint.replace("CloakBrowser/releases", "other/releases"), "GET"],
    [endpoint.replace("?per_page=30", "?per_page=31"), "GET"],
    [endpoint.replace("api.github.com", "api.github.com.invalid"), "GET"],
    [endpoint.replace("api.github.com", "user:password@api.github.com"), "GET"],
    ["https://github.com/CloakHQ/CloakBrowser/releases/download/public.zip", "GET"],
    ["https://release-assets.githubusercontent.com/archive.zip?signature=not-auth", "GET"],
    [endpoint + "&page=3", "GET"], [endpoint + "&page=0", "GET"], [endpoint + "&page=02", "GET"],
    [endpoint + "&page=1", "GET"], [endpoint.replace("?per_page=30", "?page=2&per_page=30"), "GET"],
    [endpoint + "&page=2&page=2", "GET"], [endpoint + "&page=2&extra=1", "GET"], [endpoint + "&page=2#fragment", "GET"],
  ];
  for (const [url, method] of denied) assert.deepEqual(scopedHeaders(url!, method!, { ...headers, Authorization: `Bearer ${AUTH_CANARY}` }, AUTH_CANARY), { Accept: headers.Accept });
  assert.deepEqual(scopedHeaders(endpoint, "GET", headers), { Accept: headers.Accept });
  assert(!safeText(`token=${AUTH_CANARY} https://user:pass@example.invalid/a?signature=secret`).includes(AUTH_CANARY));
  const { spawn } = await import("node:child_process");
  const childCode = process.platform === "win32"
    ? await new Promise<number | null>((yes, no) => {
      const child = spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "if defined XRAY_ENGINE_GITHUB_TOKEN (exit /b 99) else (exit /b 0)"], { windowsHide: true, stdio: "ignore" });
      child.once("error", no);child.once("close", yes);
    }) : await new Promise<number | null>((yes, no) => {
      const child = spawn("/bin/sh", ["-c", 'test -z "${XRAY_ENGINE_GITHUB_TOKEN+x}"'], { stdio: "ignore" });child.once("error", no);child.once("close", yes);
    });
  assert.equal(childCode, 0);
  assert.equal(report.authorization.observedRequests, 0);
  report.selfTest = { status: "PASS_ENGINE_AUTH_SCOPE_SELF_TEST", cases: 2 + denied.length + 3, exactGetAuthorized: true,
    exactPagesAuthorized: [1, 2], extraPagesAndQueryVariantsStripped: true, redirectsAndOtherMethodsStripped: true,
    anonymousSupported: true, inheritedChildEnvironmentEmpty: true, diagnosticsRedacted: true, externalRequests: 0 };
}
async function diagnoseManifestFailure(): Promise<void> {
  const response = await appFetch("https://api.github.com/repos/CloakHQ/CloakBrowser/releases?per_page=30", {
    headers: { accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(10000),
  });
  const headers: Record<string, string> = {};
  for (const key of ["content-type", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "retry-after", "x-github-request-id"]) {
    const value = response.headers.get(key);if (value !== null) headers[key] = safeText(value);
  }
  let body = "";
  if (!response.ok && response.body) {
    const reader = response.body.getReader();let remaining = 4096;
    try { while (remaining > 0) { const chunk = await reader.read();if (chunk.done) break;const part = chunk.value.subarray(0, remaining);body += Buffer.from(part).toString("utf8");remaining -= part.length; } }
    finally { await reader.cancel().catch(() => {}); }
  } else await response.body?.cancel().catch(() => {});
  report.manifestDiagnostic = { origin: "https://api.github.com", path: "/repos/CloakHQ/CloakBrowser/releases", status: response.status, headers, body: safeText(body) };
}
async function main(): Promise<void> {
  await app.whenReady();assert.equal(process.versions.electron, "33.4.11");
  report.phase = "initialize-network";
  await initializeAppProxy({ appProxyMode: "system", appProxyUrl: "" } as any);
  installMetadataAuthorization();
  if (authSelfTest) { await authorizationSelfTest();report.result = "PASS";report.phase = "complete";return; }
  for (const [name, bootstrap] of [["cloakbrowser", new ChromiumBootstrap()], ["camoufox", new CamoufoxBootstrap()]] as const) {
    report.activeEngine = name;report.phase = "ensure";
    let last = 0;
    bootstrap.on("status", status => {
      report.statuses[name] = { kind: status.kind, ...(status.kind === "error" ? { message: safeText(status.message) } : {}) };
      if (Date.now() - last > 15000 || status.kind === "ready" || status.kind === "error") {
        console.log(JSON.stringify({ engine: name, ...report.statuses[name], ...(status.kind === "downloading" ? { received: status.bytesReceived, total: status.bytesTotal } : {}) }));
        last = Date.now();
      }
    });
    const status = await bootstrap.ensure().finally(() => {
      if (bootstrap instanceof ChromiumBootstrap) report.publicReleaseResolution = bootstrap.getResolvedRelease();
    });
    if (status.kind !== "ready") throw new Error("ENGINE_PREPARATION_NOT_READY");
    report.phase = "resolve-binary";
    const binary = bootstrap.resolveBinaryPath(), rel = relative(cache, binary);
    assert.ok(!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
    report.engines[name] = { status: "ready", version: status.version, binaryRelative: rel.split(sep).join("/"),
      ...(bootstrap instanceof ChromiumBootstrap ? { publicRelease: bootstrap.getResolvedRelease() } : {}) };
  }
  report.result = "PASS";report.phase = "complete";
}
async function finish(error?: unknown): Promise<void> {
  if (error) {
    const failure = error as Error & { code?: string;errorCode?: string };
    report.result = "FAIL";report.errorCode = failure.errorCode ?? failure.code ?? failure.name;
    report.error = { name: failure.name, message: safeText(failure.message), stack: safeText(failure.stack) };
    if (report.activeEngine === "cloakbrowser" && /HTTP 403 fetching CloakBrowser releases/.test(failure.message)) {
      try {
        await diagnoseManifestFailure();
        if (report.manifestDiagnostic.status === 403 && report.manifestDiagnostic.headers["x-ratelimit-remaining"] === "0") report.errorCode = "GITHUB_API_RATE_LIMITED";
      } catch (diagnosticError) { report.manifestDiagnostic = { error: safeText((diagnosticError as Error).message) }; }
    }
  }
  removeAuthHook?.();
  await closeAppNetwork().catch(error => { report.result = "FAIL";report.cleanupError = { errorCode: "NETWORK_CLEANUP_FAILED", message: safeText((error as Error).message) }; });
  await writeFile(output, JSON.stringify(report, null, 2) + "\n");
  app.exit(report.result === "PASS" ? 0 : 1);
}
void main().then(() => finish(), error => finish(error));
