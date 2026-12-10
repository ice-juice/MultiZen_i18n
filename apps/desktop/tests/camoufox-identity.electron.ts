import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { firefox, type BrowserContext } from "playwright-core";
import { ProfileManager, generateFingerprint, reconcileFingerprint } from "@multizen/profile-manager";
import { prepareCamoufoxIdentityLaunch, verifyCamoufoxIdentity, decodeCamoufoxConfig, describeCamoufoxIdentityKernel } from "../src/main/camoufoxIdentity";
import { FirefoxBrowserDriver } from "../src/main/FirefoxBrowserDriver";
import { camoufoxConfigForProfile } from "../src/main/firefoxFingerprint";

async function run(): Promise<void> {
  const directory = process.env.MULTIZEN_CAMOUFOX_IDENTITY_REPORT!, executable = process.env.MULTIZEN_CAMOUFOX_IDENTITY_BINARY!;
  await mkdir(directory, { recursive: true });
  const report: { result: string; runtime: unknown; kernel?: unknown; checks: string[]; runs: unknown[]; error?: string; limitations: string[] } = {
    result: "RUNNING", runtime: { electron: process.versions.electron, node: process.versions.node, platform: process.platform, arch: process.arch }, checks: [], runs: [],
    limitations: ["Headless native window height can exceed the spoofed screen; headless geometry is recorded, not accepted as headful window verification. Production headful startup checks actual geometry and refuses an unresolved contradiction before external navigation.", "Windows DPR 2 probe failed SWGL startup; this adapter rejects it before launch. Verified Windows personas use DPR 1.", "SharedWorker, ServiceWorker and headful interactive resizing are not established by this probe."],
  };
  const manager = new ProfileManager({ dbPath: join(directory, "profiles.sqlite"), profilesRoot: join(directory, "profiles") });
  let context: BrowserContext | undefined;
  try {
    const fp = reconcileFingerprint(generateFingerprint("camoufox-identity-acceptance"), { device: "windows-laptop-intel", localeId: "en-US", screen: { width: 1280, height: 720 }, hardwareConcurrency: 8 });
    const initial = manager.create({ name: "Isolated fingerprint acceptance", engine: "camoufox", fingerprint: fp });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && ["path", "systemroot", "windir", "systemdrive", "userprofile", "appdata", "localappdata", "temp", "tmp", "programfiles", "pathext", "lang"].includes(key.toLowerCase()))) as Record<string, string>;
    const kernel = await describeCamoufoxIdentityKernel(executable);
    report.kernel = { identity: kernel.identity, version: kernel.version, properties: createHash("sha256").update(await readFile(join(kernel.resourceRoot, "properties.json"))).digest("hex") };
    let expectedStable: string | undefined, expectedNative: string | undefined;
    const restartCount = Number(process.env.MULTIZEN_CAMOUFOX_IDENTITY_RESTARTS ?? 10);
    assert.ok(Number.isInteger(restartCount) && restartCount >= 1 && restartCount <= 10);
    for (let iteration = 0; iteration < restartCount; iteration++) {
      const profile = manager.ensureFingerprintIdentity(initial.id);
      const prepared = await prepareCamoufoxIdentityLaunch(profile, { executable_path: executable, env, headless: true });
      const native = JSON.stringify(decodeCamoufoxConfig(prepared.options.env));
      if (iteration === 0) {
        assert.equal(prepared.needsSave, true);
        manager.saveEngineFingerprintSnapshot(profile.id, "camoufox", prepared.snapshot, profile.fingerprint.identity!.revision);
        expectedNative = native;
      } else { assert.equal(prepared.needsSave, false); assert.equal(native, expectedNative); }
      context = await firefox.launchPersistentContext(join(profile.dataDir, "camoufox"), { ...prepared.options, timeout: 20000 });
      const page = context.pages()[0] ?? await context.newPage();
      await verifyCamoufoxIdentity(page, prepared.snapshot, { checkWindowGeometry: false });
      const probe = async () => {
        const c = document.createElement("canvas"); c.width = 240; c.height = 80;
        const ctx = c.getContext("2d")!; ctx.fillStyle = "#336699"; ctx.fillRect(0, 0, 240, 80); ctx.font = "18px Arial"; ctx.fillStyle = "#f80"; ctx.fillText("Stable identity 123 中文", 6, 40);
        const gl = document.createElement("canvas").getContext("webgl")!, ext = gl.getExtension("WEBGL_debug_renderer_info")!;
        const offline = new OfflineAudioContext(1, 4410, 44100), oscillator = offline.createOscillator(), compressor = offline.createDynamicsCompressor();
        oscillator.type = "triangle"; oscillator.frequency.value = 1000; oscillator.connect(compressor); compressor.connect(offline.destination); oscillator.start(0);
        const audio = await offline.startRendering();
        const audioBytes = new Uint8Array(audio.getChannelData(0).buffer);
        return { ua: navigator.userAgent, platform: navigator.platform, cores: navigator.hardwareConcurrency, language: navigator.language, languages: [...navigator.languages], timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          screen: [screen.width, screen.height, screen.availWidth, screen.availHeight], dpr: devicePixelRatio,
          gpu: [gl.getParameter(ext.UNMASKED_VENDOR_WEBGL), gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)], canvas: c.toDataURL(), audio: Array.from(audioBytes),
          geometry: [innerWidth, innerHeight, outerWidth, outerHeight] };
      };
      await page.addScriptTag({ content: `(async () => { const result = document.createElement('pre'); result.id = 'identity-observed'; try { result.textContent = JSON.stringify(await (${probe.toString()})()); } catch (e) { result.textContent = JSON.stringify({ probeError: String(e) }); } document.body.append(result); })();` });
      await page.locator("#identity-observed").waitFor({ state: "attached", timeout: 15000 });
      const observed = JSON.parse((await page.locator("#identity-observed").textContent())!) as Awaited<ReturnType<typeof probe>> & { probeError?: string };
      assert.equal(observed.probeError, undefined);
      const { geometry, canvas, audio, ...identity } = observed;
      const stable = { ...identity, canvas: createHash("sha256").update(canvas).digest("hex"), audio: createHash("sha256").update(Uint8Array.from(audio)).digest("hex") };
      const serialized = JSON.stringify(stable);
      if (iteration === 0) expectedStable = serialized;
      else assert.equal(serialized, expectedStable, `Stable browser attributes changed at restart ${iteration + 1}`);
      assert.ok(geometry[0]! <= geometry[2]! && geometry[1]! <= geometry[3]!);
      report.runs.push({ iteration: iteration + 1, stable, geometry, windowFitsScreen: geometry[0]! <= observed.screen[0]! && geometry[1]! <= observed.screen[1]! });
      await context.close(); context = undefined;
      await writeFile(join(directory, "report.json"), JSON.stringify(report, null, 2));
      console.log(JSON.stringify({ restart: iteration + 1, result: "PASS" }));
    }
    report.checks.push(`${restartCount} complete headless restarts reuse identical native config and stable page/worker identity, Canvas and audio`);
    await writeFile(join(directory, "report.json"), JSON.stringify(report, null, 2));
    const profile = manager.get(initial.id)!;
    const before = profile.fingerprint.identity!.snapshots!.camoufox!;
    manager.update(initial.id, { fingerprint: reconcileFingerprint(profile.fingerprint, { localeId: "de-DE" }) });
    const edited = manager.get(initial.id)!;
    const changed = await prepareCamoufoxIdentityLaunch(edited, { executable_path: executable, env, headless: true });
    for (const key of ["canvas:seed", "audio:seed", "fonts:spacing_seed", "webGl:vendor", "webGl:renderer"]) assert.deepEqual(changed.snapshot.config[key], before.config[key]);
    assert.equal(changed.snapshot.config["navigator.language"], "de-DE");
    assert.equal(changed.snapshot.config["locale:all"], edited.fingerprint.languages.join(","));
    manager.saveEngineFingerprintSnapshot(initial.id, "camoufox", changed.snapshot, edited.fingerprint.identity!.revision);
    report.checks.push("Locale revision changes related surfaces without rotating GPU or noise");
    const invalid = structuredClone(manager.get(initial.id)!); invalid.fingerprint.identity!.snapshots!.camoufox!.kernelIdentity = "0".repeat(64);
    await assert.rejects(prepareCamoufoxIdentityLaunch(invalid, { executable_path: executable, env, headless: true }), /FINGERPRINT_KERNEL_CHANGED/);
    report.checks.push("Incompatible kernel identity fails before launch without resampling");
    manager.update(initial.id, { searchProvider: null, startUrl: "about:blank" });
    const driver = new FirefoxBrowserDriver({ profileManager: manager, browserDataDir: p => join(p.dataDir, "actual-driver"), buildFingerprintConfig: p => ({ ...camoufoxConfigForProfile(p), headless: true, executable_path: executable }) });
    try {
      for (let iteration = 0; iteration < 2; iteration++) {
        console.log(JSON.stringify({ stage: "driver-launch", iteration }));
        await driver.launch(initial.id);
        console.log(JSON.stringify({ stage: "driver-ready", iteration }));
        const result = await driver.evaluateJs(initial.id, "JSON.stringify({language:navigator.language,cores:navigator.hardwareConcurrency,width:screen.width,height:screen.height})") as { result: { value: string } };
        assert.deepEqual(JSON.parse(result.result.value), { language: "de-DE", cores: 8, width: 1280, height: 720 });
        await driver.close(initial.id);
        console.log(JSON.stringify({ stage: "driver-closed", iteration }));
      }
    } finally { await driver.closeAll(); }
    report.checks.push("Actual FirefoxBrowserDriver launches twice with saved snapshot, policy verification and pre-navigation identity check");
    await writeFile(join(directory, "report.json"), JSON.stringify(report, null, 2));
    const managedProfile = manager.create({ name: "Managed search identity acceptance", engine: "camoufox", startUrl: "about:blank", fingerprint: reconcileFingerprint(generateFingerprint("managed-search-identity"), { device: "windows-laptop-intel", localeId: "en-US", screen: { width: 1920, height: 1080 } }) });
    const managedDriver = new FirefoxBrowserDriver({ profileManager: manager, browserDataDir: p => join(p.dataDir, "managed-driver"),
      searchCandidatesDirectory: join(directory, "search-candidates"),
      buildFingerprintConfig: p => ({ ...camoufoxConfigForProfile(p), headless: true, executable_path: executable }),
    });
    try {
      let savedKernel: string | undefined;
      for (let iteration = 0; iteration < 2; iteration++) {
        console.log(JSON.stringify({ stage: "managed-search-launch", iteration }));
        await managedDriver.launch(managedProfile.id);
        assert.equal(managedDriver.getSearchState(managedProfile.id)?.state, "applied");
        const native = manager.get(managedProfile.id)!.fingerprint.identity!.snapshots!.camoufox!;
        if (iteration === 0) savedKernel = native.kernelIdentity;
        else assert.equal(native.kernelIdentity, savedKernel);
        await managedDriver.close(managedProfile.id);
        console.log(JSON.stringify({ stage: "managed-search-closed", iteration }));
      }
    } finally { await managedDriver.closeAll(); }
    report.checks.push("Default managed search applies on first launch and adopted candidate relaunch preserves the saved native kernel identity");
    await writeFile(join(directory, "report.json"), JSON.stringify(report, null, 2));
    manager.update(initial.id, { fingerprint: { timezonePolicy: "proxy" } });
    await assert.rejects(driver.launch(initial.id), /FINGERPRINT_GEO_REQUIRED/);
    const route = { hops: [{}], bridge: { url: "socks5://127.0.0.1:1" }, summary: { fingerprint: "isolated-failing-route" } };
    const failedGeoDriver = new FirefoxBrowserDriver({ profileManager: manager, browserDataDir: p => join(p.dataDir, "failed-geo"),
      networkService: { current: () => route, probeRunning: async () => { throw new Error("simulated timeout"); } } as never,
      buildFingerprintConfig: p => ({ ...camoufoxConfigForProfile(p), headless: true, executable_path: executable }),
    });
    await assert.rejects(failedGeoDriver.launch(initial.id), /FINGERPRINT_GEO_FAILED/);
    assert.equal(failedGeoDriver.isRunning(initial.id), false);
    manager.update(initial.id, { fingerprint: { timezonePolicy: "fixed" } });
    report.checks.push("Proxy timezone without route or with a simulated probe timeout fails before browser launch");
    // Adapter-level scaling probe. The ordinary Windows device catalog remains
    // DPR 1; this synthetic probe does not save an unsupported user persona.
    const highDpi = structuredClone(manager.get(initial.id)!);
    highDpi.fingerprint.dpr = 2;
    highDpi.fingerprint.identity!.revision++;
    await assert.rejects(prepareCamoufoxIdentityLaunch(highDpi, { executable_path: executable, env, headless: true }), /FINGERPRINT_DPR_UNSUPPORTED/);
    report.checks.push("Unsupported Windows DPR is rejected before native process creation");
    report.result = "PASS";
  } catch (error) { report.result = "FAIL"; report.error = (error as Error).stack ?? String(error); throw error; }
  finally { await context?.close().catch(() => {}); manager.close(); await writeFile(join(directory, "report.json"), JSON.stringify(report, null, 2)); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
