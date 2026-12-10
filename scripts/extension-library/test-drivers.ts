import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, cp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import {
  ProfileManager,
  generateFingerprint,
  reconcileFingerprint,
  fingerprintSource,
} from "@multizen/profile-manager";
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
import {
  chromium as externalChromium,
  firefox as nativeFirefox,
  type BrowserContext,
} from "playwright-core";
import net from "node:net";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ProfileNetworkService } from "../../apps/desktop/src/main/ProfileNetworkService";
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
  xpiFixture = process.env.MULTIZEN_EXTENSION_DRIVER_XPI!,
  olderXpiFixture = process.env.MULTIZEN_EXTENSION_DRIVER_OLDER_XPI!;
const report: any = {
  startedAt: new Date().toISOString(),
  checks: [],
  scope:
    "Actual ChromiumBrowserDriver and FirefoxBrowserDriver with production ExtensionRuntime, ExtensionsService, ProfileManager and native fingerprint identity adapters. Readonly local binary locator replaces bootstrap downloads. Electron app/net are test context stubs; the companion locator points to the real bundled source without replacing its code. Local proxy fixture supplies a stable route object and controlled geography; no public-IP geolocation is tested. Headless Windows x64.",
  engines: { chrome, fox },
};
const save = () => writeFile(join(out, "report.json"), JSON.stringify(report, null, 2));
const pm = new ProfileManager({
  dbPath: join(out, "profiles.sqlite"),
  profilesRoot: join(out, "p"),
});
let chromiumDriver: ChromiumBrowserDriver, firefoxDriver: FirefoxBrowserDriver;
const fixtureRoutes = new Map<string, any>();
const directRoute = Object.freeze({
  direct: true,
  hops: [],
  summary: { fingerprint: "extension-test-direct" },
});
const proxyProbes: string[] = [];
const networkFixture = {
  current: (id: string) => fixtureRoutes.get(id) ?? directRoute,
  probeRunning: async (id: string) => {
    assert.ok(
      fixtureRoutes.has(id),
      "Only the explicit controlled proxy fixture may receive synthetic geography",
    );
    proxyProbes.push(id);
    return {
      ip: "203.0.113.17",
      country: "US",
      timezone: "America/New_York",
      latitude: 40.7128,
      longitude: -74.006,
    };
  },
} as unknown as ProfileNetworkService;
const nativeControlIds = new Set<string>();
// Add only the test-native control switches after the real identity adapter has
// produced all options. No fingerprint generation, save or verification is replaced.
const nativeFirefoxLaunch = nativeFirefox.launchPersistentContext.bind(nativeFirefox);
nativeFirefox.launchPersistentContext = ((directory: string, options: any) => {
  if (options?.env?.MOZ_MARIONETTE === "1") {
    assert.ok(
      directory.startsWith(join(out, "p")),
      "Native control is isolated to this test host's profiles",
    );
    options = {
      ...options,
      args: [...(options.args ?? []), "--marionette", "--remote-allow-system-access"],
    };
  }
  return nativeFirefoxLaunch(directory, options);
}) as typeof nativeFirefox.launchPersistentContext;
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
      getInstalledVersion: () => "146.0.7680.177.5",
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
  networkService: networkFixture,
});
firefoxDriver = new FirefoxBrowserDriver({
  profileManager: pm,
  browserDataDir: (p) => browserDataDirForEngine(p.dataDir, "camoufox"),
  extensionRuntime: runtime,
  networkService: networkFixture,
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
  console.log(JSON.stringify({ stage: "driver-close-begin", id }));
  await driver(id).close(id);
  active.delete(id);
  console.log(JSON.stringify({ stage: "driver-close-complete", id }));
}
async function launch(id: string) {
  console.log(JSON.stringify({ stage: "driver-launch-begin", id }));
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
  console.log(JSON.stringify({ stage: "driver-launch-complete", id }));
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
  const fingerprint = reconcileFingerprint(generateFingerprint(name), {
    device: "windows-laptop-intel",
    localeId: "en-US",
    timezone: "America/New_York",
    timezonePolicy: "fixed",
    screen: { width: 1280, height: 720 },
  });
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
async function formalStorage(profileId: string, extensionId: string, token?: string) {
  const m = await nativeControl(profileId);
  try {
    const result = await m.asyncExec(
      `const done=arguments[arguments.length-1];(async()=>{
      let policy;for(let i=0;i<40;i++){policy=WebExtensionPolicy.getByID(arguments[0]);if(policy)break;await new Promise(r=>setTimeout(r,200));}
      if(!policy)throw Error('No active native extension policy');
      const {ExtensionStorageIDB}=ChromeUtils.importESModule('resource://gre/modules/ExtensionStorageIDB.sys.mjs');
      const {AddonManager}=ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
      const extension=policy.extension,principal=ExtensionStorageIDB.getStoragePrincipal(extension),connection=await ExtensionStorageIDB.open(principal);
      if(arguments[1]!==null)await connection.set({multizenAcceptanceToken:arguments[1]});
      const data=await connection.get(['multizenAcceptanceToken']);connection.close();const addon=await AddonManager.getAddonByID(arguments[0]);
      return {data,origin:principal.origin,temporarilyInstalled:extension.temporarilyInstalled,version:addon.version,signedState:addon.signedState,active:addon.isActive};
    })().then(done,e=>done({error:String(e),stack:e.stack}));`,
      [extensionId, token ?? null],
    );
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.temporarilyInstalled, false);
    assert.ok(result.signedState > 0);
    assert.equal(result.active, true);
    return result;
  } finally {
    m.close();
  }
}
async function observeFingerprint(context: BrowserContext) {
  const page = await context.newPage();
  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    const collect = async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 200;
      canvas.height = 40;
      const ctx = canvas.getContext("2d")!;
      ctx.font = "16px Arial";
      ctx.fillText("MultiZen extension identity 123", 5, 20);
      const gl = document.createElement("canvas").getContext("webgl"),
        debug = gl?.getExtension("WEBGL_debug_renderer_info");
      const audio = new OfflineAudioContext(1, 5000, 44100),
        oscillator = audio.createOscillator(),
        compressor = audio.createDynamicsCompressor();
      oscillator.type = "triangle";
      oscillator.frequency.value = 10000;
      oscillator.connect(compressor);
      compressor.connect(audio.destination);
      oscillator.start();
      const samples = (await audio.startRendering()).getChannelData(0);
      return {
        ua: navigator.userAgent,
        platform: navigator.platform,
        language: navigator.language,
        languages: [...navigator.languages],
        locale: Intl.DateTimeFormat().resolvedOptions().locale,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        cpu: navigator.hardwareConcurrency,
        screen: [
          screen.width,
          screen.height,
          screen.availWidth,
          screen.availHeight,
          devicePixelRatio,
        ],
        gpu:
          debug && gl
            ? [
                gl.getParameter(debug.UNMASKED_VENDOR_WEBGL),
                gl.getParameter(debug.UNMASKED_RENDERER_WEBGL),
              ]
            : null,
        canvas: canvas.toDataURL(),
        canvasPixels: Array.from(ctx.getImageData(0, 0, 200, 40).data),
        audio: Array.from(samples)
          .slice(4500)
          .reduce((sum, v) => sum + Math.abs(v), 0),
      };
    };
    // Native audio arrays belong to the page realm. Gecko's automation Xray
    // sandbox intentionally cannot enumerate them; execute the probe as an
    // ordinary page script and return only JSON through the DOM.
    await page.addScriptTag({
      content: `(${collect.toString()})().then(value=>document.documentElement.setAttribute('data-extension-identity',JSON.stringify(value)),error=>document.documentElement.setAttribute('data-extension-identity',JSON.stringify({error:String(error)})))`,
    });
    await page.waitForFunction(() =>
      document.documentElement.hasAttribute("data-extension-identity"),
    );
    const observed = JSON.parse(
      (await page.locator("html").getAttribute("data-extension-identity"))!,
    );
    assert.equal(observed.error, undefined);
    observed.canvasPixelsSha256 = createHash("sha256")
      .update(Buffer.from(observed.canvasPixels))
      .digest("hex");
    delete observed.canvasPixels;
    const png = Buffer.from(observed.canvas.split(",")[1], "base64");
    observed.canvasPngSha256 = createHash("sha256").update(png).digest("hex");
    observed.canvasChunks = [];
    for (let offset = 8; offset < png.length; ) {
      const size = png.readUInt32BE(offset),
        type = png.toString("ascii", offset + 4, offset + 8),
        data = png.subarray(offset + 8, offset + 8 + size);
      observed.canvasChunks.push({
        type,
        size,
        sha256: createHash("sha256").update(data).digest("hex"),
        ...(type === "deBG" ? { text: data.toString("ascii") } : {}),
      });
      offset += 12 + size;
    }
    delete observed.canvas;
    return observed;
  } finally {
    await page.close();
  }
}
async function runHostRestartPhase(phase: string) {
  await service.initialize();
  const statePath = join(out, "host-state.json");
  let state: any, p: Profile;
  if (phase === "write") {
    const [signed] = await service.importFile(xpiFixture, { family: "firefox" });
    p = await attach(create("Firefox host process restart", "camoufox"), signed!);
    state = { profileId: p.id, extensionId: signed!.browserExtensionId, writerPid: process.pid };
  } else {
    state = JSON.parse(await readFile(statePath, "utf8"));
    p = pm.update(state.profileId, { startUrl: url });
  }
  nativeControlIds.add(p.id);
  try {
    const { status } = await launch(p.id);
    assert.equal(status.items[0]!.state, "loaded");
    const data = await formalStorage(
      p.id,
      state.extensionId,
      phase === "write" ? "host-persisted-token" : undefined,
    );
    assert.equal(data.data.multizenAcceptanceToken, "host-persisted-token");
    const snapshot = pm.get(p.id)!.fingerprint.identity!.snapshots!.camoufox!;
    if (phase === "write") {
      state.snapshot = snapshot;
      state.storage = data;
      await writeFile(statePath, JSON.stringify(state, null, 2));
    } else {
      assert.deepEqual(snapshot, state.snapshot);
      assert.equal(data.origin, state.storage.origin);
      assert.notEqual(process.pid, state.writerPid);
      await writeFile(
        join(out, "host-restarted.json"),
        JSON.stringify(
          {
            readerPid: process.pid,
            writerPid: state.writerPid,
            status,
            data,
            snapshotUnchanged: true,
          },
          null,
          2,
        ),
      );
    }
  } finally {
    await stop(p.id).catch(() => {});
    await chromiumDriver.closeAll();
    await firefoxDriver.closeAll();
    await service.drain();
    pm.close();
    await new Promise<void>((done) => web.close(() => done()));
  }
}
if (process.env.MULTIZEN_EXTENSION_HOST_RESTART_PHASE) {
  await runHostRestartPhase(process.env.MULTIZEN_EXTENSION_HOST_RESTART_PHASE);
  process.exit(0);
}
async function check(name: string, work: () => Promise<unknown>) {
  if (
    process.env.MULTIZEN_EXTENSION_DRIVER_FILTER &&
    !process.env.MULTIZEN_EXTENSION_DRIVER_FILTER.split("|").some((filter) => name.includes(filter))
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
    const a = await attach(create("Chrome driver A", "cloakbrowser"), artifact!);
    const scan = await service.scanInstalled(a.id),
      sourceItem = scan.items.find((item) => item.artifactId === artifact!.artifactId)!;
    const extraction = service.extract({
      operationId: "driver-extract-from-A",
      scanId: scan.scanId,
      itemIds: [sourceItem.itemId],
    });
    await service.drain();
    const extractionResult = service.jobStatus(extraction.jobId)!;
    assert.equal(extractionResult.state, "completed");
    assert.equal(extractionResult.items[0]!.artifactId, artifact!.artifactId);
    const extracted = service.getArtifact(extractionResult.items[0]!.artifactId!)!;
    const b = await attach(create("Chrome driver B", "cloakbrowser"), extracted),
      c = await attach(create("Chrome driver C", "cloakbrowser"), extracted);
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
    ({ status, context } = await launch(c.id));
    const isolatedC = await marker(context);
    assert.equal(isolatedC.token, null);
    assert.equal(isolatedC.indexedDB, null);
    assert.equal(pm.get(c.id)!.extensions![0]!.artifactId, artifact!.artifactId);
    await stop(c.id);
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
    return {
      extraction: extractionResult,
      runs,
      isolated,
      isolatedC,
      upgraded,
      sharedArtifact: artifact!.artifactId,
    };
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
      let p = create("Empty " + engine, engine);
      if (engine === "cloakbrowser") p = pm.update(p.id, { searchProvider: "google" });
      const before = JSON.stringify(fingerprintSource(pm.get(p.id)!.fingerprint));
      const { context, status } = await launch(p.id);
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(url);
      assert.equal(await page.locator(".extension-p0").count(), 0);
      assert.equal(status.items.length, 0);
      const observed = await page.evaluate(() => ({
        userAgent: navigator.userAgent,
        locale: navigator.language,
      }));
      const search = engine === "cloakbrowser" ? chromiumDriver.getSearchState(p.id) : undefined;
      if (search) {
        assert.equal(search.state, "applied", JSON.stringify(search));
        assert.equal(search.actualProvider, "google");
      }
      let liveCompanion: any;
      if (engine === "cloakbrowser") {
        const internal = await context.newPage();
        try {
          await internal.goto("chrome://extensions/", { waitUntil: "domcontentloaded" });
          const inventory = await internal.evaluate(
            () =>
              new Promise<any[]>((done, fail) => {
                const api = (globalThis as any).chrome?.developerPrivate;
                if (!api?.getExtensionsInfo) {
                  fail(new Error("Native extensions WebUI API unavailable"));
                  return;
                }
                api.getExtensionsInfo({ includeDisabled: true, includeTerminated: true }, done);
              }),
          );
          liveCompanion = inventory.find((item) => item.name === "MultiZen Companion");
          assert.ok(liveCompanion, "native WebUI must observe the bundled companion");
          assert.equal(liveCompanion.state, "ENABLED", JSON.stringify(liveCompanion));
        } finally {
          await internal.close();
        }
      }
      await stop(p.id);
      assert.equal(JSON.stringify(fingerprintSource(pm.get(p.id)!.fingerprint)), before);
      assert.ok(pm.get(p.id)!.fingerprint.identity!.snapshots![engine]);
      let companion: unknown;
      if (engine === "cloakbrowser") {
        const prefs = JSON.parse(
          await readFile(
            join(browserDataDirForEngine(p.dataDir, engine), "Default", "Secure Preferences"),
            "utf8",
          ),
        );
        const expectedPath = resolve("apps/desktop/resources/companion").toLowerCase();
        const found = Object.entries(prefs.extensions?.settings ?? {}).find(
          ([, item]: [string, any]) =>
            typeof item.path === "string" && resolve(item.path).toLowerCase() === expectedPath,
        ) as [string, any] | undefined;
        assert.ok(found, "actual bundled companion is registered by the native browser");
        assert.match(found[0], /^[a-p]{32}$/);
        assert.deepEqual(found[1].disable_reasons, []);
        assert.equal(found[0], liveCompanion.id);
        companion = {
          id: found[0],
          state: liveCompanion.state,
          name: liveCompanion.name,
          version: liveCompanion.version,
          disableReasons: found[1].disable_reasons,
          path: found[1].path,
          identity: "unkeyed bundled directory; observed actual native ID",
          scope: "registration/enabled only; Web Store button interaction not tested",
        };
      }
      results.push({ engine, status, observed, search, companion });
    }
    return results;
  });
  await check("firefox-driver-signed-restarts-disable-restore-and-function", async () => {
    const p = await attach(create("Firefox actual driver", "camoufox"), signed!);
    const before = JSON.stringify(fingerprintSource(pm.get(p.id)!.fingerprint)),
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
    assert.equal(JSON.stringify(fingerprintSource(pm.get(p.id)!.fingerprint)), before);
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
  await check("firefox-driver-native-snapshot-preserved-through-extension-changes", async () => {
    const p = create("Firefox snapshot lifecycle", "camoufox");
    const first = await launch(p.id);
    const baseline = await observeFingerprint(first.context);
    const sameRunControl = await observeFingerprint(first.context);
    const fingerprint = structuredClone(pm.get(p.id)!.fingerprint);
    assert.ok(
      fingerprint.identity?.snapshots?.camoufox,
      "native snapshot must be materialized by the real adapter",
    );
    await stop(p.id);
    const restarted = await launch(p.id);
    const emptyRestartControl = await observeFingerprint(restarted.context);
    await stop(p.id);
    const stages: any[] = [];
    const evidence = {
      baseline,
      sameRunControl,
      emptyRestartControl,
      snapshot: fingerprint.identity!.snapshots!.camoufox,
      stages,
    };
    report.checks.at(-1).evidence = evidence;
    await save();
    for (const action of ["attach", "disable", "enable", "remove"] as const) {
      if (action === "attach") await attach(pm.get(p.id)!, signed!);
      else {
        const binding = pm.get(p.id)!.extensions![0]!;
        if (action === "remove") await service.remove(p.id, binding.bindingId!);
        else service.setEnabled(p.id, binding.bindingId!, action === "enable");
      }
      const { context, status } = await launch(p.id);
      if (action === "attach" || action === "enable")
        assert.equal(status.items[0]!.state, "loaded");
      if (action === "disable") assert.equal(status.items[0]!.state, "disabled");
      if (action === "remove") assert.equal(status.items.length, 0);
      const observed = await observeFingerprint(context);
      assert.deepEqual(
        pm.get(p.id)!.fingerprint,
        fingerprint,
        `persisted identity/snapshot changed after ${action}`,
      );
      stages.push({
        action,
        status,
        observed,
        actualFingerprintUnchanged: JSON.stringify(observed) === JSON.stringify(baseline),
        savedSnapshotUnchanged: true,
      });
      await save();
      await stop(p.id);
      if (action === "remove") {
        const dataDirectory = browserDataDirForEngine(p.dataDir, "camoufox");
        assert.equal(
          existsSync(join(dataDirectory, "extensions", signed!.browserExtensionId + ".xpi")),
          false,
        );
        const registration = JSON.parse(
          await readFile(join(dataDirectory, "extensions.json"), "utf8"),
        );
        assert.equal(
          registration.addons.some((addon: any) => addon.id === signed!.browserExtensionId),
          false,
        );
        stages.at(-1).nativeRemovalVerified = true;
      }
    }
    assert.deepEqual(sameRunControl, baseline, "same-run no-plugin page observation differs");
    const stable = (observation: any) => {
      const { canvasPngSha256: _serialization, canvasChunks, ...attributes } = observation;
      return {
        ...attributes,
        canvasChunks: canvasChunks.filter((chunk: any) => chunk.type !== "deBG"),
      };
    };
    assert.deepEqual(
      stable(emptyRestartControl),
      stable(baseline),
      "no-plugin restart changes native page attributes or canvas pixels",
    );
    for (const stage of stages) {
      assert.deepEqual(
        stable(stage.observed),
        stable(baseline),
        `actual stable page fingerprint changed after ${stage.action}`,
      );
      stage.stablePageFingerprintUnchanged = true;
    }
    (evidence as any).limitation =
      "This native Camoufox kernel changes only the PNG deBG ancillary chunk on restart, including with no user extensions. Full PNG hashes and chunk bytes are recorded; serialized PNG identity is not claimed. Exact native snapshot, page attributes, raw canvas pixels, all other PNG chunks and audio remain stable across extension changes.";
    return evidence;
  });
  await check("firefox-driver-real-signed-version-upgrade-and-live-drift", async () => {
    const [older] = await service.importFile(olderXpiFixture, { family: "firefox" });
    assert.equal(older!.browserExtensionId, signed!.browserExtensionId);
    assert.equal(older!.version, "1.77.2");
    assert.equal(signed!.version, "1.77.4");
    const p = await attach(create("Firefox signed version transition", "camoufox"), older!);
    nativeControlIds.add(p.id);
    let { status } = await launch(p.id);
    assert.equal(status.items[0]!.actualVersion, older!.version);
    const before = await formalStorage(p.id, signed!.browserExtensionId!, "upgrade-persisted");
    const preview = await service.previewApply([signed!.artifactId], [p.id]);
    const job = service.apply({
      operationId: "firefox-real-upgrade",
      previewId: preview.previewId,
      decisions: [{ profileId: p.id, artifactId: signed!.artifactId, action: "replace" }],
    });
    await service.drain();
    assert.equal(service.jobStatus(job.jobId)!.items[0]!.state, "pending-restart");
    assert.equal((await formalStorage(p.id, signed!.browserExtensionId!)).version, older!.version);
    await stop(p.id);
    ({ status } = await launch(p.id));
    assert.equal(status.items[0]!.state, "loaded");
    assert.equal(status.items[0]!.actualVersion, signed!.version);
    const after = await formalStorage(p.id, signed!.browserExtensionId!);
    assert.equal(after.data.multizenAcceptanceToken, "upgrade-persisted");
    const m = await nativeControl(p.id);
    let installed: any;
    try {
      installed = await m.asyncExec(
        `const done=arguments[arguments.length-1];(async()=>{const {AddonManager}=ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');const file=Cc['@mozilla.org/file/local;1'].createInstance(Ci.nsIFile);file.initWithPath(arguments[0]);const install=await AddonManager.getInstallForFile(file);await new Promise((resolve,reject)=>{install.addListener({onInstallEnded(){resolve()},onInstallFailed(){reject(Error('install failed '+install.error))},onDownloadFailed(){reject(Error('download failed '+install.error))}});install.install();});const addon=await AddonManager.getAddonByID(arguments[1]);return {id:addon.id,version:addon.version,signedState:addon.signedState,active:addon.isActive,temporarilyInstalled:addon.temporarilyInstalled};})().then(done,e=>done({error:String(e),stack:e.stack}));`,
        [olderXpiFixture.replaceAll("/", "\\"), signed!.browserExtensionId],
      );
      assert.equal(installed.error, undefined, JSON.stringify(installed));
      assert.equal(installed.version, older!.version);
      assert.ok(installed.signedState > 0);
      assert.equal(installed.temporarilyInstalled, false);
    } finally {
      m.close();
    }
    const until = Date.now() + 12000;
    let drift = runtime.status(p.id);
    while (drift.items[0]?.reasonCode !== "EXT_RUNTIME_VERSION_CHANGED" && Date.now() < until) {
      await new Promise((done) => setTimeout(done, 200));
      drift = runtime.status(p.id);
    }
    assert.equal(drift.items[0]!.reasonCode, "EXT_RUNTIME_VERSION_CHANGED");
    assert.equal(drift.items[0]!.actualVersion, older!.version);
    assert.equal(drift.items[0]!.expectedVersion, signed!.version);
    await stop(p.id);
    nativeControlIds.delete(p.id);
    return {
      before,
      after,
      installed,
      drift,
      source:
        "official signed release files; native AddonManager performs the live version change, not edited metadata",
    };
  });
  await check("firefox-driver-state-survives-complete-host-process-restart", async () => {
    const directory = join(out, "host-restart");
    await mkdir(directory);
    const phases = [];
    for (const phase of ["write", "read"]) {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          MULTIZEN_EXTENSION_HOST_RESTART_PHASE: phase,
          MULTIZEN_EXTENSION_DRIVER_REPORT: directory,
        },
      });
      let log = "";
      child.stdout.on("data", (value) => {
        log += value;
      });
      child.stderr.on("data", (value) => {
        log += value;
      });
      const timer = setTimeout(() => {
        if (child.pid)
          execFile(
            "taskkill",
            ["/PID", String(child.pid), "/T", "/F"],
            { windowsHide: true },
            () => {},
          );
      }, 120000);
      let code: number | null;
      try {
        code = await new Promise<number | null>((done, fail) => {
          child.once("exit", done);
          child.once("error", fail);
        });
      } finally {
        clearTimeout(timer);
      }
      await writeFile(join(directory, `host-${phase}.log`), log);
      assert.equal(code, 0, log);
      phases.push({ phase, code, pid: child.pid });
    }
    return {
      phases,
      restarted: JSON.parse(await readFile(join(directory, "host-restarted.json"), "utf8")),
    };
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
        fixtureRoutes.set(profile.id, {
          direct: false,
          hops: [{ type: "http", host: "127.0.0.1", port }],
          summary: { fingerprint: "extension-controlled-proxy-" + profile.id },
          bridge: { url: `http://127.0.0.1:${port}` },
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
        fixtureRoutes.delete(profile.id);
        evidence.push({
          engine,
          status,
          proxyRequests: observed,
          outboundConnections: 0,
          controlledProbeCalls: proxyProbes.filter((id) => id === profile.id).length,
          geographyScope: "synthetic local fixture, not public geolocation",
        });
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
