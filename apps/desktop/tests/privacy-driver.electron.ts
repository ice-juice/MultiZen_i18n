import { app } from "electron";
import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { FirefoxBrowserDriver } from "../src/main/FirefoxBrowserDriver";
import { camoufoxConfigForProfile } from "../src/main/firefoxFingerprint";
import { defaultFingerprint, reconcileFingerprint } from "../../../packages/profile-manager/src/fingerprint";
import { fontProbe, rtcProbe, dataChannelProbe } from "../../../scripts/font-webrtc-preflight/probes.mjs";
import type { Profile } from "@multizen/types";
const directory = process.env.MULTIZEN_PRIVACY_TEST_ROOT!;
const localOnly = process.env.MULTIZEN_PRIVACY_LOCAL_ONLY === "1";
app.setPath("userData", join(directory, "electron"));
const report: { checks: string[]; failures: string[]; cases: unknown[]; scope: string; platform: string; arch: string; skipped: string[]; error?: string } = {
  checks: [], failures: [], cases: [], platform: process.platform, arch: process.arch,
  scope: localOnly ? "Windows x64 production Firefox driver, loopback fixtures and same-page DataChannel; no public transport or installer acceptance" : "Windows x64 production Firefox driver with configured proxy integration; no public transport or installer acceptance",
  skipped: localOnly ? ["Proxy-country integration and ping0; local-only run", "Public STUN/TURN, IPv6 leak protection and cross-device communication"] : ["Public transport certification"],
};
app.whenReady().then(async () => {
  let fontRequests = 0;
  const server = createServer(async (request, response) => {
    if (request.url?.startsWith("/webfont.ttf")) { fontRequests++; response.writeHead(200, { "content-type": "font/ttf", "cache-control": "no-store" }); response.end(await readFile(join(process.env.CAMOUFOX_INSTALL_DIR!, request.url.includes("arimo") ? "fonts/Arimo-Regular.ttf" : "fonts/Cousine-Regular.ttf"))); return; }
    response.writeHead(200, { "content-type": "text/html;charset=utf-8" });
    response.end('<!doctype html><meta charset="utf-8"><title>Privacy driver acceptance</title><style>@font-face{font-family:InitialDownloaded;src:url(/webfont.ttf?initial)}.font-test{font-size:40px;display:inline-block;white-space:nowrap}</style><h1>字体与 WebRTC</h1><p style="font:26px sans-serif">简体中文 繁體中文 日本語 한국어 ✓ English 123</p><p style="font:24px serif">Serif: Editorial text, 中文</p><p style="font:20px monospace">Monospace: 123 中文</p><span id="initial-font" class="font-test" style="font-family:InitialDownloaded,serif">iiiiWWWmmm123</span><span id="initial-fallback" class="font-test" style="font-family:serif">iiiiWWWmmm123</span>');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const id = "privacy-production-driver";
  let profile: Profile = { id, name: "Privacy verification", dataDir: join(directory, "profile"), tags: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), startUrl: url, fingerprint: reconcileFingerprint(defaultFingerprint(id), { device: "windows-desktop-intel", localeId: "en-US" }), engine: "camoufox" };
  const driver = new FirefoxBrowserDriver({ profileManager: { get: () => profile, markOpened() {} } as never, browserDataDir: p => p.dataDir, buildFingerprintConfig: camoufoxConfigForProfile });
  const check = (name: string) => { report.checks.push(name); console.log("PASS " + name); };
  async function waitForStartPage(target = url): Promise<void> {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      try {
        const result = await driver.evaluateJs(id, `location.href === ${JSON.stringify(target)} && document.readyState === 'complete'`) as { result: { value: boolean } };
        if (result.result.value) return;
      } catch { /* The initial application-owned navigation may replace its execution context. */ }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Application start page did not finish loading");
  }
  async function mainProbe(fn: Function, value?: unknown): Promise<any> {
    const expression = `(async()=>{const key='privacy-result-'+Math.random().toString(16).slice(2);const script=document.createElement('script');script.textContent=${JSON.stringify(`(async()=>{let result;try{result=await (${fn.toString()})(${JSON.stringify(value) ?? "undefined"})}catch(e){result={probeError:String(e)}}const pre=document.createElement('pre');pre.id=KEY;pre.hidden=true;pre.textContent=JSON.stringify(result);document.body.append(pre)})();`)}.replace('KEY',JSON.stringify(key));document.body.append(script);for(let i=0;i<400;i++){const el=document.getElementById(key);if(el){const result=JSON.parse(el.textContent);el.remove();script.remove();return result}await new Promise(r=>setTimeout(r,50))}throw Error('Probe timeout')})()`;
    return (await driver.evaluateJs(id, expression) as { result: { value: unknown } }).result.value;
  }
  try {
    await mkdir(profile.dataDir, { recursive: true });
    for (const mode of ["disabled-fonts", "real-fonts", "disabled-after-real", "restore-legacy"] as const) {
      profile = { ...profile, fingerprint: { ...profile.fingerprint, privacy: mode === "restore-legacy" ? { schemaVersion: 1 } : { schemaVersion: 1, fonts: { mode: "region-preset", regionSource: "fixed", country: "US", presetRevision: "camoufox-win-v1" }, webrtc: mode === "real-fonts" ? "real" : "disabled" } } };
      const launch = await driver.launch(id);
      await waitForStartPage();
      const fonts = await mainProbe(fontProbe);
      const rtc = await mainProbe(rtcProbe, { iceServers: localOnly ? [] : [{ urls: "stun:stun.cloudflare.com:3478" }], timeout: localOnly ? 1000 : 7000 });
      const dataChannel = await mainProbe(dataChannelProbe);
      const beforeFontRequests = fontRequests;
      const webfont = await mainProbe(async () => {
        const face = new FontFace("UnlistedDownloadedFamily", "url(/webfont.ttf?arimo)"); await face.load(); document.fonts.add(face);
        const p = document.createElement("p"); p.textContent = "网页下载字体正常：Webfont Example 123 中文"; p.style.font = "24px UnlistedDownloadedFamily"; document.body.append(p);
        await document.fonts.ready;
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const ctx = document.createElement("canvas").getContext("2d")!, sample = "iiiiWWWmmm123";
        ctx.font = "40px serif"; const fallbackWidth = ctx.measureText(sample).width;
        ctx.font = '40px "UnlistedDownloadedFamily",serif'; let renderedWidth = ctx.measureText(sample).width;
        const span = document.createElement("span"); span.textContent = sample; span.style.cssText = "font:40px serif;display:inline-block;white-space:nowrap"; document.body.append(span);
        const fallbackDom = span.getBoundingClientRect().width;
        span.style.fontFamily = '"UnlistedDownloadedFamily",serif'; let renderedDom = span.getBoundingClientRect().width;
        const initialDynamic = { canvas: renderedWidth, dom: renderedDom };
        const fontFaceStarted = performance.now();
        while ((Math.abs(renderedWidth - fallbackWidth) <= 0.1 || Math.abs(renderedDom - fallbackDom) <= 0.1) && performance.now() - fontFaceStarted < 2500) {
          await new Promise(resolve => setTimeout(resolve, 50));
          ctx.font = '40px "UnlistedDownloadedFamily",serif'; renderedWidth = ctx.measureText(sample).width;
          renderedDom = span.getBoundingClientRect().width;
        }
        const fontFaceWaitMs = performance.now() - fontFaceStarted;
        const style = document.createElement("style"); style.textContent = '@font-face { font-family: CssDownloadedFamily; src: url(/webfont.ttf?css); }'; document.head.append(style);
        await document.fonts.load('40px "CssDownloadedFamily"'); await document.fonts.ready;
        ctx.font = "40px serif"; const cssFallback = ctx.measureText(sample).width;
        ctx.font = '40px "CssDownloadedFamily",serif'; let cssRendered = ctx.measureText(sample).width;
        span.style.fontFamily = 'serif'; const cssFallbackDom = span.getBoundingClientRect().width;
        span.style.fontFamily = '"CssDownloadedFamily",serif'; let cssRenderedDom = span.getBoundingClientRect().width;
        const initialDynamicCss = { canvas: cssRendered, dom: cssRenderedDom };
        const cssStarted = performance.now();
        while ((Math.abs(cssRendered - cssFallback) <= 0.1 || Math.abs(cssRenderedDom - cssFallbackDom) <= 0.1) && performance.now() - cssStarted < 2500) {
          await new Promise(resolve => setTimeout(resolve, 50));
          ctx.font = '40px "CssDownloadedFamily",serif'; cssRendered = ctx.measureText(sample).width;
          cssRenderedDom = span.getBoundingClientRect().width;
        }
        const cssWaitMs = performance.now() - cssStarted;
        const initialWidth = document.getElementById("initial-font")!.getBoundingClientRect().width;
        const initialFallback = document.getElementById("initial-fallback")!.getBoundingClientRect().width;
        return { status: face.status, fallbackWidth, renderedWidth, fallbackDom, renderedDom, cssFallback, cssRendered, cssFallbackDom, cssRenderedDom, initialWidth, initialFallback, initialDynamic, initialDynamicCss, fontFaceWaitMs, cssWaitMs };
      });
      webfont.requests = fontRequests - beforeFontRequests;
      await writeFile(join(directory, mode + ".png"), Buffer.from((await driver.screenshot(id)).pngBase64, "base64"));
      report.cases.push({ mode, launch, fonts, rtc, dataChannel, webfont });
      {
        assert.equal(webfont.status, "loaded"); assert.ok(beforeFontRequests > 0); assert.ok(webfont.requests >= 2);
        assert.ok(Math.abs(webfont.initialWidth - webfont.initialFallback) > 0.1);
        check(mode + ": initial stylesheet URL font is fetched and changes DOM text width");
        for (const [kind, applied] of [
          ["dynamic FontFace", Math.abs(webfont.renderedWidth - webfont.fallbackWidth) > 0.1 && Math.abs(webfont.renderedDom - webfont.fallbackDom) > 0.1],
          ["dynamic CSS font", Math.abs(webfont.cssRendered - webfont.cssFallback) > 0.1 && Math.abs(webfont.cssRenderedDom - webfont.cssFallbackDom) > 0.1],
        ] as const) {
          const name = `${mode}: ${kind} affects Canvas and DOM layout`;
          if (applied) check(name); else { report.failures.push(name); console.error("FAIL " + name); }
        }
      }
      if (mode !== "restore-legacy") {
        assert.equal(fonts.entries.find((x: any) => x.name === "SimSun").present, false);
        assert.equal(fonts.entries.find((x: any) => x.name === "Microsoft YaHei").present, false);
        assert.equal(launch.privacyState?.state, "applied"); check(mode + ": product driver applies verified system font policy");
      } else { assert.equal(fonts.entries.find((x: any) => x.name === "Microsoft YaHei").present, true); check("restoring defaults removes the persisted system whitelist"); }
      if (mode === "disabled-fonts" || mode === "disabled-after-real") { assert.equal(rtc.available, false); check(mode + ": WebRTC API and DataChannel unavailable"); }
      if (mode === "real-fonts") { assert.equal(rtc.available, true); assert.equal(dataChannel.received, "multizen-preflight"); check("real: WebRTC and same-page DataChannel work"); }
      await driver.close(id);
      await writeFile(join(directory, "driver-report.json"), JSON.stringify(report, null, 2));
    }
    profile = { ...profile, fingerprint: { ...profile.fingerprint, privacy: { schemaVersion: 1, fonts: { mode: "region-preset", regionSource: "fixed", country: "US", presetRevision: "camoufox-win-v1" } } } };
    const fontsOnly = await driver.launch(id);
    await waitForStartPage();
    const isolatedFonts = await mainProbe(fontProbe);
    const defaultRtc = await mainProbe(rtcProbe, { iceServers: [], timeout: 1000 });
    assert.equal(isolatedFonts.entries.find((x: any) => x.name === "Microsoft YaHei").present, false);
    assert.equal(defaultRtc.available, true);
    report.cases.push({ mode: "fonts-only", launch: fontsOnly, fonts: isolatedFonts, rtc: defaultRtc });
    check("font policy alone keeps direct-profile default WebRTC behavior");
    await driver.close(id);

    profile = { ...profile, fingerprint: { ...reconcileFingerprint(profile.fingerprint, { device: "macbook-air-13-m3" }), privacy: { schemaVersion: 1, webrtc: "real" } } };
    const rtcOnly = await driver.launch(id);
    await waitForStartPage();
    const macRtc = await mainProbe(rtcProbe, { iceServers: [], timeout: 1000 });
    const macDataChannel = await mainProbe(dataChannelProbe);
    assert.equal(macRtc.available, true);
    assert.equal(macDataChannel.received, "multizen-preflight");
    report.cases.push({ mode: "webrtc-only-mac-persona-on-windows", launch: rtcOnly, rtc: macRtc, dataChannel: macDataChannel });
    check("Windows host with simulated Mac device applies WebRTC independently of Windows font presets");
    await driver.close(id);

    if (!localOnly) {
    profile = { ...profile, startUrl: "https://ping0.cc/env", proxy: { type: "socks5", host: "127.0.0.1", port: 10808 }, fingerprint: { ...reconcileFingerprint(profile.fingerprint, { device: "windows-desktop-intel" }), privacy: { schemaVersion: 1, fonts: { mode: "region-preset", regionSource: "proxy", presetRevision: "camoufox-win-v1" }, webrtc: "disabled" } } };
    const automatic = await driver.launch(id);
    await waitForStartPage("https://ping0.cc/env");
    const fonts = await mainProbe(fontProbe);
    const rtc = await mainProbe(rtcProbe);
    report.cases.push({ mode: "automatic-proxy-fonts", launch: automatic, fonts, rtc });
    assert.match(automatic.privacyState?.fontPreset ?? "", /camoufox-win-v1:(US|GB|SG|CN|TW|HK|JP|KR)$/);
    assert.equal(fonts.entries.find((x: any) => x.name === "Microsoft YaHei").present, false);
    assert.equal(rtc.available, false);
    check("real proxy route resolves a supported country and applies fonts with WebRTC disabled");
    await driver.close(id);
    }
    profile = { ...profile, fingerprint: { ...profile.fingerprint, privacy: { schemaVersion: 1, webrtc: "masked" } } };
    await assert.rejects(driver.launch(id), /PRIVACY_WEBRTC_MASK_UNVERIFIED/); check("uncertified masked mode rejected before launch");
  } catch (error) { report.error = String(error); console.error(error); }
  finally { await driver.closeAll(); await new Promise<void>(resolve => server.close(() => resolve())); await writeFile(join(directory, "driver-report.json"), JSON.stringify(report, null, 2)); app.exit(report.error || report.failures.length ? 1 : 0); }
});
