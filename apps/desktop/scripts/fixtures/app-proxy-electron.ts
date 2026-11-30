/** Isolated Electron transport acceptance. Every response is a local fixture;
 * no public update feed, user profile, installer or real browser is touched. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, session } from "electron";
import electronUpdater from "electron-updater";
import { appFetch, appNetworkSession, applyAppProxy, initializeAppProxy, testAppProxy } from "../../src/main/AppNetwork";
import { ChromiumBootstrap, type BrowserDownloadManifest } from "../../src/main/ChromiumBootstrap";
import { SettingsStore } from "@multizen/settings-store";

const data = process.env.MULTIZEN_PROXY_TEST_DATA!;
assert.ok(data);
app.setPath("userData", data);
app.setPath("sessionData", data);
const checks: string[] = [];
const hits: Array<{ url: string; range?: string }> = [];
const payload = Buffer.alloc(128 * 1024, "proxy-archive-fixture");
const sha256 = createHash("sha256").update(payload).digest("hex");
let probeStatus = 200;
let directHits = 0;
const origin = createServer((_req, res) => { directHits++; res.end("direct route"); });
const proxy = createServer((req, res) => {
  hits.push({ url: req.url!, range: req.headers.range });
  const url = new URL(req.url!);
  if (url.pathname === "/redirect") {
    res.writeHead(302, { location: "http://cdn.invalid/archive" }); res.end();
  } else if (url.pathname === "/archive") {
    const start = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? "")?.[1] ?? 0);
    res.writeHead(start ? 206 : 200, { "content-length": payload.length - start, ...(start ? { "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}` } : {}) });
    res.end(payload.subarray(start));
  } else if (url.pathname.endsWith("latest.yml")) {
    res.end(`version: ${app.getVersion()}\nfiles:\n  - url: fixture.exe\n    sha512: fixture\n    size: 1\n`);
  } else if (url.pathname === "/probe") {
    res.writeHead(probeStatus); res.end("fixture update endpoint");
  } else {
    res.end(JSON.stringify({ sha256 }));
  }
});

async function main() {
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const port = (proxy.address() as { port: number }).port;
  await app.whenReady();
  const store = new SettingsStore(join(data, "settings.json"));
  await store.update({ appProxyMode: "manual", appProxyUrl: `http://127.0.0.1:${port}` });
  await initializeAppProxy(await new SettingsStore(join(data, "settings.json")).load());
  assert.equal(appNetworkSession(), electronUpdater.autoUpdater.netSession);
  assert.match(await appNetworkSession().resolveProxy("https://updates.invalid"), new RegExp(`PROXY 127.0.0.1:${port}`));
  assert.notEqual(session.defaultSession, appNetworkSession());
  checks.push("persisted manual proxy initializes the exact electron-updater session");

  assert.deepEqual(await (await appFetch("http://updates.invalid/manifest")).json(), { sha256 });
  const redirected = await appFetch("http://updates.invalid/redirect");
  assert.deepEqual(Buffer.from(await redirected.arrayBuffer()), payload);
  checks.push("session fetch routes metadata and redirected archives through the local proxy");

  const bootstrap = new ChromiumBootstrap({ cacheDir: join(data, "engine") }) as unknown as {
    download(manifest: BrowserDownloadManifest, path: string): Promise<string>;
    downloadAttempt(manifest: BrowserDownloadManifest, path: string, resume: boolean): Promise<string>;
  };
  const manifest = { version: "fixture", url: "http://updates.invalid/redirect", sha256 };
  const archive = join(data, "fixture.partial");
  assert.equal(await bootstrap.download(manifest, archive), sha256);
  assert.deepEqual(await readFile(archive), payload);
  await writeFile(archive, payload.subarray(0, 4096));
  assert.equal(await bootstrap.downloadAttempt({ ...manifest, url: "http://cdn.invalid/archive" }, archive, true), sha256);
  assert.ok(hits.some(hit => hit.range === "bytes=4096-"));
  checks.push("real Chromium download preserves redirects, SHA-256 and byte-range resume over proxy");

  const updater = electronUpdater.autoUpdater;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.forceDevUpdateConfig = true;
  updater.setFeedURL({ provider: "generic", url: "http://updates.invalid/app" });
  updater.on("error", () => {});
  const result = await updater.checkForUpdates();
  assert.equal(result?.updateInfo.version, app.getVersion());
  assert.ok(hits.some(hit => hit.url.includes("latest.yml")));
  checks.push("real electron-updater version check traverses the configured proxy");

  appNetworkSession().webRequest.onBeforeRequest({ urls: ["https://api.github.com/repos/multizenteam/multizen-browser/releases/latest"] }, (_details, callback) => callback({ redirectURL: "http://updates.invalid/probe" }));
  assert.ok((await testAppProxy()).latencyMs >= 0);
  probeStatus = 503;
  await assert.rejects(testAppProxy(), (error: any) => error.errorCode === "APP_PROXY_TEST_FAILED");
  appNetworkSession().webRequest.onBeforeRequest(null);
  checks.push("connection test distinguishes fixture success from HTTP failure in real Electron");

  await applyAppProxy({ appProxyMode: "manual", appProxyUrl: `socks5://127.0.0.1:${port}` });
  assert.match(await appNetworkSession().resolveProxy("https://updates.invalid"), /SOCKS5/);
  await applyAppProxy({ appProxyMode: "direct", appProxyUrl: "" });
  assert.equal(await appNetworkSession().resolveProxy("https://updates.invalid"), "DIRECT");
  await applyAppProxy({ appProxyMode: "system", appProxyUrl: "" });
  checks.push("SOCKS5 selection and switching back to direct/system apply without restart");
  // A reachable origin proves that a dead manual proxy does not fall back.
  await applyAppProxy({ appProxyMode: "manual", appProxyUrl: "http://127.0.0.1:1" });
  await assert.rejects(appFetch(`http://127.0.0.1:${(origin.address() as { port: number }).port}/check`, { signal: AbortSignal.timeout(5000) }));
  assert.equal(directHits, 0);
  checks.push("unavailable manual proxy fails instead of falling back to direct");
  console.log(JSON.stringify({ result: "PASS", electron: process.versions.electron, checks, boundaries: ["local HTTP proxy and fixture responses only", "SOCKS5 configuration resolution tested; no SOCKS5 server used", "no live GitHub/CDN access, real engine installation or application installation"] }, null, 2));
}
main().then(() => { proxy.closeAllConnections(); proxy.close(); origin.close(); app.exit(0); }).catch(error => {
  console.error(error); proxy.closeAllConnections(); proxy.close(); origin.close(); app.exit(1);
});
