import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { resolve, join } from "node:path";
import Database from "better-sqlite3";
import { ProfileManager, generateFingerprint, reconcileFingerprint } from "@multizen/profile-manager";
import { readChromiumIdentityVersion } from "../../apps/desktop/src/main/chromiumIdentity";
import { ChromiumBrowserDriver } from "../../apps/desktop/src/main/ChromiumBrowserDriver";

const root = resolve(process.env.MULTIZEN_CHROMIUM_ACCEPTANCE_ROOT!);
const binary = resolve(process.env.MULTIZEN_CHROMIUM_ACCEPTANCE_BINARY!);
const report: { scope: string; checks: unknown[]; failures: string[]; observations: unknown[] } = {
  scope: `${process.platform} ${process.arch}, real ChromiumBrowserDriver + Electron SQLite, isolated headless profile; no visible-window/DPI or external detection acceptance`,
  checks: [], failures: [], observations: [],
};
await mkdir(root, { recursive: true });
const manager = new ProfileManager({ dbPath: join(root, "profiles.db"), profilesRoot: join(root, "profiles") });
const fixture = createServer((_req, response) => {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end(`<!doctype html><script>globalThis.firstLocale=Intl.DateTimeFormat().resolvedOptions().locale;globalThis.firstLanguage=navigator.language;</script><title>Identity fixture</title><p>Local identity fixture</p>`);
});
await new Promise<void>(done => fixture.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${(fixture.address() as { port: number }).port}/`;
const version = await readChromiumIdentityVersion(binary, null);
const fp = reconcileFingerprint(generateFingerprint("chromium-acceptance-v1"), { localeId: "en-US", screen: process.platform === "darwin" ? { width: 1920, height: 1080 } : { width: 1280, height: 720 } });
report.observations.push({ requestedPersona: { device: fp.device, platform: fp.platform, userAgent: fp.userAgent, screen: fp.screen, dpr: fp.dpr } });
const profile = manager.create({ name: "Isolated identity acceptance", engine: "cloakbrowser", startUrl: url, fingerprint: fp });
// Search is a separate acceptance surface. Keep this fixture on local URLs.
manager.update(profile.id, { searchProvider: null });
const directNetwork = { direct: true, hops: [], summary: { fingerprint: "isolated-direct" } };
let engineKind: "ready" | "dev-system" = "ready";
const driver = new ChromiumBrowserDriver({
  profileManager: manager,
  engineRegistry: { get: () => ({ ensure: async () => ({ kind: engineKind, version: version.full }), resolveBinaryPath: () => binary, getInstalledVersion: () => version.full }) } as never,
  networkService: { current: () => directNetwork } as never,
  getDefaultEngine: () => "cloakbrowser", extensionStoreRoot: join(root, "extensions"), launchHeadlessForValidation: true,
});
async function selectFreePort(): Promise<void> {
  const freePort = createTcpServer();
  await new Promise<void>(done => freePort.listen(0, "127.0.0.1", done));
  (driver as unknown as { nextPort: number }).nextPort = (freePort.address() as { port: number }).port;
  await new Promise<void>(done => freePort.close(() => done()));
}
const expression = `JSON.stringify((()=>{const canvas=document.createElement('canvas');canvas.width=200;canvas.height=40;const context=canvas.getContext('2d');context.font='16px Arial';context.fillText('MultiZen identity 123',5,20);const gl=document.createElement('canvas').getContext('webgl');const ext=gl?.getExtension('WEBGL_debug_renderer_info');return {firstLocale:globalThis.firstLocale,firstLanguage:globalThis.firstLanguage,locale:Intl.DateTimeFormat().resolvedOptions().locale,ua:navigator.userAgent,platform:navigator.platform,dpr:devicePixelRatio,languages:[...navigator.languages],cpu:navigator.hardwareConcurrency,memory:navigator.deviceMemory,screen:[screen.width,screen.height,screen.availWidth,screen.availHeight],gpu:gl&&ext?[gl.getParameter(ext.UNMASKED_VENDOR_WEBGL),gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)]:null,canvas:canvas.toDataURL(),cookie:document.cookie,storage:localStorage.getItem('identity-persist')}})())`;
let fixtureSession: string | undefined;
async function evaluate(expression: string): Promise<unknown> {
  const result = await driver.cdpSend(profile.id, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, fixtureSession) as { result?: { value?: unknown }; exceptionDetails?: unknown };
  assert.equal(result.exceptionDetails, undefined);
  return result.result?.value;
}
try {
  let expected: unknown;
  const rounds = Number(process.env.MULTIZEN_CHROMIUM_ACCEPTANCE_RESTARTS ?? "10");
  assert.ok(Number.isSafeInteger(rounds) && rounds >= 2 && rounds <= 10);
  // Reuse the populated browser directory, including the two tabs, cookies and
  // storage. Only the isolated SQLite row is rewound to the pre-identity schema.
  const upgradeRounds = process.platform === "win32" ? 2 : 0;
  for (let attempt = 0; attempt < rounds + upgradeRounds; attempt++) {
    if (attempt === rounds) {
      const legacy = reconcileFingerprint(fp, { localeId: "fr-LU" });
      delete legacy.identity;
      delete legacy.timezonePolicy;
      delete legacy.seed;
      const db = new Database(join(root, "profiles.db"));
      try {
        db.prepare("UPDATE profiles SET fingerprint=? WHERE id=?").run(JSON.stringify(legacy), profile.id);
      } finally {
        db.close();
      }
    }
    await selectFreePort();
    await driver.launch(profile.id);
    if (attempt > 0) {
      let targets!: { targetInfos: Array<{ type: string; url: string }> };
      const until = Date.now() + 10000;
      do {
        targets = await driver.cdpSend(profile.id, "Target.getTargets") as typeof targets;
        if (targets.targetInfos.some(t => t.type === "page" && t.url === `${url}?second-tab`)) break;
        await new Promise(r => setTimeout(r, 100));
      } while (Date.now() < until);
      report.observations.push({ restoredUrls: targets.targetInfos.filter(t => t.type === "page").map(t => t.url) });
      assert.ok(targets.targetInfos.some(t => t.type === "page" && t.url === url), "native restore preserves main tab before any explicit navigation");
      assert.ok(targets.targetInfos.some(t => t.type === "page" && t.url === `${url}?second-tab`), "native restore preserves the additional tab");
      report.checks.push({ check: "native session restores both tabs before fixture navigation", attempt: attempt + 1 });
    }
    // CDP target order can change after restore. Never navigate an arbitrary
    // restored tab: that would overwrite the second tab under test.
    if (attempt === 0) await driver.navigate(profile.id, url);
    const targets = await driver.cdpSend(profile.id, "Target.getTargets") as { targetInfos: Array<{ targetId: string; type: string; url: string }> };
    const fixtureTarget = targets.targetInfos.find(t => t.type === "page" && t.url === url);
    assert.ok(fixtureTarget, "original fixture tab is present");
    const attachedFixture = await driver.cdpSend(profile.id, "Target.attachToTarget", { targetId: fixtureTarget.targetId, flatten: true }) as { sessionId: string };
    fixtureSession = attachedFixture.sessionId;
    const loadedUntil = Date.now() + 10000;
    while (!(await evaluate("document.readyState==='complete' && !!globalThis.firstLocale")) && Date.now() < loadedUntil)
      await new Promise(r => setTimeout(r, 100));
    if (attempt === 0) await evaluate("document.cookie='identity=kept; Max-Age=3600; SameSite=Lax';localStorage.setItem('identity-persist','kept');true");
    const values = JSON.parse(String(await evaluate(expression)));
    if (attempt === 0 && values.gpu === null) report.checks.push({ check: "WebGL unavailable on this native runner; null availability is compared on every restart; GPU values are not qualified" });
    values.audio = await evaluate("(async()=>{const context=new OfflineAudioContext(1,5000,44100);const oscillator=context.createOscillator();oscillator.type='triangle';oscillator.frequency.value=10000;const compressor=context.createDynamicsCompressor();oscillator.connect(compressor);compressor.connect(context.destination);oscillator.start(0);const rendered=await context.startRendering();return Array.from(rendered.getChannelData(0)).slice(4500).reduce((sum,x)=>sum+Math.abs(x),0)})()");
    assert.equal(values.platform, fp.platform, "native platform matches requested persona");
    assert.equal(values.cpu, fp.hardwareConcurrency);
    assert.equal(values.dpr, fp.dpr);
    assert.deepEqual(values.screen.slice(0,2), [fp.screen.width, fp.screen.height]);
    assert.match(values.ua, fp.platform === "MacIntel" ? /Macintosh/ : fp.platform === "Win32" ? /Windows NT/ : /Linux/);
    if (attempt >= rounds) {
      const saved = manager.get(profile.id)!.fingerprint;
      assert.equal(saved.identity?.origin, "legacy");
      assert.equal(saved.seed, profile.id);
      assert.equal(saved.locale, "fr-LU");
      assert.equal(saved.timezone, "Europe/Luxembourg");
      assert.equal(saved.identity?.snapshots?.cloakbrowser?.config.locale, "fr-LU");
      assert.equal(values.firstLanguage, "fr-LU");
      assert.ok(["fr", "fr-LU"].includes(values.firstLocale));
      assert.equal(await evaluate("Intl.NumberFormat().resolvedOptions().locale"), values.firstLocale);
      assert.equal(await evaluate("Intl.DateTimeFormat().resolvedOptions().timeZone"), saved.timezone);
      assert.equal(manager.listFingerprintRevisions(profile.id).filter(item => item.revision === 0).length, 1);
      report.checks.push({ check: "legacy fr-LU profile and Luxembourg timezone recovered", attempt: attempt - rounds + 1 });
    } else {
      assert.equal(values.firstLocale, "en-US"); assert.equal(values.firstLanguage, "en-US");
    }
    assert.match(values.cookie, /identity=kept/); assert.equal(values.storage, "kept");
    assert.ok(values.screen[2] <= values.screen[0] && values.screen[3] <= values.screen[1]);
    if (attempt === 0 || attempt === rounds) expected = values; else assert.deepEqual(values, expected);
    report.observations.push({ attempt: attempt + 1, ...values, canvas: values.canvas.length + " bytes; exact value compared" });
    const snapshot = manager.get(profile.id)!.fingerprint.identity!.snapshots!.cloakbrowser!;
    assert.equal(snapshot.engineVersion, version.full);
    report.checks.push({ check: "complete restart preserves actual identity and storage", attempt: attempt + 1 });
    if (attempt === 0) {
      const created = await driver.cdpSend(profile.id, "Target.createTarget", { url: `${url}?second-tab` }) as { targetId: string };
      const attached = await driver.cdpSend(profile.id, "Target.attachToTarget", { targetId: created.targetId, flatten: true }) as { sessionId: string };
      let loaded = false;
      const until = Date.now() + 10000;
      do {
        const state = await driver.cdpSend(profile.id, "Runtime.evaluate", { expression: `location.href===${JSON.stringify(`${url}?second-tab`)}&&document.readyState==='complete'`, returnByValue: true }, attached.sessionId) as { result?: { value?: boolean } };
        loaded = state.result?.value === true;
        if (loaded) break;
        await new Promise(r => setTimeout(r, 100));
      } while (Date.now() < until);
      assert.ok(loaded, "second native tab committed before closing");
      manager.update(profile.id, { startUrl: "about:blank" });
    }
    await driver.close(profile.id);
  }
  const snapshot = manager.get(profile.id)!.fingerprint.identity!.snapshots!.cloakbrowser!;
  manager.update(profile.id, { fingerprint: reconcileFingerprint(manager.get(profile.id)!.fingerprint, { localeId: "de-DE" }) });
  assert.throws(() => manager.saveEngineFingerprintSnapshot(profile.id, "cloakbrowser", snapshot, snapshot.identityRevision), /FINGERPRINT_IDENTITY_CONFLICT/);
  report.checks.push({ check: "real SQLite snapshot CAS rejects a stale startup revision" });
  if (process.platform === "darwin") {
    const preserved = JSON.stringify(manager.get(profile.id)!.fingerprint);
    await assert.rejects(driver.launch(profile.id), /FINGERPRINT_MAC_CHROMIUM_LOCALE_UNSUPPORTED/);
    assert.equal(JSON.stringify(manager.get(profile.id)!.fingerprint), preserved);
    report.checks.push({ check: "unsupported Mac language is rejected without rewriting saved identity" });
  }
  engineKind = "dev-system";
  await assert.rejects(driver.launch(profile.id), /FINGERPRINT_KERNEL_UNVERIFIED/);
  report.checks.push({ check: "system Chrome is refused before native identity startup" });
} catch (error) {
  const diagnostic = error as { nativePersona?: unknown; expectedPersona?: unknown };
  if (diagnostic.nativePersona) report.observations.push({nativePersona:diagnostic.nativePersona,expectedPersona:diagnostic.expectedPersona});
  report.failures.push(String(error instanceof Error ? error.stack : error)); process.exitCode = 1; }
finally {
  await driver.closeAll().catch(error => report.failures.push(String(error)));
  fixture.closeAllConnections(); await new Promise<void>(done => fixture.close(() => done())); manager.close();
  await writeFile(join(root, "report.json"), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2));
}
