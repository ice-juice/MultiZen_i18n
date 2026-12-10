import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, cp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { ProfileManager, defaultFingerprint } from "@multizen/profile-manager";
import type { ExtensionArtifactV2, Profile, BrowserEngine } from "@multizen/types";
import {
  ChromiumBrowserDriver,
  browserDataDirForEngine,
} from "../../apps/desktop/src/main/ChromiumBrowserDriver";
import { FirefoxBrowserDriver } from "../../apps/desktop/src/main/FirefoxBrowserDriver";
import type { EngineRegistry } from "../../apps/desktop/src/main/engineRegistry";
import { ExtensionsService } from "../../apps/desktop/src/main/extensions/ExtensionsService";
import { ExtensionRuntime } from "../../apps/desktop/src/main/extensions/ExtensionRuntime";
import { camoufoxConfigForProfile } from "../../apps/desktop/src/main/firefoxFingerprint";
import { chromium as externalChromium, type BrowserContext } from "playwright-core";
import net from "node:net";
import { connectMarionette } from "../search-engine-p0/marionette.mjs";

const out = process.env.MULTIZEN_EXTENSION_DRIVER_REPORT!,
  source = "E:/juiceProgram/指纹浏览器";
const chrome =
  process.env.MULTIZEN_EXTENSION_CHROME ??
  join(
    source,
    "scripts/search-engine-p0/.runtime/ui-20261203T000053138Z-b09bd3a5/user-data/chromium/cloakbrowser/146.0.7680.177.5/chrome.exe",
  );
const fox =
  process.env.MULTIZEN_EXTENSION_FIREFOX ??
  join(source, "apps/desktop/release/network-acceptance/engines/camoufox/camoufox.exe");
const chromiumFixture = process.env.MULTIZEN_EXTENSION_DRIVER_CHROMIUM_FIXTURE!,
  xpiFixture = process.env.MULTIZEN_EXTENSION_DRIVER_XPI!;
