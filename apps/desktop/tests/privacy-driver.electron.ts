import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { FirefoxBrowserDriver } from "../src/main/FirefoxBrowserDriver";
import { camoufoxConfigForProfile } from "../src/main/firefoxFingerprint";
import { defaultFingerprint, reconcileFingerprint, ProfileManager } from "@multizen/profile-manager";
import { fontProbe, rtcProbe, dataChannelProbe } from "../../../scripts/font-webrtc-preflight/probes.mjs";
const directory = process.env.MULTIZEN_PRIVACY_TEST_ROOT!;
const publicNetwork = process.env.MULTIZEN_PRIVACY_PUBLIC_NETWORK === "1";
const report: { checks: string[]; cases: unknown[]; error?: string; result: string; scope: string } = { checks: [], cases: [], result: "RUNNING", scope: publicNetwork ? "Explicitly opted-in public proxy/STUN checks plus local policy regression" : "Local headless font/WebRTC policy regression; no public STUN, proxy or ping0 checks" };
async function run(): Promise<void> {
  await mkdir(directory, { recursive: true });
  const server = createServer(async (request, response) => {
    if (request.url === "/webfont.ttf") { response.writeHead(200, { "content-type": "font/ttf" }); response.end(await readFile(join(process.env.CAMOUFOX_INSTALL_DIR!, "fonts/Arimo-Regular.ttf"))); return; }
    response.writeHead(200, { "content-type": "text/html;charset=utf-8" });
    response.end('<!doctype html><meta charset="utf-8"><title>Privacy driver acceptance</title><h1>字体与 WebRTC</h1><p style="font:26px sans-serif">简体中文 繁體中文 日本語 한국어 ✓ English 123</p><p style="font:24px serif">Serif: Editorial text, 中文</p><p style="font:20px monospace">Monospace: 123 中文</p>');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const manager = new ProfileManager({ dbPath: join(directory, "profiles.sqlite"), profilesRoot: join(directory, "profiles") });
  let profile = manager.create({ name: "Privacy verification", startUrl: "about:blank", fingerprint: reconcileFingerprint(defaultFingerprint("privacy-production-driver"), { device: "windows-desktop-intel", localeId: "en-US", screen: { width: 1920, height: 1080 } }), engine: "camoufox" });
  const id = profile.id;
  manager.update(id, { searchProvider: null });
  const driver = new FirefoxBrowserDriver({ profileManager: manager, browserDataDir: p => p.dataDir, buildFingerprintConfig: p => ({ ...camoufoxConfigForProfile(p), headless: process.env.MULTIZEN_PRIVACY_HEADFUL !== "1" }) });
  const check = (name: string) => { report.checks.push(name); console.log("PASS " + name); };
  async function mainProbe(fn: Function, value?: unknown): Promise<any> {
    const expression = `(async()=>{const key='privacy-result-'+Math.random().toString(16).slice(2);const script=document.createElement('script');script.textContent=${JSON.stringify(`(async()=>{let result;try{result=await (${fn.toString()})(${JSON.stringify(value) ?? "undefined"})}catch(e){result={probeError:String(e)}}const pre=document.createElement('pre');pre.id=KEY;pre.hidden=true;pre.textContent=JSON.stringify(result);document.body.append(pre)})();`)}.replace('KEY',JSON.stringify(key));document.body.append(script);for(let i=0;i<400;i++){const el=document.getElementById(key);if(el){const result=JSON.parse(el.textContent);el.remove();script.remove();return result}await new Promise(r=>setTimeout(r,50))}throw Error('Probe timeout')})()`;
    return (await driver.evaluateJs(id, expression) as { result: { value: unknown } }).result.value;
  }
  try {
    await mkdir(profile.dataDir, { recursive: true });
    for (const mode of ["disabled-fonts", "real-fonts", "disabled-after-real", "restore-legacy"] as const) {
      profile = manager.update(id, { fingerprint: { privacy: mode === "restore-legacy" ? { schemaVersion: 1 } : { schemaVersion: 1, fonts: { mode: "region-preset", regionSource: "fixed", country: "US", presetRevision: "camoufox-win-v1" }, webrtc: mode === "real-fonts" ? "real" : "disabled" } } })!;
      const launch = await driver.launch(id);
      await driver.navigate(id, url);
      const fonts = await mainProbe(fontProbe);
      const rtc = await mainProbe(rtcProbe, { iceServers: publicNetwork ? [{ urls: "stun:stun.cloudflare.com:3478" }] : [], timeout: 7000 });
      const dataChannel = await mainProbe(dataChannelProbe);
      const webfont = await mainProbe(async () => { const face = new FontFace("UnlistedDownloadedFamily", "url(/webfont.ttf)"); await face.load(); document.fonts.add(face); const p = document.createElement("p"); p.textContent = "网页下载字体正常：Webfont Example 123 中文"; p.style.font = "24px UnlistedDownloadedFamily"; document.body.append(p); return { status: face.status }; });
      await writeFile(join(directory, mode + ".png"), Buffer.from((await driver.screenshot(id)).pngBase64, "base64"));
      report.cases.push({ mode, launch, fonts, rtc, dataChannel, webfont });
      if (mode !== "restore-legacy") {
        assert.equal(webfont.status, "loaded"); check(mode + ": unlisted downloadable font loads");
        assert.equal(fonts.entries.find((x: any) => x.name === "SimSun").present, false);
        assert.equal(fonts.entries.find((x: any) => x.name === "Microsoft YaHei").present, false);
        assert.equal(launch.privacyState?.state, "applied"); check(mode + ": product driver applies verified system font policy");
      } else { assert.equal(fonts.entries.find((x: any) => x.name === "Microsoft YaHei").present, true); check("restoring defaults removes the persisted system whitelist"); }
      if (mode === "disabled-fonts" || mode === "disabled-after-real") { assert.equal(rtc.available, false); check(mode + ": WebRTC API and DataChannel unavailable"); }
      if (mode === "real-fonts") { assert.equal(rtc.available, true); assert.equal(dataChannel.received, "multizen-preflight"); check("real: WebRTC and same-page DataChannel work"); }
      await driver.close(id);
      await writeFile(join(directory, "driver-report.json"), JSON.stringify(report, null, 2));
    }
    if (publicNetwork) {
    profile = manager.update(id, { proxy: { type: "socks5", host: "127.0.0.1", port: 10808 }, fingerprint: { privacy: { schemaVersion: 1, fonts: { mode: "region-preset", regionSource: "proxy", presetRevision: "camoufox-win-v1" }, webrtc: "disabled" } } })!;
    const automatic = await driver.launch(id);
    await driver.navigate(id, "https://ping0.cc/env");
    const fonts = await mainProbe(fontProbe);
    const rtc = await mainProbe(rtcProbe);
    report.cases.push({ mode: "automatic-proxy-fonts", launch: automatic, fonts, rtc });
    assert.match(automatic.privacyState?.fontPreset ?? "", /camoufox-win-v1:(US|GB|SG|CN|TW|HK|JP|KR)$/);
    assert.equal(fonts.entries.find((x: any) => x.name === "Microsoft YaHei").present, false);
    assert.equal(rtc.available, false);
    check("real proxy route resolves a supported country and applies fonts with WebRTC disabled");
    await driver.close(id);
    }
    profile = manager.update(id, { proxy: null, fingerprint: { privacy: { schemaVersion: 1, webrtc: "masked" } } })!;
    await assert.rejects(driver.launch(id), /PRIVACY_WEBRTC_MASK_UNVERIFIED/); check("uncertified masked mode rejected before launch");
    report.result = "PASS";
  } catch (error) { report.error = String(error); report.result = "FAIL"; console.error(error); }
  finally { await driver.closeAll(); manager.close(); await new Promise<void>(resolve => server.close(() => resolve())); await writeFile(join(directory, "driver-report.json"), JSON.stringify(report, null, 2)); process.exitCode = report.error ? 1 : 0; }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
