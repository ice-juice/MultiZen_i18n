import { chooseSelect } from "./select-control.mjs";
/** Real desktop IPC/UI + both owned browser engines; all proxy servers are local. */
import assert from "node:assert/strict";
import { createServer as httpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { createServer as tcpServer } from "node:net";
import {
  readFile,
  writeFile,
  mkdir,
  cp,
  mkdtemp,
  rm,
  realpath,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import { _electron } from "playwright-core";
import { WebSocketServer } from "ws";
import { xrayAppPeer, within } from "./fixtures/xray-app-peers.mjs";
import { inspectProduct, copyVerifiedEngines, sealOwnedEngineCache, firefoxPolicyDirectory, hashFile, captureProductCores, waitProductCoresStopped,
  captureApplicationProcesses, waitApplicationProcessesStopped, terminateApplicationProcesses, inspectProcess,
  captureLinuxElectronLaunch, assertLinuxElectronLaunch } from "../../../scripts/xray-cross-platform/m4/product/support.mjs";
import { createBrowserIdentityObserver } from "../../../scripts/xray-cross-platform/m4/product/browser-identity.mjs";
import { classifyFailClosed } from "../../../scripts/xray-cross-platform/m4/product/fail-closed-oracle.mjs";
import { captureProductScreenshot } from "../../../scripts/xray-cross-platform/m4/product/screenshot-diagnostics.mjs";

const root = resolve(fileURLToPath(new URL("../", import.meta.url)));
const { values } = parseArgs({ strict: true, options: { executable: { type: "string" }, output: { type: "string" },
  "mounted-session": { type: "string" },
  "engines-directory": { type: "string" }, "reuse-engines": { type: "string" }, xray: { type: "boolean" }, "shared-matrix": { type: "boolean" } } });
if (!values.executable || !values.output) throw Error("Required: --executable <product> --output <report.json>");
if (!!values["engines-directory"] === !!values["reuse-engines"]) throw Error("Supply exactly one owned --engines-directory or --reuse-engines run UUID");
const packaged = true;
const xrayRun = values.xray === true;
const sharedMatrix = values["shared-matrix"] === true;
if (sharedMatrix && !xrayRun) throw Error("--shared-matrix requires --xray");
const reuseId = values["reuse-engines"];
if (reuseId && !/^[a-f0-9-]{36}$/.test(reuseId))
  throw Error("Expected an owned test run UUID");
let executablePath, candidate;
const runId = randomUUID();
const run = resolve(root, "release/network-acceptance/runs", runId);
const data = join(run, "userData");
const caDir = await mkdtemp(join(tmpdir(), "multizen-network-ca-"));
const caPath = join(caDir, "test-ca.pem");
await cp(resolve(root, "tests/fixtures/network-test-cert.pem"), caPath);
const output = resolve(values.output), evidence = dirname(output);
await mkdir(data, { recursive: true });
await mkdir(evidence, { recursive: true });
const fixtureSource = resolve(root, "tests/fixtures/networkServers.ts");
const fixtureBundle = join(run, "servers.mjs");
await build({
  entryPoints: [fixtureSource],
  outfile: fixtureBundle,
  bundle: true,
  platform: "node",
  format: "esm",
  define: { "import.meta.url": JSON.stringify(pathToFileURL(fixtureSource).href) },
  logLevel: "warning",
});
const { proxyFixture } = await import(pathToFileURL(fixtureBundle).href);
const managed = [];
const peerRecords = [], credentialValues = ["fixture-pass"];
const browserProcesses = [];
let app;
let applicationActors = [];
let browserIdentityObserver;
let linuxCheckpoint;
let mountedSession;
const launchApplication = options => mountedSession ? mountedSession.launch(_electron, options) : _electron.launch(options);
let page;
let stage = "prepare";
let expectedProgramRoute;
const errors = [];
let logs = "";
const report = {
  schemaVersion: 1,
  runId,
  platformKey: process.platform + "-" + process.arch,
  scope: "Actual unpacked product IPC/UI and owned real browser engines; installation not exercised",
  packaged,
  startedAt: new Date().toISOString(),
  result: "RUNNING",
  checks: [],
  fixtureProcesses: peerRecords,
  browserProcesses,
  domReadiness: [],
  screenshotDiagnostics: [],
  cleanupErrors: [],
  teardownPageErrors: [],
  boundaries: [
    "Isolated user data, copied verified engine caches and local test proxies",
    "Controlled geo responses; not public internet exit-IP or provider validation",
    "Test CA only in Node test process and copied Firefox engine policy; Chromium certificate exception scoped to disposable CDP contexts",
    "Actual engine launches and browser HTTP/HTTPS/WS/WSS requests; installation/uninstallation not performed",
    "Proxy-side hostname forwarding and UDP suppression settings verified; no system-wide packet-capture or external VPN/TUN leak certification",
  ],
};
const check = (message) => {
  report.checks.push(message);
  console.log(`PASS ${message}`);
};
async function listen(server) {
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  managed.push({
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(resolve);
      }),
  });
  return server.address().port;
}
async function proxy(type, options) {
  const p = await proxyFixture(type, options);
  managed.push(p);
  return p;
}
async function api(fn, arg) {
  return page.evaluate(fn, arg);
}
async function createRoutingProfile(input) {
  // Routing matrices need a supported, bounded persona, not a random locale
  // or a screen smaller than the native Firefox window. Startup checks stay on.
  return api(async (input) => {
    const generated = await window.multizen.fingerprint.generate(input.engine);
    const fingerprint = await window.multizen.fingerprint.reconcile(generated, {
      localeId: "en-US", screen: { width: 1920, height: 1080 },
    });
    return window.multizen.profiles.create({ ...input, fingerprint: { ...fingerprint, ...input.fingerprint } });
  }, input);
}
async function persistedProgramRoute() {
  // Fixed fixture file; only non-secret reference fields may reach evidence.
  const settings = JSON.parse(await readFile(join(data, "settings.json"), "utf8"));
  const mode = settings.appProxyMode;
  const proxyId = settings.appProxyId ?? "", xrayInstanceId = settings.appXrayInstanceId ?? "";
  assert.ok(["system", "direct", "catalog", "xray", "manual"].includes(mode), "PROGRAM_ROUTE_MODE_INVALID");
  assert.ok([proxyId, xrayInstanceId].every(value => typeof value === "string" && /^[a-zA-Z0-9_-]{0,128}$/.test(value)), "PROGRAM_ROUTE_REFERENCE_INVALID");
  return { mode, proxyId, xrayInstanceId };
}
async function screenshot(name) {
  return captureProductScreenshot({ application: app, page, path: join(evidence, name), stage,
    diagnostics: report.screenshotDiagnostics,
    redact: value => credentialValues.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), String(value)) });
}
async function verifyApplicationIsolation() {
  const paths = await app.evaluate(({ app }) => ({ userData: app.getPath("userData"), sessionData: app.getPath("sessionData"), executable: process.execPath }));
  const expected = await realpath(data);
  assert.equal(await realpath(paths.userData), expected, "Product ignored isolated userData");
  assert.equal(await realpath(paths.sessionData), expected, "Product sessionData escaped the isolated run");
  const actualExecutable = await realpath(paths.executable);
  assert.equal(actualExecutable, candidate.executable, "Product executed an unexpected candidate path");
  report.applicationExecutable = relative(resolve(root, "../.."), actualExecutable).split(sep).join("/");
  report.isolation = { userDataVerified: true, sessionDataVerified: true, userProfilesReused: false };
}
function beginPageShutdown(phase) {
  if (!page) return;
  page.removeAllListeners("pageerror");
  page.on("pageerror", error => {
    if (/Error invoking remote method '[^']+': Error: Application is shutting down/.test(error.message))
      report.teardownPageErrors.push({ phase, at: new Date().toISOString(), message: error.message });
    else errors.push(error.message);
  });
}
function mcpValue(response) {
  for (const block of response?.content ?? []) {
    if (block.type !== "text") continue;
    try { const value = JSON.parse(block.text);return value.result ?? value; } catch { /* inspect the next structured block */ }
  }
  return {};
}
async function rememberBrowser(launched, engine, osIdentity) {
  const pid = osIdentity?.pid ?? launched.pid;
  assert.ok(Number.isInteger(pid) && pid > 1);
  const observed = await inspectProcess(candidate.runtime.assets, pid, osIdentity?.start);
  assert.ok(observed.start && ["same-running", "different"].includes(observed.status), "Browser main identity unavailable");
  if (osIdentity) assert.equal(observed.status, "same-running", "Observed browser identity changed");
  if (!browserProcesses.some(value => value.pid === pid && value.start === observed.start)) {
    const endpoint = launched.cdpEndpoint ? new URL(launched.cdpEndpoint) : undefined;
    if (endpoint) assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname));
    browserProcesses.push({ kind: "browser-main", engine, profileId: launched.id, ...osIdentity, pid, start: observed.start,
      controlPort: endpoint ? Number(endpoint.port) : null });
    if (linuxCheckpoint) await linuxCheckpoint.main(browserProcesses.at(-1));
  }
  return launched;
}
async function launchProfile(id, engine) {
  const attempt = { engine, stage, completed: false };
  (report.browserLaunches ??= []).push(attempt);
  const parent = applicationActors.find(value => value.kind === "product-main");
  const before = engine === "camoufox" ? await browserIdentityObserver.snapshot(parent) : undefined;
  const launched = await api(value => window.multizen.profiles.launch(value), id);
  const observed = engine === "camoufox" && launched.pid === 0
    ? await browserIdentityObserver.afterLaunch(parent, before, launched.pid) : undefined;
  const result = await rememberBrowser(launched, engine, observed);
  attempt.completed = true;
  return result;
}
async function waitMcpText(client, id, expected, phase) {
  const started = Date.now(), end = started + 20000;
  let attempts = 0, coverageFailures = 0, last = {};
  do {
    const response = await within(client.callTool({ name: "extract", arguments: { profile_id: id } }), Math.max(1, end - Date.now()), "PRODUCT_DOM_READY_TIMEOUT");
    const snapshot = mcpValue(response);attempts++;
    const failedFrames = Array.isArray(snapshot.coverage?.frames_failed) ? snapshot.coverage.frames_failed.length : null;
    if (failedFrames) coverageFailures++;
    last = { url: snapshot.url ?? null, title: snapshot.title ?? null, failedFrames, extractError: response.isError === true,
      textLength: typeof snapshot.text === "string" ? snapshot.text.length : 0 };
    if (!response.isError && typeof snapshot.text === "string" && snapshot.text.includes(expected)) {
      report.domReadiness.push({ phase, profileId: id, expected, attempts, coverageFailures, elapsedMs: Date.now() - started, ready: true, last });
      if (linuxCheckpoint) await linuxCheckpoint.content(id);
      return;
    }
    await new Promise(yes => setTimeout(yes, 100));
  } while (Date.now() < end);
  report.domReadiness.push({ phase, profileId: id, expected, attempts, coverageFailures, elapsedMs: Date.now() - started, ready: false, last });
  assert.fail(`Actual browser body did not contain ${expected} within 20 seconds: ${JSON.stringify(last)}`);
}
try {
  candidate = await inspectProduct(values.executable, run);
  executablePath = candidate.executable;
  if (values["mounted-session"]) {
    assert.ok(xrayRun && !reuseId && process.platform === "linux" && process.env.PRODUCT_PHASE === "m5");
    const { openMountedMatrixSession } = await import("../../../scripts/xray-cross-platform/m5/installation/matrix-session.mjs");
    mountedSession = await openMountedMatrixSession(values["mounted-session"], candidate, sharedMatrix);
    report.mountedSession = mountedSession.evidence;
  }
  report.candidate = candidate.evidence;
  report.sourceSha256 = Object.fromEntries(await Promise.all([
    "scripts/test-network-app.mjs", "scripts/fixtures/xray-app-peers.mjs", "src/main/xray/VlessRuntimeService.ts",
    "src/main/xray/XrayProcessAdapter.ts", "src/main/xray/config.ts", "resources/xray/host-posix/main.c",
    "resources/xray/XrayHost.cs", "src/main/AppNetwork.ts",
  ].map(async name => [name, await hashFile(join(root, name))])));
  report.sourceSha256.productHarnessSupport = await hashFile(resolve(root, "../../scripts/xray-cross-platform/m4/product/support.mjs"));
  report.sourceSha256.browserIdentity = await hashFile(resolve(root, "../../scripts/xray-cross-platform/m4/product/browser-identity.mjs"));
  report.sourceSha256.processObserver = await hashFile(resolve(root, "../../scripts/xray-cross-platform/m4/product/process-observer.c"));
  report.sourceSha256.failClosedOracle = await hashFile(resolve(root, "../../scripts/xray-cross-platform/m4/product/fail-closed-oracle.mjs"));
  report.sourceSha256.snapshotRegistry = await hashFile(resolve(root, "../../packages/browser-automation/src/execution/SnapshotRegistry.ts"));
  report.sourceSha256.snapshotTypes = await hashFile(resolve(root, "../../packages/browser-automation/src/execution/types.ts"));
  if (mountedSession) report.sourceSha256.mountedMatrixSession = mountedSession.evidence.adapterSha256;
  console.log("Preparing isolated browser engine copies...");
  const engineSource = reuseId ? resolve(root, "release/network-acceptance/runs", reuseId, "userData") : resolve(values["engines-directory"]);
  report.engines = await copyVerifiedEngines(engineSource, data);
  report.boundaries.push("Only receipt-verified task-owned engine files are copied; no profile/userData reuse and no shared writable junction");
  // This is an isolated COPY of the engine. Enterprise trust applies only to
  // disposable Firefox profiles launched by this test, not OS/user installs.
  const policyDirectory = await firefoxPolicyDirectory(data);
  await mkdir(policyDirectory, { recursive: true });
  await writeFile(
    join(policyDirectory, "policies.json"),
    JSON.stringify({ policies: { Certificates: { Install: [caPath] }, DisableAppUpdate: true } }),
  );
  await sealOwnedEngineCache(data, { verified: true, source: "copied-owned-cache", sourceReceiptSha256: report.engines.sourceReceiptSha256 });
  if (process.platform === "linux" && process.env.PRODUCT_PHASE === "m5") {
    const { openLinuxEngineCheckpoint } = await import("../../../scripts/xray-cross-platform/m5/linux/engine-checkpoint.mjs");
    linuxCheckpoint = await openLinuxEngineCheckpoint({ data, engineSource, candidate, evidence, mountedSession });
    report.linuxSandbox = linuxCheckpoint.proof;
  }
  browserIdentityObserver = await createBrowserIdentityObserver({ candidate, data, stage: run });
  report.browserIdentity = browserIdentityObserver.evidence;
  const portProbe = tcpServer();
  await new Promise((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const mcpPort = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));
  await writeFile(
    join(data, "settings.json"),
    JSON.stringify({
      uiLanguage: "zh-CN",
      closeToTray: false,
      startupInitialized: true,
      autoUpdate: false,
      engineAutoUpdate: false,
      mcpHttpEnabled: true,
      mcpHttpPort: mcpPort,
      appProxyMode: "direct",
    }),
  );
  const key = await readFile(resolve(root, "tests/fixtures/network-test-key.pem"));
  const cert = await readFile(resolve(root, "tests/fixtures/network-geo-cert.pem"));
  const origins = [];
  let bypassHits = 0;
  const secureOrigins = [];
  const geos = [];
  for (const label of sharedMatrix ? ["ONE", "TWO", "THREE"] : ["ONE", "TWO"]) {
    const handler = (req, res) => {
      if (req.url === "/must-not-bypass") bypassHits++;
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<title>${label}</title><body>EXIT_${label}<span id="ws"></span><script>const ws=new WebSocket((location.protocol==='https:'?'wss:':'ws:')+'//'+location.host+'/socket');ws.onmessage=e=>document.querySelector('#ws').textContent=e.data;</script></body>`,
      );
    };
    const origin = httpServer(handler);
    const secure = httpsServer({ key, cert }, handler);
    for (const server of [origin, secure]) {
      const wss = new WebSocketServer({ server });
      wss.on("connection", (socket) => socket.send(`WS_${label}`));
      managed.push({
        close: async () => {
          for (const client of wss.clients) client.terminate();
          wss.close();
        },
      });
    }
    origins.push(await listen(origin));
    secureOrigins.push(await listen(secure));
    geos.push(
      await listen(
        httpsServer({ key, cert }, (_req, res) => {
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              ip: label === "ONE" ? "192.0.2.10" : "192.0.2.20",
              country_code: "US",
              country_name: "United States",
              timezone: "America/New_York",
              city: "Fixture",
              latitude: 40,
              longitude: -74,
            }),
          );
        }),
      ),
    );
  }
  const geoHosts = new Set(["ipapi.co", "ipwho.is", "ipinfo.io", "get.geojs.io"]);
  const exits = [];
  const websiteRoute = (target, i) =>
    geoHosts.has(target.host)
      ? { host: "127.0.0.1", port: geos[i] }
      : target.host === "website.invalid"
        ? { host: "127.0.0.1", port: origins[i] }
        : target.host === "localhost" && target.port === secureOrigins[0]
          ? { host: "127.0.0.1", port: secureOrigins[i] }
          : target.host === "127.0.0.1" && target.port === origins[0]
            ? { host: "127.0.0.1", port: origins[i] }
            : null;
  for (let i = 0; i < origins.length; i++)
    exits.push(
      await proxy("socks5", {
        auth: { username: "fixture-user", password: "fixture-pass" },
        route: (target) => websiteRoute(target, i),
      }),
    );
  const fronts = [];
  for (let i = 0; i < origins.length; i++)
    fronts.push(
      await proxy("http", {
        route: (target) => {
          const sharedExit = sharedMatrix
            ? /^shared-exit-([01])\.invalid$/.exec(target.host)
            : null;
          if (sharedExit && target.port === 1080)
            return { host: "127.0.0.1", port: exits[Number(sharedExit[1])].port };
          return target.host === "exit.invalid" && target.port === 1080
            ? { host: "127.0.0.1", port: exits[i].port }
            : websiteRoute(target, i);
        },
      }),
    );
  const xpeers = [];
  if (xrayRun)
    for (const front of fronts) {
      const peer = await xrayAppPeer({ root, corePath: candidate.runtime.assets.corePath, frontPort: front.port, key, cert, managed, records: peerRecords });
      xpeers.push(peer);credentialValues.push(peer.uuid);
    }
  const env = {
    ...process.env,
    MULTIZEN_NO_TELEMETRY: "1", MULTIZEN_USER_DATA_DIR: data,
    MULTIZEN_BROWSER_DIAGNOSTICS: "1",
    MULTIZEN_XRAY_DIAGNOSTICS: "1",
    NODE_EXTRA_CA_CERTS: caPath,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  delete env.MULTIZEN_SKIP_ENGINE_BOOTSTRAP;
  stage = "launch";
  console.log("Launching isolated desktop application...");
  app = await launchApplication({
    ...(process.platform === "linux" ? { chromiumSandbox: true } : {}),
    executablePath,
    args: packaged ? [] : [root],
    cwd: root,
    env,
    timeout: 60000,
  });
  app.process().stdout?.on("data", (chunk) => {
    logs = (logs + chunk).slice(-65536);
  });
  app.process().stderr?.on("data", (chunk) => {
    logs = (logs + chunk).slice(-65536);
  });
  applicationActors = await captureApplicationProcesses(app, candidate);
  report.applicationActors = applicationActors;
  if (process.platform === "linux") {
    report.linuxLaunches = [await captureLinuxElectronLaunch(app, applicationActors)];
    assertLinuxElectronLaunch(report.linuxLaunches[0]);
  }
  if (linuxCheckpoint) await linuxCheckpoint.application(applicationActors);
  await app.context().route(/^https?:/, (route) => route.abort());
  page = await app.firstWindow();
  page.setDefaultTimeout(20000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForFunction(
    () => !!window.multizen?.network && document.documentElement.lang === "zh-CN",
  );
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), packaged);
  await verifyApplicationIsolation();
  report.appVersion = await app.evaluate(({ app }) => app.getVersion());
  if (await page.getByRole("button", { name: "继续", exact: true }).isVisible()) {
    await page.getByRole("button", { name: "继续", exact: true }).click();
    await page.getByRole("button", { name: "创建配置", exact: true }).click();
  }
  await page.getByRole("button", { name: /^代理管理/ }).click();
  await page.getByRole("button", { name: "新增代理", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("代理名称", { exact: true }).fill("Front ONE");
  await chooseSelect(dialog.getByLabel("类型", { exact: true }), "http");
  await dialog.getByLabel("主机", { exact: true }).fill("127.0.0.1");
  await dialog.getByLabel("端口", { exact: true }).fill(String(fronts[0].port));
  await dialog.getByRole("button", { name: "保存代理", exact: true }).click();
  await page.getByRole("article", { name: "Front ONE" }).waitFor();
  let a1 = (await api(() => window.multizen.network.list())).find((p) => p.name === "Front ONE");
  assert.ok(a1);
  let a2 = await api((input) => window.multizen.network.create(input), {
    name: "Front TWO",
    type: "http",
    host: "127.0.0.1",
    port: fronts[1].port,
  });
  if (xrayRun) {
    await page.getByRole("tab", { name: "Xray 实例", exact: true }).click();
    await page.getByRole("button", { name: "新建 Xray 实例", exact: true }).click();
    const editor = page.getByRole("dialog");
    await editor.getByLabel("VLESS 链接（可选）").fill(xpeers[0].uri);
    await editor.getByRole("button", { name: "解析链接", exact: true }).click();
    await editor.getByLabel("实例名称", { exact: true }).fill("Shared ONE");
    await editor.getByRole("button", { name: "保存实例", exact: true }).click();
    await page.getByRole("article", { name: "Shared ONE" }).waitFor();
    const node = (await api(() => window.multizen.xray.nodes()))[0];
    const node2 = await api(
      async (uri) =>
        window.multizen.xray.saveNode({
          ...(await window.multizen.xray.parse(uri)),
          name: "VLESS TWO",
        }),
      xpeers[1].uri,
    );
    const card = page.getByRole("article", { name: "Shared ONE" });
    await card.getByRole("button", { name: "启用", exact: true }).click();
    // Runtime startup is bounded at 30s including cleanup; allow the UI to
    // publish that result before the harness captures a failed readiness check.
    stage = "xray-instance-enable";
    await card.getByText("本地入口就绪", { exact: true }).waitFor({ timeout: 35000 });
    a1 = (await api(() => window.multizen.xray.list()))[0];
    a2 = await api(async (id) => {
      const i = await window.multizen.xray.create("Shared TWO", id);
      await window.multizen.xray.action(i.id, "enable");
      return i;
    }, node2.id);
    assert.equal((await api(() => window.multizen.xray.preflight())).integrity, true);
    assert.equal(
      JSON.stringify(await api(() => window.multizen.xray.nodes())).includes(xpeers[0].uuid),
      false,
    );
    check(
      "real VLESS import UI, independent instance enable, dynamic port ownership self-check and credential-free readback",
    );
  }
  const appBinding = (id) =>
    xrayRun
      ? { appProxyMode: "xray", appXrayInstanceId: id }
      : { appProxyMode: "catalog", appProxyId: id };
  if (sharedMatrix) {
    stage = "three-instances-six-browsers";
    const third = await api(async (uri) => {
      const node = await window.multizen.xray.saveNode({
        ...(await window.multizen.xray.parse(uri)),
        name: "VLESS THREE",
      });
      const instance = await window.multizen.xray.create("Shared THREE", node.id);
      await window.multizen.xray.action(instance.id, "enable");
      return instance;
    }, xpeers[2].uri);
    const instances = [a1, a2, third],
      exitIds = [];
    for (let j = 0; j < 2; j++)
      exitIds.push(
        (
          await api((input) => window.multizen.network.create(input), {
            name: `Shared exit ${j}`,
            type: "socks5",
            host: `shared-exit-${j}.invalid`,
            port: 1080,
            username: "fixture-user",
            password: "fixture-pass",
          })
        ).id,
      );
    const system = await api(() => window.multizen.system.info());
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } =
      await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const client = new Client(
      { name: "shared-xray-acceptance", version: "1" },
      { capabilities: {} },
    );
    client.onerror = () => {};
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", system.mcpHttpUrl), {
        requestInit: { headers: { Authorization: `Bearer ${system.mcpAuthToken}` } },
      }),
    );
    const environments = [];
    async function expectExit(profileId, label) {
      const nav = await client.callTool({
        name: "navigate",
        arguments: { profile_id: profileId, url: "http://website.invalid/shared" },
      });
      assert.notEqual(nav.isError, true, JSON.stringify(nav));
      await waitMcpText(client, profileId, `EXIT_${label}`, "shared-http");
      await waitMcpText(client, profileId, `WS_${label}`, "shared-websocket");
    }
    try {
      for (const [i, instance] of instances.entries())
        for (let j = 0; j < 2; j++) {
          const label = j === 0 ? "ONE" : "TWO";
          const profile = await createRoutingProfile({
            name: `Shared ${i + 1} environment ${j + 1}`,
            engine: j === 0 ? "cloakbrowser" : "camoufox",
            startUrl: "about:blank",
            // Camoufox carries the disposable test CA policy in its bundle;
            // use the legacy policy so routing, not privacy, is under test.
            fingerprint: { privacy: { schemaVersion: 1 } },
            network: {
              version: 1,
              mode: "chain",
              upstream: { source: "xray", instanceId: instance.id },
              exitProxyId: exitIds[j],
            },
          });
          await launchProfile(profile.id, j === 0 ? "cloakbrowser" : "camoufox");
          environments.push({ id: profile.id, label });
          await expectExit(profile.id, label);
          check(
            `instance ${i + 1}: real ${j === 0 ? "Chromium" : "Camoufox"} uses its own exit ${label}`,
          );
        }
      const states = await api(() => window.multizen.xray.list());
      assert.equal(states.length, 3);
      assert.equal(new Set(states.map((i) => i.port)).size, 3);
      assert.equal(new Set(states.map((i) => i.pid)).size, 3);
      assert.ok(
        states.every(
          (i) =>
            i.status === "ready" &&
            i.consumers.filter((c) => c.kind === "environment").length === 2,
        ),
      );
      report.sharedInstances = states.map((i) => ({
        name: i.name,
        port: i.port,
        pid: i.pid,
        environmentCount: i.consumers.filter((c) => c.kind === "environment").length,
      }));
      await api((patch) => window.multizen.settings.update(patch), appBinding(third.id));
      const geo = await api((id) => window.multizen.network.testSaved(id), environments[5].id);
      assert.equal(geo.geo.ip, "192.0.2.20");
      for (const instance of instances) {
        const blocked = await api(async (id) => {
          try {
            await window.multizen.xray.action(id, "restart");
            return "unexpected";
          } catch (e) {
            return e.message;
          }
        }, instance.id);
        assert.match(blocked, /XRAY_IN_USE/);
      }
      await page.getByRole("tab", { name: "Xray 实例", exact: true }).click();
      await screenshot("six-environments.png");
      check(
        "three owned Xray ports serve six simultaneous real browser environments; each shared instance reaches two distinct authenticated exits and blocks restart",
      );
      await api((id) => window.multizen.profiles.close(id), environments[0].id);
      const remaining = (await api(() => window.multizen.xray.list())).find((i) => i.id === a1.id);
      assert.equal(remaining.port, states.find((i) => i.id === a1.id).port);
      assert.equal(remaining.consumers.filter((c) => c.kind === "environment").length, 1);
      for (const environment of environments.slice(1))
        await expectExit(environment.id, environment.label);
      for (const environment of environments.slice(1))
        await api((id) => window.multizen.profiles.close(id), environment.id);
      assert.ok(
        (await api(() => window.multizen.xray.list())).every(
          (i) => i.status === "ready" && i.consumers.length === 0,
        ),
      );
      check(
        "closing one real environment preserves all five peers; closing all six leaves three enabled instances with zero consumers",
      );
    } finally {
      await client.close();
    }
  } else {
    const b = await api((input) => window.multizen.network.create(input), {
      name: "Authenticated exit",
      type: "socks5",
      host: "exit.invalid",
      port: 1080,
      username: "fixture-user",
      password: "fixture-pass",
    });
    assert.equal(
      JSON.stringify(await api(() => window.multizen.network.list())).includes("fixture-pass"),
      false,
    );
    check(
      "real Chinese catalog UI creates a proxy; IPC stores authenticated exit without credential readback",
    );
    stage = "configure";
    await page.getByRole("tab", { name: "程序代理", exact: true }).click();
    await chooseSelect(page.getByLabel("联网方式", { exact: true }), xrayRun ? "xray" : "catalog");
    await chooseSelect(page
      .getByLabel(xrayRun ? "选择已启用的 Xray 实例" : "请选择代理", { exact: true }), a1.id);
    expectedProgramRoute = xrayRun ? { mode: "xray", xrayInstanceId: a1.id } : { mode: "catalog", proxyId: a1.id };
    await page.getByRole("button", { name: "保存代理", exact: true }).click();
    await page.getByText("代理已保存", { exact: true }).waitFor();
    report.programRoutePersistence = { expected: expectedProgramRoute, actual: await persistedProgramRoute() };
    for (const [key, value] of Object.entries(expectedProgramRoute))
      assert.equal(report.programRoutePersistence.actual[key], value, "PROGRAM_ROUTE_NOT_PERSISTED");
    const route = { version: 1, mode: "chain", upstream: { source: "app" }, exitProxyId: b.id };
    const p1 = await createRoutingProfile({
      name: "Chromium chain ONE",
      engine: "cloakbrowser",
      startUrl: "http://website.invalid/",
      network: route,
    });
    stage = "geo";
    const geo = await api((id) => window.multizen.network.testSaved(id), p1.id);
    assert.equal(geo.geo.ip, "192.0.2.10");
    assert.ok(fronts[0].attempts.some((r) => r.host === "exit.invalid"));
    assert.ok(exits[0].attempts.some((r) => r.host === "ipapi.co"));
    check(
      "real saved-route HTTPS geo test traverses A then authenticated B with remote hostname forwarding",
    );
    stage = "chromium";
    const launched1 = await launchProfile(p1.id, "cloakbrowser");
    assert.ok(launched1.pid > 0);
    const { chromium } = await import("playwright-core");
    const browser = await chromium.connectOverCDP(launched1.cdpEndpoint);
    const browserPage = browser.contexts()[0].pages()[0];
    await browserPage.waitForFunction(() => document.body?.textContent?.includes("EXIT_ONE"));
    if (xrayRun) {
      const shared = await createRoutingProfile({
        name: "Shared instance consumer",
        engine: "cloakbrowser",
        startUrl: "http://website.invalid/",
        network: { version: 1, mode: "xray", instanceId: a1.id },
      });
      const live = await launchProfile(shared.id, "cloakbrowser");
      const attached = await chromium.connectOverCDP(live.cdpEndpoint);
      await attached
        .contexts()[0]
        .pages()[0]
        .waitForFunction(() => document.body?.textContent?.includes("EXIT_ONE"));
      const state = (await api(() => window.multizen.xray.list())).find((i) => i.id === a1.id);
      assert.equal(state.consumers.filter((c) => c.kind === "environment").length, 2);
      const rejection = await api(async (id) => {
        try {
          await window.multizen.xray.action(id, "disable");
          return "unexpected";
        } catch (e) {
          return e.message;
        }
      }, a1.id);
      assert.match(rejection, /XRAY_IN_USE/);
      await api((id) => window.multizen.profiles.close(id), shared.id);
      assert.equal(
        (await api(() => window.multizen.xray.list())).find((i) => i.id === a1.id).port,
        state.port,
      );
      check(
        "two real environments share one enabled Xray port; active use blocks stop; closing one retains the instance",
      );
    }
    check(
      `real CloakBrowser renders a page served only through ${xrayRun ? "VLESS" : "HTTP"} A -> authenticated SOCKS5 B`,
    );
    await api((patch) => window.multizen.settings.update(patch), appBinding(a2.id));
    assert.equal((await api((id) => window.multizen.network.state(id), p1.id)).pending, true);
    await browserPage.goto("http://website.invalid/after-change");
    assert.match(await browserPage.textContent("body"), /EXIT_ONE/);
    const runningGeo = await api((id) => window.multizen.network.testRunning(id), p1.id);
    assert.equal(runningGeo.geo.ip, "192.0.2.10");
    const savedGeo = await api((id) => window.multizen.network.testSaved(id), p1.id);
    assert.equal(savedGeo.geo.ip, "192.0.2.20");
    check(
      "application proxy change preserves the live browser route and separates running/saved geo results",
    );
    stage = "firefox";
    const p2 = await createRoutingProfile({
      name: "Camoufox chain TWO",
      engine: "camoufox",
      startUrl: "http://website.invalid/",
      network: route,
      // This matrix tests Xray routing, not privacy. Keep the legacy policy so
      // the test CA policy can be installed in the disposable Camoufox bundle
      // without invalidating the measured kernel's exact resource manifest.
      fingerprint: { privacy: { schemaVersion: 1 } },
    });
    await launchProfile(p2.id, "camoufox");
    const system = await api(() => window.multizen.system.info());
    assert.ok(
      system.mcpHttpUrl && system.mcpAuthToken,
      "Isolated MCP transport needed to inspect Firefox",
    );
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } =
      await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const client = new Client({ name: "network-acceptance", version: "1" }, { capabilities: {} });
    client.onerror = () => {};
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", system.mcpHttpUrl), {
        requestInit: { headers: { Authorization: `Bearer ${system.mcpAuthToken}` } },
      }),
    );
    const firefoxNavigation = await client.callTool({
      name: "navigate",
      arguments: { profile_id: p2.id, url: "http://website.invalid/ready" },
    });
    assert.notEqual(firefoxNavigation.isError, true, JSON.stringify(firefoxNavigation));
    await waitMcpText(client, p2.id, "EXIT_TWO", "initial-firefox");
    async function call(name, args) {
      return client.callTool({ name, arguments: args });
    }
    async function waitText(id, expected) {
      return waitMcpText(client, id, expected, "normal-browser-matrix");
    }
    for (const p of [p1, p2]) {
      const label = p.id === p1.id ? "ONE" : "TWO";
      await waitText(p.id, `WS_${label}`);
      const loopback = await call("navigate", {
        profile_id: p.id,
        url: `http://127.0.0.1:${origins[0]}/loopback`,
      });
      assert.notEqual(loopback.isError, true, JSON.stringify(loopback));
      await waitText(p.id, `EXIT_${label}`);
      // Trust is scoped to this disposable browser context/profile only, never the OS or production.
      // Install the fixture exception BEFORE navigating. Sending an untrusted
      // navigation first can commit chrome-error:// after the second goto has
      // begun, cancelling that goto even though its certificate is now trusted.
      if (p.id === p1.id) {
        const cdp = await browserPage.context().newCDPSession(browserPage);
        await cdp.send("Security.setIgnoreCertificateErrors", { ignore: true });
        await browserPage.goto(`https://localhost:${secureOrigins[0]}/tls`);
      } else {
        const tls = await call("navigate", {
          profile_id: p.id,
          url: `https://localhost:${secureOrigins[0]}/tls`,
        });
        assert.notEqual(tls.isError, true, JSON.stringify(tls));
      }
      await waitText(p.id, `EXIT_${label}`);
      await waitText(p.id, `WS_${label}`);
      check(
        `${p.engine}: HTTP, HTTPS, WS, WSS and loopback targets traverse the chain (isolated certificate trust/exception)`,
      );
    }
    const listed = await client.callTool({ name: "list_proxies", arguments: {} });
    assert.equal(JSON.stringify(listed).includes("fixture-pass"), false);
    check(
      "real Camoufox renders through the new route; MCP observes the result and returns credential-free proxy records",
    );
    await api((id) => window.multizen.profiles.close(id), p1.id);
    const second = await client.callTool({
      name: "navigate",
      arguments: { profile_id: p2.id, url: "http://website.invalid/independent" },
    });
    assert.notEqual(second.isError, true, JSON.stringify(second));
    const finalExtract = await client.callTool({
      name: "extract",
      arguments: { profile_id: p2.id },
    });
    assert.match(JSON.stringify(finalExtract), /EXIT_TWO/);
    check("closing one browser does not interrupt the other environment proxy bridge");
    await page.getByRole("tab", { name: "环境代理", exact: true }).click();
    await screenshot("proxy-management.png");
    await api((id) => window.multizen.profiles.close(id), p2.id);
    stage = "mode-matrix";
    const single = await api((input) => window.multizen.network.create(input), {
      name: "Reachable single exit",
      type: "socks5",
      host: "127.0.0.1",
      port: exits[0].port,
      username: "fixture-user",
      password: "fixture-pass",
    });
    await api((patch) => window.multizen.settings.update(patch), appBinding(a1.id));
    for (const engine of ["cloakbrowser", "camoufox"]) {
      const p = await createRoutingProfile({
        name: `${engine} modes`,
        engine,
        startUrl: "about:blank",
        network: { version: 1, mode: "direct" },
        // The matrix exercises routing and the disposable test CA, not the
        // measured privacy policy or its kernel manifest.
        fingerprint: { privacy: { schemaVersion: 1 } },
      });
      for (const network of [
        { version: 1, mode: "direct" },
        { version: 1, mode: "profile", proxyId: single.id },
        { version: 1, mode: "app" },
        ...(xrayRun ? [{ version: 1, mode: "xray", instanceId: a1.id }] : []),
      ]) {
        stage = `mode-matrix:${engine}:${network.mode}`;
        await api(({ id, network }) => window.multizen.profiles.update(id, { network }), {
          id: p.id,
          network,
        });
        const launched = await launchProfile(p.id, engine);
        const url =
          network.mode === "direct"
            ? `http://127.0.0.1:${origins[0]}/direct`
            : "http://website.invalid/mode";
        const nav = await call("navigate", { profile_id: p.id, url });
        if (nav.isError)
          console.error(
            "Navigation evidence",
            JSON.stringify({
              navigation: nav,
              document: await call("extract", { profile_id: p.id }),
              frontAttempts: fronts.map((p) => p.attempts.slice(-12)),
              instances: xrayRun ? await api(() => window.multizen.xray.list()) : [],
            }),
          );
        assert.notEqual(nav.isError, true, JSON.stringify(nav));
        await waitText(p.id, "WS_ONE");
        const tlsUrl = `https://localhost:${secureOrigins[0]}/mode`;
        if (engine === "cloakbrowser") {
          const instance = await chromium.connectOverCDP(launched.cdpEndpoint);
          const tab = instance.contexts()[0].pages()[0];
          const session = await tab.context().newCDPSession(tab);
          await session.send("Security.setIgnoreCertificateErrors", { ignore: true });
          await tab.goto(tlsUrl);
        } else {
          const tls = await call("navigate", { profile_id: p.id, url: tlsUrl });
          assert.notEqual(tls.isError, true, JSON.stringify(tls));
        }
        await waitText(p.id, "WS_ONE");
        check(
          `${engine}: ${network.mode} mode renders HTTP, HTTPS, WS and WSS through the expected route`,
        );
        if (network.mode === "app") {
          const parent = applicationActors.find(value => value.kind === "product-main");
          const before = engine === "camoufox" ? await browserIdentityObserver.snapshot(parent) : undefined;
          const relaunched = await api(
            (id) =>
              Promise.all([
                window.multizen.profiles.close(id),
                window.multizen.profiles.launch(id),
              ]),
            p.id,
          );
          const observed = engine === "camoufox" && relaunched[1].pid === 0
            ? await browserIdentityObserver.afterLaunch(parent, before, relaunched[1].pid) : undefined;
          await rememberBrowser(relaunched[1], engine, observed);
          const restarted = await call("navigate", {
            profile_id: p.id,
            url: "http://website.invalid/restarted",
          });
          assert.notEqual(restarted.isError, true, JSON.stringify(restarted));
          await waitText(p.id, "WS_ONE");
          check(`${engine}: concurrent stop/relaunch leaves the new route ready and usable`);
        }
        await api((id) => window.multizen.profiles.close(id), p.id);
      }
    }
    stage = "fail-closed";
    await api((patch) => window.multizen.settings.update(patch), appBinding(a2.id));
    await api(({ id, network }) => window.multizen.profiles.update(id, { network }), {
      id: p2.id,
      network: {
        ...route,
        upstream: xrayRun
          ? { source: "xray", instanceId: a1.id }
          : { source: "catalog", proxyId: a1.id },
      },
    });
    for (const id of [p1.id, p2.id]) await launchProfile(id, id === p1.id ? "cloakbrowser" : "camoufox");
    const negativeUrl = `http://127.0.0.1:${origins[0]}/must-not-bypass`;
    const baseline = await fetch(negativeUrl, { signal: AbortSignal.timeout(3000) });
    assert.match(await baseline.text(), /EXIT_ONE/);
    assert.equal(bypassHits, 1, "Independent reachable-origin counter must work before the fault");
    report.failClosed = { reachableOriginConfirmed: true, baselineHits: bypassHits, observations: [] };
    bypassHits = 0;
    await fronts[1].close();
    await exits[0].close();
    for (const id of [p1.id, p2.id]) {
      const engine = id === p1.id ? "cloakbrowser" : "camoufox";
      const observation = { engine, targetUrl: negativeUrl, confirmed: false, attempts: [], profileClosed: false, originHitsAfterClose: null };
      // Retain failed evidence too: assertions must not erase the very result
      // needed to distinguish a product failure from an observation failure.
      report.failClosed.observations.push(observation);
      let failed;
      try {
        try {
          failed = await within(call("navigate", { profile_id: id, url: negativeUrl }), 12000, "PRODUCT_NEGATIVE_NAVIGATION_TIMEOUT");
          observation.navigation = { isError: failed.isError === true, value: mcpValue(failed) };
        } catch (error) { observation.navigationCallError = { errorCode: error.errorCode ?? error.code ?? null, message: error.message }; }
        const started = Date.now(), deadline = started + 5000;
        do {
          let extracted;
          const attempt = { elapsedMs: Date.now() - started };
          try { extracted = await within(call("extract", { profile_id: id }), Math.max(1, Math.min(1500, deadline - Date.now())), "PRODUCT_NEGATIVE_EXTRACT_TIMEOUT"); }
          catch (error) { attempt.extractCallError = { errorCode: error.errorCode ?? error.code ?? null, message: error.message }; }
          const classified = classifyFailClosed({ engine, targetUrl: negativeUrl, navigationResponse: failed, extractResponse: extracted, originHits: bypassHits });
          attempt.documentProbeSource = "read-only snapshot.document; no legacy evaluation or reconciliation";
          Object.assign(attempt, classified);
          observation.attempts.push(attempt);
          Object.assign(observation, { confirmed: classified.confirmed, reason: classified.reason, navigationError: classified.navigationError,
            errorCode: classified.errorCode, navigationState: classified.navigationState, snapshot: classified.snapshot });
          if (classified.confirmed || bypassHits !== 0 || Date.now() >= deadline) break;
          // Only observe the same navigation; never replay a failed browser action.
          await new Promise(yes => setTimeout(yes, Math.min(100, deadline - Date.now())));
        } while (Date.now() < deadline);
        observation.observationElapsedMs = Date.now() - started;
      } finally {
        try { await within(api(value => window.multizen.profiles.close(value), id), 15000, "PRODUCT_NEGATIVE_PROFILE_CLOSE_TIMEOUT"); observation.profileClosed = true; }
        finally { observation.originHitsAfterClose = bypassHits; }
      }
      assert.equal(bypassHits, 0, "Reachable origin received traffic after the proxy fault");
      assert.equal(observation.confirmed, true, `${engine}: no positive transport/error-document refusal evidence: ${JSON.stringify(observation)}`);
    }
    assert.equal(bypassHits, 0, "Reachable origin must receive no traffic while A is down");
    check(
      "Chromium refuses after A stops; Camoufox refuses after B stops; reachable origin receives zero bypass traffic",
    );
    await client.close();
    if (xrayRun) {
      await page.getByRole("tab", { name: "Xray 实例", exact: true }).click();
      await screenshot("xray-instances.png");
      const before = await api(() => window.multizen.xray.list());
      assert.equal(before.filter((i) => i.status === "ready").length, 2);
      assert.ok(before.every((i) => i.consumers.length === 0));
      const previousRoles = await captureProductCores(candidate.runtime.assets, before);
      beginPageShutdown("restart");
      await within(app.close(), 15000, "PRODUCT_APP_CLOSE_TIMEOUT");
      app = undefined;
      report.restartApplicationCleanup = await waitApplicationProcessesStopped(candidate.runtime.assets, applicationActors);
      report.restartCleanup = await waitProductCoresStopped(candidate.runtime.assets, previousRoles);
      app = await launchApplication({
        ...(process.platform === "linux" ? { chromiumSandbox: true } : {}),
        executablePath,
        args: packaged ? [] : [root],
        cwd: root,
        env,
        timeout: 60000,
      });
      applicationActors = await captureApplicationProcesses(app, candidate);
      report.restartedApplicationActors = applicationActors;
      if (process.platform === "linux") {
        report.linuxLaunches.push(await captureLinuxElectronLaunch(app, applicationActors));
        assertLinuxElectronLaunch(report.linuxLaunches.at(-1));
      }
      if (linuxCheckpoint) await linuxCheckpoint.application(applicationActors);
      page = await app.firstWindow();
      page.on("pageerror", error => errors.push(error.message));
      await page.waitForFunction(() => !!window.multizen?.xray);
      await verifyApplicationIsolation();
      const after = await api(() => window.multizen.xray.list());
      assert.equal(after.filter((i) => i.status === "ready").length, 2);
      for (const old of before)
        assert.notEqual(after.find((i) => i.id === old.id).generation, old.generation);
      check(
        "zero consumers keep shared instances enabled; full application restart restores enabled intent with fresh generations",
      );
    }
  }
  assert.deepEqual(errors, []);
  report.result = "PASS";
} catch (error) {
  report.result = "FAIL";
  report.stage = stage;
  report.error = error instanceof Error ? error.message : String(error);
  console.error("FAILED", stage, report.error);
  if (stage === "configure" && expectedProgramRoute) {
    try { report.programRoutePersistence = { expected: expectedProgramRoute, actual: await persistedProgramRoute(), observedAfterFailure: true }; }
    catch { report.programRoutePersistence = { expected: expectedProgramRoute, status: "UNAVAILABLE", observedAfterFailure: true }; }
  }
  if (app) {
    if (stage === "xray-instance-enable") {
      try { report.xrayEnableStates = (await api(() => window.multizen.xray.list())).map(({ status, errorCode }) => ({ status, errorCode })); }
      catch { report.xrayEnableStates = "UNAVAILABLE"; }
    }
    if (error.processInspection) report.processInspection = error.processInspection;
    report.startupDiagnostics = credentialValues.reduce((text, secret) => text.replaceAll(secret, "[redacted]"),
      logs.split(/\r?\n/).filter(line => /^\[multizen-(?:fingerprint|chromium|firefox|xray)\] (?:locale-probe-failure|initialization-failure|launch-failure|check-failure) /.test(line))
        .slice(-8).map(line => line.slice(0, 1500)).join("\n"));
    report.launchDiagnostic = credentialValues.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), logs.slice(-2000));
    console.error("Launch diagnostic:", report.launchDiagnostic);
  }
  if (page) {
    await page.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
    console.error(
      (
        await page
          .locator("body")
          .innerText()
          .catch(() => "")
      ).slice(0, 1800),
    );
  }
  process.exitCode = 1;
} finally {
  if (app) {
    let roles = [];
    if (xrayRun && page && candidate) {
      try { roles = await captureProductCores(candidate.runtime.assets, await api(() => window.multizen.xray.list())); }
      catch (error) { report.cleanupErrors.push({ stage: "capture-product-roles", errorCode: error.errorCode ?? error.name }); }
    }
    try {
      beginPageShutdown("final");
      await within(app.close(), 15000, "PRODUCT_APP_CLOSE_TIMEOUT");
      report.applicationCleanup = await waitApplicationProcessesStopped(candidate.runtime.assets, applicationActors);
      if (candidate) report.productCleanup = await waitProductCoresStopped(candidate.runtime.assets, roles);
    } catch (error) {
      report.cleanupErrors.push({ stage: "close-product", errorCode: error.errorCode ?? error.name });
      try { report.forcedApplicationCleanup = await terminateApplicationProcesses(candidate.runtime.assets, applicationActors); }
      catch (cleanupError) { report.cleanupErrors.push({ stage: "force-close-owned-product", errorCode: cleanupError.errorCode ?? cleanupError.name }); }
    }
  }
  if (candidate && browserProcesses.length) {
    const records = browserProcesses.map(value => ({ ...value, port: value.controlPort }));
    try {
      report.browserCleanup = { ...await waitProductCoresStopped(candidate.runtime.assets, records),
        scope: "Browser main identities and published control ports; descendants rely on production driver lifecycle", descendantsIndividuallyInspected: false };
    } catch (error) {
      report.cleanupErrors.push({ stage: "browser-main-cleanup", errorCode: error.errorCode ?? error.name });
      try { report.forcedBrowserCleanup = await terminateApplicationProcesses(candidate.runtime.assets, records); }
      catch (cleanupError) { report.cleanupErrors.push({ stage: "force-close-owned-browser", errorCode: cleanupError.errorCode ?? cleanupError.name }); }
    }
  }
  for (const service of managed.reverse()) {
    try { await within(service.close(), 6000, "PRODUCT_FIXTURE_CLOSE_TIMEOUT"); }
    catch (error) { report.cleanupErrors.push({ stage: "close-fixture", errorCode: error.errorCode ?? error.name }); }
  }
  if (peerRecords.some(record => !record.stopped || record.credentialInArgvOrEnv || record.credentialInOutput))
    report.cleanupErrors.push({ stage: "fixture-boundary", errorCode: "PRODUCT_FIXTURE_BOUNDARY_FAILED" });
  if (linuxCheckpoint) {
    try { report.linuxSandbox = await linuxCheckpoint.close(); }
    catch (error) { report.cleanupErrors.push({ stage: "linux-sandbox-checkpoint", errorCode: error.errorCode ?? error.name }); }
  }
  mountedSession?.dispose();
  if (report.cleanupErrors.length || errors.length) { report.result = "FAIL";process.exitCode = 1; }
  report.pageErrors = errors;
  report.finishedAt = new Date().toISOString();
  const redact = text => credentialValues.reduce((value, secret) => value.replaceAll(secret, "[redacted]"), text);
  const renderedReport = redact(JSON.stringify(report, null, 2));
  await writeFile(output, renderedReport);
  await writeFile(join(run, "report.json"), renderedReport);
  // Keep only this isolated test run for diagnostics; never delete the user's caches.
  await writeFile(join(run, "runtime.log"), redact(logs));
  if (caDir.startsWith(join(tmpdir(), "multizen-network-ca-")))
    await rm(caDir, { recursive: true, force: true });
  console.log(renderedReport);
}
