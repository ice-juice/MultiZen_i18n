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
  lstat,
  mkdtemp,
  rm,
  symlink,
  realpath,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { randomUUID, createHash } from "node:crypto";
import { build } from "esbuild";
import { _electron } from "playwright-core";
import { WebSocketServer } from "ws";
import { xrayAppPeer } from "./fixtures/xray-app-peers.mjs";

const root = resolve(fileURLToPath(new URL("../", import.meta.url)));
const require = createRequire(import.meta.url);
const packageArg = process.argv.indexOf("--executable");
const packaged = packageArg >= 0;
const xrayRun = process.argv.includes("--xray");
const sharedMatrix = process.argv.includes("--shared-matrix");
if (sharedMatrix && !xrayRun) throw Error("--shared-matrix requires --xray");
const reuseArg = process.argv.indexOf("--reuse-engines");
const reuseId = reuseArg >= 0 ? process.argv[reuseArg + 1] : undefined;
if (reuseArg >= 0 && !/^[a-f0-9-]{36}$/.test(reuseId ?? ""))
  throw Error("Expected an owned test run UUID");
if (packaged && !process.argv[packageArg + 1]) throw new Error("Missing --executable");
const executablePath = packaged ? resolve(process.argv[packageArg + 1]) : require("electron");
const run = resolve(root, "release/network-acceptance/runs", randomUUID());
const data = join(run, "userData");
const caDir = await mkdtemp(join(tmpdir(), "multizen-network-ca-"));
const caPath = join(caDir, "test-ca.pem");
await cp(resolve(root, "tests/fixtures/network-test-cert.pem"), caPath);
const evidence = resolve(
  root,
  "../../docs/audit/evidence",
  (sharedMatrix ? "xray-shared-" : xrayRun ? "xray-" : "network-") +
    (packaged ? "packaged" : "desktop"),
);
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
let app;
let page;
let stage = "prepare";
const errors = [];
let logs = "";
const report = {
  packaged,
  startedAt: new Date().toISOString(),
  result: "RUNNING",
  checks: [],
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
async function copyEngine(source, dest) {
  if (!(await lstat(source)).isDirectory()) throw new Error("Engine cache missing");
  await cp(source, dest, { recursive: true, errorOnExist: true, force: false });
}
async function api(fn, arg) {
  return page.evaluate(fn, arg);
}
try {
  if (packaged) {
    const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
    report.candidate = {
      executableSha256: sha256(await readFile(executablePath)),
      appAsarSha256: sha256(await readFile(join(dirname(executablePath), "resources/app.asar"))),
      xraySha256: sha256(await readFile(join(dirname(executablePath), "resources/xray/xray.exe"))),
    };
  }
  console.log("Preparing isolated browser engine copies...");
  if (reuseId) {
    const ownedRoot = await realpath(
      resolve(root, "release/network-acceptance/runs", reuseId, "userData"),
    );
    assert.ok(ownedRoot.startsWith(resolve(root, "release/network-acceptance/runs") + sep));
    for (const part of ["chromium/cloakbrowser", "camoufox"]) {
      const source = await realpath(join(ownedRoot, part));
      assert.ok(source.startsWith(ownedRoot + sep));
      await mkdir(dirname(join(data, part)), { recursive: true });
      await symlink(source, join(data, part), "junction");
    }
    report.boundaries.push(
      "Engine binaries reuse a previous owned isolated test cache; browser profiles and app database remain unique to this run",
    );
  } else {
    await copyEngine(
      join(process.env.APPDATA, "MultiZen/chromium/cloakbrowser"),
      join(data, "chromium/cloakbrowser"),
    );
    await copyEngine(
      resolve(root, "release/network-acceptance/engines/camoufox"),
      join(data, "camoufox"),
    );
  }
  // This is an isolated COPY of the engine. Enterprise trust applies only to
  // disposable Firefox profiles launched by this test, not OS/user installs.
  await mkdir(join(data, "camoufox/distribution"), { recursive: true });
  await writeFile(
    join(data, "camoufox/distribution/policies.json"),
    JSON.stringify({ policies: { Certificates: { Install: [caPath] }, DisableAppUpdate: true } }),
  );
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
    for (const front of fronts)
      xpeers.push(await xrayAppPeer({ root, frontPort: front.port, key, cert, managed }));
  const env = {
    ...process.env,
    MULTIZEN_NO_TELEMETRY: "1", MULTIZEN_USER_DATA_DIR: data,
    NODE_EXTRA_CA_CERTS: caPath,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  delete env.MULTIZEN_SKIP_ENGINE_BOOTSTRAP;
  stage = "launch";
  console.log("Launching isolated desktop application...");
  app = await _electron.launch({
    executablePath,
    args: packaged ? [] : [root],
    cwd: root,
    env,
    timeout: 60000,
  });
  app.process().stdout?.on("data", (chunk) => {
    logs += chunk;
  });
  app.process().stderr?.on("data", (chunk) => {
    logs += chunk;
  });
  // Preserve a bounded launch diagnostic from the owned fixture process; the
  // renderer intentionally exposes only a stable localized error code.
  await app.evaluate(({ ipcMain }) => {
    const handler = ipcMain._invokeHandlers.get("profiles:launch");
    ipcMain._invokeHandlers.set("profiles:launch", async (...args) => {
      const result = await handler(...args);
      if (result?.__multizenUiError)
        globalThis.__fixtureLaunchFailure = String(result.message).split("\n")[0].slice(0, 500);
      return result;
    });
  });
  await app.context().route(/^https?:/, (route) => route.abort());
  page = await app.firstWindow();
  page.setDefaultTimeout(20000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForFunction(
    () => !!window.multizen?.network && document.documentElement.lang === "zh-CN",
  );
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), packaged);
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
    await page.getByRole("button", { name: "新增 VLESS 节点", exact: true }).click();
    const editor = page.getByRole("dialog");
    await editor.getByLabel("VLESS 链接（可选）").fill(xpeers[0].uri);
    await editor.getByRole("button", { name: "解析链接", exact: true }).click();
    await editor.getByLabel("代理名称").fill("VLESS ONE");
    await editor.getByRole("button", { name: "保存代理", exact: true }).click();
    await page.getByRole("article", { name: "VLESS ONE" }).waitFor();
    const node = (await api(() => window.multizen.xray.nodes()))[0];
    const node2 = await api(
      async (uri) =>
        window.multizen.xray.saveNode({
          ...(await window.multizen.xray.parse(uri)),
          name: "VLESS TWO",
        }),
      xpeers[1].uri,
    );
    await page.getByRole("tab", { name: "Xray 实例", exact: true }).click();
    await page.getByLabel("实例名称").fill("Shared ONE");
    await chooseSelect(page.getByLabel("选择 VLESS 节点"), node.id);
    await page.getByRole("button", { name: "创建实例", exact: true }).click();
    const card = page.getByRole("article", { name: "Shared ONE" });
    await card.getByRole("button", { name: "启用", exact: true }).click();
    await card.getByText("本地入口就绪", { exact: true }).waitFor();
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
      const content = await client.callTool({
        name: "extract",
        arguments: { profile_id: profileId },
      });
      assert.notEqual(content.isError, true, JSON.stringify(content));
      assert.match(JSON.stringify(content), new RegExp(`EXIT_${label}`));
    }
    try {
      for (const [i, instance] of instances.entries())
        for (let j = 0; j < 2; j++) {
          const label = j === 0 ? "ONE" : "TWO";
          const profile = await api((input) => window.multizen.profiles.create(input), {
            name: `Shared ${i + 1} environment ${j + 1}`,
            engine: j === 0 ? "cloakbrowser" : "camoufox",
            startUrl: "about:blank",
            network: {
              version: 1,
              mode: "chain",
              upstream: { source: "xray", instanceId: instance.id },
              exitProxyId: exitIds[j],
            },
          });
          await api((id) => window.multizen.profiles.launch(id), profile.id);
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
      await page.screenshot({ path: join(evidence, "six-environments.png") });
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
    await page.getByRole("tab", { name: "程序网络", exact: true }).click();
    await chooseSelect(page.getByLabel("联网方式", { exact: true }), xrayRun ? "xray" : "catalog");
    await chooseSelect(page
      .getByLabel(xrayRun ? "选择已启用的 Xray 实例" : "请选择代理", { exact: true }), a1.id);
    await page.getByRole("button", { name: "保存代理", exact: true }).click();
    await page.getByText("代理已保存", { exact: true }).waitFor();
    const route = { version: 1, mode: "chain", upstream: { source: "app" }, exitProxyId: b.id };
    const p1 = await api((input) => window.multizen.profiles.create(input), {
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
    const launched1 = await api((id) => window.multizen.profiles.launch(id), p1.id);
    assert.ok(launched1.pid > 0);
    const { chromium } = await import("playwright-core");
    const browser = await chromium.connectOverCDP(launched1.cdpEndpoint);
    const browserPage = browser.contexts()[0].pages()[0];
    await browserPage.waitForFunction(() => document.body?.textContent?.includes("EXIT_ONE"));
    if (xrayRun) {
      const shared = await api((input) => window.multizen.profiles.create(input), {
        name: "Shared instance consumer",
        engine: "cloakbrowser",
        startUrl: "http://website.invalid/",
        network: { version: 1, mode: "xray", instanceId: a1.id },
      });
      const live = await api((id) => window.multizen.profiles.launch(id), shared.id);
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
    const p2 = await api((input) => window.multizen.profiles.create(input), {
      name: "Camoufox chain TWO",
      engine: "camoufox",
      startUrl: "http://website.invalid/",
      network: route,
    });
    await api((id) => window.multizen.profiles.launch(id), p2.id);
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
    const extraction = await client.callTool({ name: "extract", arguments: { profile_id: p2.id } });
    assert.match(JSON.stringify(extraction), /EXIT_TWO/);
    async function call(name, args) {
      return client.callTool({ name, arguments: args });
    }
    async function waitText(id, expected) {
      const end = Date.now() + 20000;
      let result;
      do {
        result = await call("extract", { profile_id: id });
        if (!result.isError && JSON.stringify(result).includes(expected)) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      } while (Date.now() < end);
      assert.fail(`Missing ${expected}: ${JSON.stringify(result)}`);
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
    await page.getByRole("tab", { name: "代理列表", exact: true }).click();
    await page.screenshot({ path: join(evidence, "proxy-management.png") });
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
      const p = await api((input) => window.multizen.profiles.create(input), {
        name: `${engine} modes`,
        engine,
        startUrl: "about:blank",
        network: { version: 1, mode: "direct" },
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
        const launched = await api((id) => window.multizen.profiles.launch(id), p.id);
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
          await api(
            (id) =>
              Promise.all([
                window.multizen.profiles.close(id),
                window.multizen.profiles.launch(id),
              ]),
            p.id,
          );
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
    for (const id of [p1.id, p2.id]) await api((id) => window.multizen.profiles.launch(id), id);
    await fronts[1].close();
    await exits[0].close();
    for (const id of [p1.id, p2.id]) {
      const failed = await call("navigate", {
        profile_id: id,
        url: `http://127.0.0.1:${origins[0]}/must-not-bypass`,
      });
      if (!failed.isError) {
        // Chromium's CDP Page.navigate can return an error page as a completed navigation.
        const content = JSON.stringify(await call("extract", { profile_id: id }));
        assert.doesNotMatch(content, /EXIT_ONE|EXIT_TWO/);
        assert.match(content, /chrome-error|ERR_SOCKS|ERR_PROXY|neterror/);
      }
      await api((id) => window.multizen.profiles.close(id), id);
    }
    assert.equal(bypassHits, 0, "Reachable origin must receive no traffic while A is down");
    check(
      "Chromium refuses after A stops; Camoufox refuses after B stops; reachable origin receives zero bypass traffic",
    );
    await client.close();
    if (xrayRun) {
      await page.getByRole("tab", { name: "Xray 实例", exact: true }).click();
      await page.screenshot({ path: join(evidence, "xray-instances.png") });
      const before = await api(() => window.multizen.xray.list());
      assert.equal(before.filter((i) => i.status === "ready").length, 2);
      assert.ok(before.every((i) => i.consumers.length === 0));
      page.removeAllListeners("pageerror");
      await app.close();
      app = undefined;
      app = await _electron.launch({
        executablePath,
        args: packaged ? [] : [root],
        cwd: root,
        env,
        timeout: 60000,
      });
      page = await app.firstWindow();
      await page.waitForFunction(() => !!window.multizen?.xray);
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
  if (app) {
    report.launchDiagnostic = await app
      .evaluate(() => globalThis.__fixtureLaunchFailure ?? "none")
      .catch(() => "");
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
  if (app) await app.close().catch(() => {});
  for (const service of managed.reverse()) await service.close().catch(() => {});
  report.pageErrors = errors;
  report.finishedAt = new Date().toISOString();
  await writeFile(join(evidence, "report.json"), JSON.stringify(report, null, 2));
  await writeFile(join(run, "report.json"), JSON.stringify(report, null, 2));
  // Keep only this isolated test run for diagnostics; never delete the user's caches.
  await writeFile(join(run, "runtime.log"), logs.replace(/fixture-pass/g, "[redacted]"));
  if (caDir.startsWith(join(tmpdir(), "multizen-network-ca-")))
    await rm(caDir, { recursive: true, force: true });
  console.log(JSON.stringify(report, null, 2));
}