const report: any = {
  startedAt: new Date().toISOString(),
  checks: [],
  scope:
    "Actual ChromiumBrowserDriver and FirefoxBrowserDriver with production ExtensionRuntime, ExtensionsService and ProfileManager. Readonly local binary locator replaces bootstrap downloads. Electron app/net and companion placement are test context stubs. Headless Windows x64.",
  engines: { chrome, fox },
};
const save = () => writeFile(join(out, "report.json"), JSON.stringify(report, null, 2));
const pm = new ProfileManager({
  dbPath: join(out, "profiles.sqlite"),
  profilesRoot: join(out, "p"),
});
let chromiumDriver: ChromiumBrowserDriver, firefoxDriver: FirefoxBrowserDriver;
const nativeControlIds = new Set<string>();
const minimalNativeEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key, value]) =>
      value !== undefined &&
      [
        "path",
        "systemroot",
        "windir",
        "systemdrive",
        "userprofile",
        "appdata",
        "localappdata",
        "temp",
        "tmp",
        "programfiles",
        "pathext",
        "lang",
      ].includes(key.toLowerCase()),
  ),
) as Record<string, string>;
const driver = (id: string) => (pm.get(id)!.engine === "camoufox" ? firefoxDriver : chromiumDriver);
const service = new ExtensionsService({
  profileManager: pm,
  extensionStoreRoot: join(out, "store"),
  engineVersion: () => "146.0.7680.177",
  getEngineVersion: (e) => (e === "camoufox" ? "152.0.4" : "146.0.7680.177"),
  isRunning: (id) => driver(id)?.isRunning(id) ?? false,
});
const runtime = new ExtensionRuntime({
  profileManager: pm,
  library: service,
  storeRoot: join(out, "store"),
  getDefaultEngine: () => "cloakbrowser",
  verificationTimeoutMs: 12000,
});
const registry = {
  get: (engine: BrowserEngine) => {
    assert.equal(engine, "cloakbrowser");
    return {
      ensure: async () => ({ kind: "ready", version: "146.0.7680.177.5", binaryPath: chrome }),
      resolveBinaryPath: () => chrome,
    };
  },
} as unknown as EngineRegistry;
chromiumDriver = new ChromiumBrowserDriver({
  profileManager: pm,
  engineRegistry: registry,
  getDefaultEngine: () => "cloakbrowser",
  extensionStoreRoot: join(out, "store"),
  extensionRuntime: runtime,
  headless: true,
});
firefoxDriver = new FirefoxBrowserDriver({
  profileManager: pm,
  browserDataDir: (p) => browserDataDirForEngine(p.dataDir, "camoufox"),
  extensionRuntime: runtime,
  buildFingerprintConfig: (profile) => ({
    ...camoufoxConfigForProfile(profile),
    executable_path: fox,
    ff_version: 152,
    headless: true,
    ...(nativeControlIds.has(profile.id)
      ? {
          env: { ...minimalNativeEnv, MOZ_MARIONETTE: "1" },
          args: ["--marionette", "--remote-allow-system-access"],
        }
      : {}),
  }),
});
const web = createServer((q, s) => {
  s.writeHead(200, { "content-type": "text/html" });
  s.end(
    "<html><body><p>Actual driver acceptance</p>" +
      (q.url?.startsWith("/ad")
        ? '<script src="http://ad.doubleclick.net/pagead/ads?driver-test=1"></script>'
        : "") +
      "</body></html>",
  );
});
await new Promise<void>((done) => web.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${(web.address() as any).port}/`;
const active = new Set<string>();
async function stop(id: string) {
  await driver(id).close(id);
  active.delete(id);
}
async function launch(id: string) {
  if (nativeControlIds.has(id)) {
    const guard = net.createServer();
    await new Promise<void>((yes, no) => {
      guard.once("error", no);
      guard.listen(2828, "127.0.0.1", () => yes());
    });
    await new Promise<void>((yes) => guard.close(() => yes()));
  }
  active.add(id);
  const started = await driver(id).launch(id);
  const status = runtime.status(id);
  const context = (await driver(id).getAutomationContext(id)).context;
  return { started, status, context };
}
async function nativeControl(id: string) {
  const m = await connectMarionette(2828);
  assert.equal(
    (await m.exec('return Services.dirsvc.get("ProfD",Ci.nsIFile).path;')).toLowerCase(),
    browserDataDirForEngine(pm.get(id)!.dataDir, "camoufox").toLowerCase(),
  );
  return m;
}
function create(name: string, engine: BrowserEngine): Profile {
  const fingerprint = defaultFingerprint(name);
  fingerprint.device = "windows-laptop-intel";
  fingerprint.platform = "Win32";
  fingerprint.locale = "en-US";
  fingerprint.languages = ["en-US", "en"];
  fingerprint.timezone = "America/New_York";
  // Preserve production policy selection. Search is explicitly unmanaged in this extension-focused fixture.
  const profile = pm.create({ name, engine, fingerprint, startUrl: url });
  return pm.update(profile.id, { searchProvider: null });
}
async function attach(profile: Profile, artifact: ExtensionArtifactV2): Promise<Profile> {
  const prepared = await service.prepareBindings([artifact.artifactId]);
  pm.replaceExtensions(profile.id, pm.getExtensionRevision(profile.id), prepared.extensions);
  service.releaseDraft(prepared.leaseId);
  return pm.get(profile.id)!;
}
async function marker(context: BrowserContext, token?: string) {
  const page = await context.newPage();
  await page.goto(url + (token ? "?set=" + token : ""), { waitUntil: "domcontentloaded" });
  await page.locator(".extension-p0").first().waitFor({ timeout: 12000 });
  const value = JSON.parse((await page.locator(".extension-p0").first().textContent())!);
  await page.close();
  assert.equal(value.error, undefined);
  return value;
}
async function check(name: string, work: () => Promise<unknown>) {
  if (
    process.env.MULTIZEN_EXTENSION_DRIVER_FILTER &&
    !name.includes(process.env.MULTIZEN_EXTENSION_DRIVER_FILTER)
  )
    return;
  const row: any = { name, startedAt: new Date().toISOString() };
  report.checks.push(row);
  await save();
  console.log(JSON.stringify({ stage: "start", name }));
  try {
    row.evidence = await work();
    row.result = "PASS";
  } catch (e) {
    row.result = "FAIL";
    row.error = String((e as Error).stack ?? e);
  } finally {
    for (const id of [...active])
      await stop(id).catch((e) => {
        (row.cleanupErrors ??= []).push(String(e));
      });
    row.finishedAt = new Date().toISOString();
    await save();
    console.log(JSON.stringify({ stage: "check", name, result: row.result, error: row.error }));
  }
}
try {
  await service.initialize();
  const [artifact] = await service.importFolder(chromiumFixture, { family: "chromium" });
  const [signed] = await service.importFile(xpiFixture, { family: "firefox" });
  await check("chromium-driver-managed-restart-isolation-and-disable", async () => {
    const a = await attach(create("Chrome driver A", "cloakbrowser"), artifact!),
      b = await attach(create("Chrome driver B", "cloakbrowser"), artifact!);
    const runs = [];
    let { status, context } = await launch(a.id);
    assert.equal(status.items[0]!.state, "loaded");
    const initial = await marker(context, "driver-A");
    assert.equal(initial.token, "driver-A");
    runs.push({ status, state: initial });
    service.setEnabled(a.id, a.extensions![0]!.bindingId!, false);
    assert.equal(runtime.status(a.id).state, "pending-restart");
    await stop(a.id);
    ({ status, context } = await launch(a.id));
    assert.equal(status.items[0]!.state, "disabled");
    const page = await context.newPage();
    await page.goto(url);
    await page.waitForTimeout(500);
    assert.equal(await page.locator(".extension-p0").count(), 0);
    await stop(a.id);
    service.setEnabled(a.id, a.extensions![0]!.bindingId!, true);
    for (let i = 0; i < 2; i++) {
      ({ status, context } = await launch(a.id));
      assert.equal(status.items[0]!.state, "loaded");
      const state = await marker(context);
      assert.equal(state.token, "driver-A");
      assert.equal(state.indexedDB, "driver-A");
      runs.push({ status, state });
      await stop(a.id);
    }
    ({ status, context } = await launch(b.id));
    const isolated = await marker(context);
    assert.equal(isolated.token, null);
    assert.equal(isolated.indexedDB, null);
    await stop(b.id);
    const updatedSource = join(out, "updated-chromium");
    await cp(chromiumFixture, updatedSource, { recursive: true });
    const updatedManifest = JSON.parse(
      await readFile(join(updatedSource, "manifest.json"), "utf8"),
    );
    updatedManifest.version = "2.0.0";
    await writeFile(join(updatedSource, "manifest.json"), JSON.stringify(updatedManifest));
    const [updated] = await service.importFolder(updatedSource, { family: "chromium" });
    ({ status, context } = await launch(a.id));
    const preview = await service.previewApply([updated!.artifactId], [a.id]);
    assert.equal(preview.rows[0]!.status, "conflict");
    const job = service.apply({
      operationId: "driver-update-" + a.id,
      previewId: preview.previewId,
      decisions: [{ profileId: a.id, artifactId: updated!.artifactId, action: "replace" }],
    });
    await service.drain();
    assert.equal(service.jobStatus(job.jobId)!.items[0]!.state, "pending-restart");
    assert.equal((await marker(context)).version, "1.0.0");
    await stop(a.id);
    ({ status, context } = await launch(a.id));
    assert.equal(status.items[0]!.actualVersion, "2.0.0");
    const upgraded = await marker(context);
    assert.equal(upgraded.token, "driver-A");
    assert.equal(upgraded.version, "2.0.0");
    await stop(a.id);
    ({ status, context } = await launch(b.id));
    assert.equal((await marker(context)).version, "1.0.0");
    await stop(b.id);
    assert.equal(pm.extensionLibrary.listLeases().filter((l) => l.kind === "runtime").length, 0);
    return { runs, isolated, upgraded };
  });
  await check("chromium-driver-mv3-worker-idle-is-not-install-failure", async () => {
    const p = await attach(create("Chrome sleeping worker", "cloakbrowser"), artifact!);
    const { context, status } = await launch(p.id);
    assert.equal(status.items[0]!.state, "loaded");
    await marker(context, "worker-state");
    const controlPage = context.pages()[0] ?? (await context.newPage());
    const session = await context.newCDPSession(controlPage);
    const versions: any[] = [];
    session.on("ServiceWorker.workerVersionUpdated", (e: any) => versions.push(...e.versions));
    await session.send("ServiceWorker.enable");
    const deadline = Date.now() + 4000;
    while (
      !versions.some((v) => v.scriptURL?.includes(artifact!.browserExtensionId)) &&
      Date.now() < deadline
    )
      await new Promise((r) => setTimeout(r, 100));
    const version = versions.find((v) => v.scriptURL?.includes(artifact!.browserExtensionId));
    assert.ok(version, "Managed extension worker must be observed before stop");
    await session.send("ServiceWorker.stopWorker", { versionId: version.versionId });
    assert.equal(runtime.status(p.id).items[0]!.state, "loaded");
    const after = await marker(context);
    assert.equal(after.token, "worker-state");
    await session.detach();
    await stop(p.id);
    return { stoppedWorker: version.versionId, after };
  });
  await check("no-user-plugin-environments-preserve-ordinary-driver-behavior", async () => {
    const results = [];
    for (const engine of ["cloakbrowser", "camoufox"] as const) {
      const p = create("Empty " + engine, engine);
      const before = JSON.stringify(pm.get(p.id)!.fingerprint);
      const { context, status } = await launch(p.id);
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(url);
      assert.equal(await page.locator(".extension-p0").count(), 0);
      assert.equal(status.items.length, 0);
      const observed = await page.evaluate(() => ({
        userAgent: navigator.userAgent,
        locale: navigator.language,
      }));
      await stop(p.id);
      assert.equal(JSON.stringify(pm.get(p.id)!.fingerprint), before);
      results.push({ engine, status, observed });
    }
    return results;
  });
  await check("firefox-driver-signed-restarts-disable-restore-and-function", async () => {
    const p = await attach(create("Firefox actual driver", "camoufox"), signed!);
    const before = JSON.stringify(pm.get(p.id)!.fingerprint),
      runs = [];
    for (let i = 0; i < 2; i++) {
      const { context, status } = await launch(p.id);
      assert.equal(status.items[0]!.state, "loaded");
      let routed = 0;
      await context.route("http://ad.doubleclick.net/**", async (route) => {
        routed++;
        await route.fulfill({
          status: 200,
          contentType: "application/javascript",
          body: 'document.body.setAttribute("data-p0-ad", "executed")',
        });
      });
      const attempts = [];
      let blocked = false;
      for (let attempt = 0; attempt < 10; attempt++) {
        const page = await context.newPage();
        await page.goto(url + "ad?attempt=" + attempt, { waitUntil: "domcontentloaded" });
        const reached = await page.locator("body").getAttribute("data-p0-ad");
        attempts.push({ attempt, reached, routed });
        await page.close();
        if (reached === null) {
          blocked = true;
          break;
        }
        await new Promise((done) => setTimeout(done, 1000));
      }
      console.log(JSON.stringify({ stage: "firefox-functional", iteration: i, attempts }));
      assert.equal(
        blocked,
        true,
        "Signed addon must become functionally active within ten seconds",
      );
      runs.push({ status, routed, attempts });
      await stop(p.id);
    }
    service.setEnabled(p.id, p.extensions![0]!.bindingId!, false);
    let { status } = await launch(p.id);
    assert.equal(status.items[0]!.state, "disabled");
    await stop(p.id);
    service.setEnabled(p.id, p.extensions![0]!.bindingId!, true);
    ({ status } = await launch(p.id));
    assert.equal(status.items[0]!.state, "loaded");
    await stop(p.id);
    assert.equal(JSON.stringify(pm.get(p.id)!.fingerprint), before);
    return {
      runs,
      restored: status,
      signature: service.getArtifact(signed!.artifactId)!.signature,
    };
  });
  await check("firefox-driver-existing-native-id-is-never-overwritten", async () => {
    const p = await attach(create("Firefox native conflict", "camoufox"), signed!);
    const directory = join(browserDataDirForEngine(p.dataDir, "camoufox"), "extensions");
    await mkdir(directory, { recursive: true });
    const native = join(directory, signed!.browserExtensionId + ".xpi");
    await cp(xpiFixture, native);
    const before = createHash("sha256")
      .update(await readFile(native))
      .digest("hex");
    active.add(p.id);
    await assert.rejects(firefoxDriver.launch(p.id), /EXT_NATIVE_INSTALL_CONFLICT/);
    active.delete(p.id);
    assert.equal(
      createHash("sha256")
        .update(await readFile(native))
        .digest("hex"),
      before,
    );
    return { rejected: true, sourcePreserved: true };
  });
  await check("chromium-driver-rejects-native-id-inserted-after-binding", async () => {
    const p = await attach(create("Chrome post-bind native conflict", "cloakbrowser"), artifact!),
      dir = browserDataDirForEngine(p.dataDir, "cloakbrowser");
    const external = await externalChromium.launchPersistentContext(dir, {
      executablePath: chrome,
      headless: true,
      args: [
        "--enable-unsafe-extension-debugging",
        "--no-first-run",
        "--disable-background-networking",
      ],
      ignoreDefaultArgs: ["--disable-extensions", "--enable-automation"],
      timeout: 25000,
    });
    try {
      const session = await external.browser()!.newBrowserCDPSession();
      const result = await session.send("Extensions.loadUnpacked", { path: chromiumFixture });
      assert.equal(result.id, artifact!.browserExtensionId);
      await marker(external, "native-original");
    } finally {
      await external.close();
    }
    active.add(p.id);
    await assert.rejects(chromiumDriver.launch(p.id), /EXT_NATIVE_INSTALL_CONFLICT/);
    active.delete(p.id);
    const prefs = JSON.parse(await readFile(join(dir, "Default", "Secure Preferences"), "utf8"));
    assert.equal(prefs.extensions.settings[artifact!.browserExtensionId!].path, chromiumFixture);
    return { rejected: true, originalNativePathPreserved: true };
  });
  await check("firefox-driver-formal-storage-isolation", async () => {
    const a = await attach(create("Firefox state A", "camoufox"), signed!),
      b = await attach(create("Firefox state B", "camoufox"), signed!);
    const evidence: any = {
      scope:
        "Test-only native access writes a synthetic key through Firefox's actual ExtensionStorageIDB backend for the formally installed signed add-on; no user data or production control channel.",
      runs: [],
    };
    report.checks.at(-1).evidence = evidence;
    async function storage(profile: Profile, value?: string) {
      nativeControlIds.add(profile.id);
      const { status } = await launch(profile.id);
      assert.equal(status.items[0]!.state, "loaded");
      const m = await nativeControl(profile.id);
      try {
        const result = await m.asyncExec(
          `const done=arguments[arguments.length-1];(async()=>{const {ExtensionStorageIDB}=ChromeUtils.importESModule('resource://gre/modules/ExtensionStorageIDB.sys.mjs');let policy;for(let i=0;i<40;i++){policy=WebExtensionPolicy.getByID(arguments[0]);if(policy)break;await new Promise(r=>setTimeout(r,200));}if(!policy){const {AddonManager}=ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');const a=await AddonManager.getAddonByID(arguments[0]);throw Error('No active policy after 8s: '+JSON.stringify(a?{active:a.isActive,userDisabled:a.userDisabled,appDisabled:a.appDisabled,signedState:a.signedState}:null));}const extension=policy.extension;const principal=ExtensionStorageIDB.getStoragePrincipal(extension);const connection=await ExtensionStorageIDB.open(principal);if(arguments[1]!==null)await connection.set({multizenAcceptanceToken:arguments[1]});const data=await connection.get(['multizenAcceptanceToken']);const origin=principal.origin;connection.close();return {data,origin,temporarilyInstalled:extension.temporarilyInstalled};})().then(done,e=>done({error:String(e),stack:e.stack}));`,
          [signed!.browserExtensionId, value ?? null],
        );
        assert.equal(result.error, undefined, JSON.stringify(result));
        assert.equal(result.temporarilyInstalled, false);
        evidence.runs.push({ profileId: profile.id, result });
        await save();
        return result;
      } finally {
        m.close();
        await stop(profile.id);
        nativeControlIds.delete(profile.id);
      }
    }
    assert.equal((await storage(a, "formal-A")).data.multizenAcceptanceToken, "formal-A");
    assert.deepEqual((await storage(b)).data, {});
    await storage(b, "formal-B");
    assert.equal((await storage(a)).data.multizenAcceptanceToken, "formal-A");
    service.setEnabled(a.id, a.extensions![0]!.bindingId!, false);
    await launch(a.id);
    await stop(a.id);
    service.setEnabled(a.id, a.extensions![0]!.bindingId!, true);
    assert.equal((await storage(a)).data.multizenAcceptanceToken, "formal-A");
    const { context, status } = await launch(a.id);
    assert.equal(status.items[0]!.state, "loaded");
    let routed = 0;
    await context.route("http://ad.doubleclick.net/**", async (route) => {
      routed++;
      await route.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: 'document.body.setAttribute("data-p0-ad","executed")',
      });
    });
    let blocked = false;
    for (let attempt = 0; attempt < 10; attempt++) {
      const page = await context.newPage();
      await page.goto(url + "ad?restored=" + attempt, { waitUntil: "domcontentloaded" });
      blocked = (await page.locator("body").getAttribute("data-p0-ad")) === null;
      await page.close();
      if (blocked) break;
      await new Promise((done) => setTimeout(done, 1000));
    }
    assert.equal(blocked, true);
    await stop(a.id);
    evidence.restoredFunction = { blocked, routed };
    return evidence;
  });
  await check("both-drivers-proxy-routes-keep-observer-local-only", async () => {
    const requests: string[] = [],
      proxySockets = new Set<any>();
    const html = '<html><body><p id="through-proxy">Controlled proxy response</p></body></html>';
    const proxy = createServer((request, response) => {
      requests.push(request.url ?? "");
      response.writeHead(200, { "content-type": "text/html" });
      response.end(html);
    });
    proxy.on("connection", (socket) => {
      proxySockets.add(socket);
      socket.on("close", () => proxySockets.delete(socket));
    });
    proxy.on("connect", (request, socket) => {
      const target = request.url ?? "";
      requests.push(target);
      if (target !== "multizen-proxy-test.invalid:80" && !target.startsWith("127.0.0.1:")) {
        socket.end("HTTP/1.1 502 No external connection\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.once("data", () => {
        socket.end(
          "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: " +
            Buffer.byteLength(html) +
            "\r\nConnection: close\r\n\r\n" +
            html,
        );
      });
    });
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    const port = (proxy.address() as any).port;
    const evidence = [];
    try {
      for (const engine of ["cloakbrowser", "camoufox"] as const) {
        const profile = await attach(
          create("Proxy " + engine, engine),
          engine === "camoufox" ? signed! : artifact!,
        );
        pm.update(profile.id, {
          proxy: { type: "http", host: "127.0.0.1", port },
          startUrl: "http://multizen-proxy-test.invalid/",
        });
        const before = requests.length;
        const { context, status } = await launch(profile.id);
        assert.equal(status.items[0]!.state, "loaded");
        const page = await context.newPage();
        await page.goto("http://multizen-proxy-test.invalid/verify", {
          waitUntil: "domcontentloaded",
          timeout: 12000,
        });
        assert.equal(
          await page.locator("#through-proxy").textContent(),
          "Controlled proxy response",
        );
        await page.goto(url + "must-use-proxy", { waitUntil: "domcontentloaded", timeout: 12000 });
        assert.equal(
          await page.locator("#through-proxy").textContent(),
          "Controlled proxy response",
        );
        await stop(profile.id);
        const observed = requests.slice(before);
        assert.ok(observed.some((value) => value.includes("multizen-proxy-test.invalid")));
        assert.ok(
          observed.some((value) => value.includes("127.0.0.1:" + (web.address() as any).port)),
        );
        evidence.push({ engine, status, proxyRequests: observed, outboundConnections: 0 });
      }
    } finally {
      for (const socket of proxySockets) socket.destroy();
      await new Promise<void>((done) => proxy.close(() => done()));
    }
    return evidence;
  });
} catch (error) {
  report.fatalError = String((error as Error).stack ?? error);
} finally {
  for (const id of [...active]) await stop(id).catch(() => {});
  await chromiumDriver.closeAll();
  await firefoxDriver.closeAll();
  await service.drain();
  pm.close();
  await new Promise<void>((done) => web.close(() => done()));
  report.finishedAt = new Date().toISOString();
  report.result =
    report.fatalError ||
    report.checks.length === 0 ||
    report.checks.some((r: any) => r.result === "FAIL" || r.cleanupErrors?.length)
      ? "FAIL"
      : "PASS";
  await save();
  console.log(JSON.stringify({ report: join(out, "report.json"), result: report.result }));
  if (report.result !== "PASS") process.exitCode = 1;
}
