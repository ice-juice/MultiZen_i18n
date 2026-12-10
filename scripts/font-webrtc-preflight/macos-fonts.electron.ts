import { app } from "electron";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProfileManager } from "../../packages/profile-manager/src/ProfileManager";
import { FirefoxBrowserDriver } from "../../apps/desktop/src/main/FirefoxBrowserDriver";
import { camoufoxConfigForProfile } from "../../apps/desktop/src/main/firefoxFingerprint";
import { resolvePrivacyLaunch, verifyPrivacyKernel } from "../../apps/desktop/src/main/privacy/browserPrivacy";
import { fontFamiliesForRevision } from "../../apps/desktop/src/main/privacy/fontResources";
import { fontProbe, rtcProbe, dataChannelProbe } from "./probes.mjs";
import type { Profile } from "@multizen/types";

const out = process.env.MAC03_OUT!;
const localOnly = process.env.MAC03_LOCAL_ONLY === "1";
const install = process.env.CAMOUFOX_INSTALL_DIR!;
const resourceRoot = join(install, "Camoufox.app/Contents/Resources");
const fontsRoot = join(resourceRoot, "fonts");
app.setPath("userData", join(out, "electron"));
const git = (...args: string[]) => { try { return execFileSync("git", args, { encoding: "utf8" }).trim(); } catch { return null; } };
const sha256 = async path => createHash("sha256").update(await readFile(path)).digest("hex");
const policy = (webrtc?: "disabled" | "real", fonts = true, legacy = false) => legacy
  ? { schemaVersion: 1 }
  : { schemaVersion: 1, ...(fonts ? { fonts: { mode: "region-preset", regionSource: "fixed", country: "US", presetRevision: "camoufox-mac-v1" } } : {}), ...(webrtc ? { webrtc } : {}) };
const report: Record<string, any> = {
  schemaVersion: 1,
  task: "MAC-03 native macOS font preset and isolation",
  localOnly,
  at: new Date().toISOString(),
  scope: "macOS arm64 native host, actual Camoufox 152.0.4-beta.30, macOS font preset camoufox-mac-v1, macOS and Windows personas; no host-font install/remove or installer acceptance",
  candidate: { commit: git("rev-parse", "HEAD"), branch: git("branch", "--show-current"), worktreeStatus: git("status", "--porcelain") },
  environment: {
    os: execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim(),
    build: execFileSync("sw_vers", ["-buildVersion"], { encoding: "utf8" }).trim(),
    arch: process.arch, platform: process.platform,
    rosetta: (() => { try { return execFileSync("sysctl", ["-n", "sysctl.proc_translated"], { encoding: "utf8" }).trim(); } catch { return null; } })(),
    electron: process.versions.electron, node: process.versions.node, chrome: process.versions.chrome,
  },
  kernel: { version: JSON.parse(await readFile(join(install, "version.json"), "utf8")), expectedArchiveSha256: (await readFile("apps/desktop/src/main/CamoufoxBootstrap.ts", "utf8")).match(/"mac\.arm64":\s*"([a-f0-9]{64})"/)?.[1] ?? null, families: fontFamiliesForRevision("camoufox-mac-v1"), files: {} },
  checks: [],
  modes: [],
  fontResources: {},
  limitations: [
    "No host-font install/remove test; modifying the user's font library was not performed. Existing macOS host fonts are used as native controls.",
    "Visual CJK/Latin coverage is inspected from screenshots; no exhaustive Unicode coverage claim.",
    "No public proxy-region, installer, signing, notarization or macOS 13 minimum-version acceptance.",
    "macOS x64 and Windows native hosts were not measured in this run.",
  ],
};
const fontFiles = [
  "Arimo-Regular.ttf", "Arimo-Bold.ttf", "Arimo-Italic.ttf", "Arimo-BoldItalic.ttf",
  "Cousine-Regular.ttf", "Cousine-Bold.ttf", "Cousine-Italic.ttf", "Cousine-BoldItalic.ttf",
  "Tinos-Regular.ttf", "Tinos-Bold.ttf", "Tinos-Italic.ttf", "Tinos-BoldItalic.ttf",
  "NotoSansSC-Regular.otf", "NotoSansTC-Regular.otf", "NotoSansJP-Regular.otf",
  "NotoSansKR-Regular.otf", "NotoSansSymbols2-Regular.ttf",
];
function nameTable(buffer: Buffer): Record<number, string> {
  const tables = buffer.readUInt16BE(4);
  let offset: number | undefined;
  for (let index = 0; index < tables; index++) {
    const record = 12 + index * 16;
    if (buffer.toString("ascii", record, record + 4) === "name") { offset = buffer.readUInt32BE(record + 8); break; }
  }
  if (offset === undefined) return {};
  const count = buffer.readUInt16BE(offset + 2), strings = offset + buffer.readUInt16BE(offset + 4);
  const result: Record<number, string> = {};
  for (let index = 0; index < count; index++) {
    const record = offset + 6 + index * 12;
    const platform = buffer.readUInt16BE(record), nameId = buffer.readUInt16BE(record + 6);
    const length = buffer.readUInt16BE(record + 8), start = buffer.readUInt16BE(record + 10);
    const raw = buffer.subarray(strings + start, strings + start + length);
    const value = platform === 3 || platform === 0 ? Buffer.from(raw).swap16().toString("utf16le") : raw.toString("latin1");
    if (!result[nameId]) result[nameId] = value;
  }
  return result;
}
const check = async (name: string, fn: () => Promise<void> | void) => {
  try { await fn(); report.checks.push({ name, status: "pass" }); console.log("PASS " + name); }
  catch (error) { report.checks.push({ name, status: "fail", error: String(error) }); throw error; }
};
const worker = (probe: any) => Object.fromEntries(Object.entries(probe?.worker ?? {}).map(([key, value]) => [key, value]));
const hidden = (probe: any) => probe?.entries?.every((entry: any) => !entry.present) ?? false;
const present = (probe: any, name: string) => Boolean(probe?.entries?.find((entry: any) => entry.name === name)?.present);
const workerEqual = (probe: any) => ["SimSun", "Microsoft YaHei", "PingFang SC", "Helvetica", "Menlo", "DefinitelyMissingFont_MZ_94101"].every(name => Math.abs((probe?.worker?.[name] ?? 0) - (probe?.worker?.monospace ?? -1)) < 0.01);
const flatMeasures = (probe: any) => (probe?.entries ?? []).flatMap((entry: any) => (entry.measures ?? []).flatMap((group: any[]) => group.flatMap((measure: any) => [measure.canvas, measure.dom, measure.height])));
const measuresClose = (left: any, right: any, tolerance = 0.1) => {
  const a = flatMeasures(left), b = flatMeasures(right);
  return a.length === b.length && a.every((value: number, index: number) => Math.abs(value - b[index]) <= tolerance);
};

app.whenReady().then(async () => {
  const counters: Record<string, number> = {};
  const server = createServer(async (request, response) => {
    const url = request.url ?? "/";
    if (url.startsWith("/fonts/")) {
      counters[url] = (counters[url] ?? 0) + 1;
      console.log("FONT_REQUEST", url);
      const file = url.includes("arimo") ? "Arimo-Regular.ttf" : url.includes("candara") ? "Candara.ttf" : "Cousine-Regular.ttf";
      response.writeHead(200, { "content-type": "font/ttf", "cache-control": "no-store" });
      response.end(await readFile(join(fontsRoot, file)));
      return;
    }
    if (url === "/frame") {
      response.writeHead(200, { "content-type": "text/html;charset=utf-8" });
      response.end('<!doctype html><meta charset="utf-8"><p style="font:26px sans-serif">中文测试 Frame 123</p>');
      return;
    }
    response.writeHead(200, { "content-type": "text/html;charset=utf-8" });
    response.end('<!doctype html><meta charset="utf-8"><title>MAC-03 font fixture</title>'
      + '<style>@font-face{font-family:InitialDownloaded;src:url(/fonts/cousine.ttf?initial)}.t{font-size:40px;display:inline-block;white-space:nowrap}</style>'
      + '<p style="font:26px sans-serif">简体中文 繁體中文 日本語 한국어 ✓ English 123 € ¥</p>'
      + '<p style="font:24px serif">Serif: Editorial text, 中文</p>'
      + '<p style="font:20px monospace">Monospace: 123 中文</p>'
      + '<span id="initial" class="t" style="font-family:InitialDownloaded,serif">iiiiWWWmmm123 中文</span>');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const localUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  let driver: FirefoxBrowserDriver | undefined;
  let badKernel: string | undefined;
  try {
    await mkdir(out, { recursive: true });
    for (const file of [
      "Camoufox.app/Contents/MacOS/camoufox",
      "Camoufox.app/Contents/MacOS/XUL",
      "Camoufox.app/Contents/Resources/camoufox.cfg",
      "Camoufox.app/Contents/Resources/properties.json",
      "Camoufox.app/Contents/Resources/browser/omni.ja",
      "Camoufox.app/Contents/Resources/omni.ja",
      "Camoufox.app/Contents/Resources/distribution/policies.json",
    ]) report.kernel.files[file] = await sha256(join(install, file));
    for (const file of fontFiles) {
      const path = join(fontsRoot, file);
      const names = nameTable(await readFile(path));
      report.fontResources[file] = {
        bytes: (await stat(path)).size, sha256: await sha256(path), family: names[1] ?? null,
        copyright: names[0] ?? null, license: names[13] ?? null, licenseUrl: names[14] ?? null,
        ofl: String(names[13] ?? "").includes("SIL Open Font License"),
      };
    }
    assert.ok(Object.values(report.fontResources).every((item: any) => item.ofl), "all selected font files must carry SIL OFL 1.1 metadata");
    const root = join(out, "profiles-db");
    const pm = new ProfileManager({ dbPath: join(root, "profiles.db"), profilesRoot: join(root, "profiles") });
    driver = new FirefoxBrowserDriver({ profileManager: pm, browserDataDir: (profile: Profile) => profile.dataDir, buildFingerprintConfig: camoufoxConfigForProfile });
    const setPolicy = (id: string, requested: any) => {
      const current = pm.get(id)!;
      return pm.update(id, { fingerprint: { ...current.fingerprint, privacy: requested } });
    };
    const mainProbe = async (id: string, fn: Function, value?: unknown): Promise<any> => {
      const expression = `(async()=>{const key='mac03-result-'+Math.random().toString(16).slice(2);const script=document.createElement('script');script.textContent=${JSON.stringify(`(async()=>{let result;try{result=await (${fn.toString()})(${JSON.stringify(value) ?? "undefined"})}catch(e){result={probeError:String(e)}}const pre=document.createElement('pre');pre.id=KEY;pre.hidden=true;pre.textContent=JSON.stringify(result);document.body.append(pre)})();`)}.replace('KEY',JSON.stringify(key));document.body.append(script);for(let i=0;i<400;i++){const el=document.getElementById(key);if(el){const result=JSON.parse(el.textContent);el.remove();script.remove();return result}await new Promise(r=>setTimeout(r,50))}throw Error('Probe timeout')})()`;
      return (await driver!.evaluateJs(id, expression) as { result: { value: unknown } }).result.value;
    };
    const iframeProbe = async (id: string) => mainProbe(id, async (source: string) => {
      const frame = document.createElement("iframe");
      frame.src = "/frame"; document.body.append(frame);
      await new Promise<void>(resolve => { frame.onload = () => resolve(); setTimeout(resolve, 5000); });
      return await (frame.contentWindow as any).eval("(" + source + ")()");
    }, fontProbe.toString());
    const cssLocalProbe = async (id: string) => mainProbe(id, async () => {
      const measure = (alias: string, local: string) => {
        const style = document.createElement("style");
        style.textContent = `@font-face{font-family:${alias};src:local("${local}")}`;
        document.head.append(style);
        const span = document.createElement("span");
        span.style.cssText = "position:absolute;font-size:72px;white-space:nowrap";
        span.style.fontFamily = `${alias},monospace`; span.textContent = "mmmm中文阅日";
        document.body.append(span);
        const dom = span.getBoundingClientRect().width;
        const context = document.createElement("canvas").getContext("2d");
        context.font = `72px ${alias},monospace`;
        const canvas = context.measureText("mmmm中文阅日").width;
        span.remove(); style.remove(); return { dom, canvas };
      };
      const baseline = measure("AliasBaseline", "DefinitelyMissingFont_MZ_94101");
      const result: Record<string, unknown> = { baseline };
      for (const name of ["SimSun", "PingFang SC", "Songti SC", "Helvetica", "Menlo", "Microsoft YaHei"]) result[name] = measure("Alias" + name.replace(/\W/g, ""), name);
      return result;
    });
    const webfontProbe = async (id: string) => {
      const fn = async () => {
      let stage = "start";
      try {
      const sample = "iiiiWWWmmm123 中文";
      const measure = (family: string) => {
        const span = document.createElement("span");
        span.style.cssText = "position:absolute;font-size:40px;white-space:nowrap";
        span.style.fontFamily = family; span.textContent = sample; document.body.append(span);
        const dom = span.getBoundingClientRect().width;
        const context = document.createElement("canvas").getContext("2d");
        context.font = `40px ${family}`;
        const canvas = context.measureText(sample).width;
        span.remove(); return { dom, canvas };
      };
      await document.fonts.ready;
      stage = "ready";
      const fallback = measure("serif");
      const waitFor = async (family: string) => {
        const started = performance.now();
        const first = measure(family + ",serif");
        let last = first;
        while ((Math.abs(last.dom - fallback.dom) <= 0.1 || Math.abs(last.canvas - fallback.canvas) <= 0.1) && performance.now() - started < 2500) {
          await new Promise(resolve => setTimeout(resolve, 50));
          last = measure(family + ",serif");
        }
        return { first, last, waitMs: performance.now() - started };
      };
      const initial = await waitFor("InitialDownloaded");
      stage = "initial";
      const style = document.createElement("style");
      style.textContent = "@font-face{font-family:DynamicDownloaded;src:url(/fonts/cousine.ttf?dynamic)}";
      document.head.append(style);
      const dynamic = await waitFor("DynamicDownloaded");
      stage = "dynamic";
      stage = "api-attempts";
      const attempts = [];
      let api = null;
      for (const [family, url] of [["ApiDownloaded", "/fonts/cousine.ttf?api"], ["Arimo", "/fonts/arimo.ttf?arimo"], ["UnlistedDownloadedFamily", "/fonts/candara.ttf?unlisted"], ["Cousine", "/fonts/cousine.ttf?cousine"]] as const) {
        try {
          const face = new FontFace(family, `url(${new URL(url, location.href).href})`);
          await face.load(); document.fonts.add(face);
          const measured = await waitFor(family);
          attempts.push({ family, url, status: face.status, check: document.fonts.check(`40px "${family}"`), measured });
          if (!api) api = measured;
        } catch (error) { attempts.push({ family, url, error: String(error) }); }
      }
      return { fallback, initial, dynamic, api, attempts, statuses: { initial: document.fonts.check('40px "InitialDownloaded"') } };
      } catch (error) { return { error: String(error), stage }; }
      };
      return (await driver!.evaluateJs(id, `(${fn.toString()})()`) as { result: { value: unknown } }).result.value;
    };
    const rtc = async (id: string) => ({
      result: await mainProbe(id, rtcProbe, { iceServers: localOnly ? [] : [{ urls: "stun:stun.cloudflare.com:3478" }], timeout: localOnly ? 1000 : 5000 }),
      dataChannel: await mainProbe(id, dataChannelProbe),
    });

    const profile = pm.create({
      name: "MAC-03 font profile", engine: "camoufox", startUrl: localUrl,
      fingerprint: { device: "macbook-air-13-m3", timezone: "Asia/Tokyo", privacy: policy(undefined, false, true) },
    });
    await mkdir(profile.dataDir, { recursive: true });
    const runMode = async (name: string, requested: any, screenshot?: string) => {
      setPolicy(profile.id, requested);
      const beforeRequests = { ...counters };
      const launch = await driver!.launch(profile.id);
      const fonts = await mainProbe(profile.id, fontProbe);
      const frames = await iframeProbe(profile.id);
      const cssLocal = await cssLocalProbe(profile.id);
      const webfonts = await webfontProbe(profile.id);
      const timezone = (await driver!.evaluateJs(profile.id, "Intl.DateTimeFormat().resolvedOptions().timeZone") as { result: { value: string } }).result.value;
      const rtcResult = await rtc(profile.id);
      const activePlan = resolvePrivacyLaunch(pm.get(profile.id)!, "camoufox");
      const mode = { name, requested, state: launch.privacyState?.state, engineIdentity: launch.privacyState?.engineIdentity, fontPreset: launch.privacyState?.fontPreset, fontRevision: activePlan.fontRevision, fontSeed: activePlan.fontSeed, timezone, fonts, iframeFonts: frames, cssLocal, webfonts, rtc: rtcResult.result, dataChannel: rtcResult.dataChannel, requests: { ...counters }, requestDelta: Object.fromEntries(Object.entries(counters).map(([key, value]) => [key, value - (beforeRequests[key] ?? 0)])) };
      report.modes.push(mode);
      if (screenshot) await driver!.screenshot(profile.id).then(value => writeFile(join(out, screenshot), Buffer.from(value.pngBase64, "base64")));
      await driver!.close(profile.id);
      return mode;
    };

    const assertWebfonts = (mode: any): void => {
      assert.ok(!mode.webfonts.error, mode.webfonts.error);
      assert.equal(mode.webfonts.attempts.length, 4);
      for (const attempt of mode.webfonts.attempts) {
        assert.equal(attempt.status, "loaded", attempt.error);
        assert.equal(attempt.check, true);
        assert.ok((mode.requestDelta[attempt.url] ?? 0) > 0, `missing request ${attempt.url}`);
        for (const metric of ["dom", "canvas"]) assert.ok(Math.abs(attempt.measured.last[metric] - mode.webfonts.fallback[metric]) > 0.1, `FontFace ${metric} did not render`);
      }
      for (const kind of ["initial", "dynamic", "api"]) {
        assert.ok(mode.webfonts[kind], `missing ${kind} measurement`);
        for (const metric of ["dom", "canvas"]) assert.ok(Math.abs(mode.webfonts[kind].last[metric] - mode.webfonts.fallback[metric]) > 0.1, `${kind} ${metric} did not render`);
      }
      for (const path of ["/fonts/cousine.ttf?initial", "/fonts/cousine.ttf?dynamic"]) assert.ok((mode.requestDelta[path] ?? 0) > 0, `missing request ${path}`);
    };
    await check("default font visibility preserves host sentinels and all three webfont paths work", async () => {
      const baseline = await runMode("baseline", policy(undefined, false, true), "mac03-baseline.png");
      assert.equal(baseline.fonts.worker ? workerEqual(baseline.fonts) : false, false);
      for (const name of ["PingFang SC", "Songti SC", "Heiti SC"]) assert.equal(present(baseline.fonts, name), true, `${name} should be a native control`);
      assertWebfonts(baseline);
      assert.equal(baseline.rtc.available, true);
    });

    const disabled = await (async () => {
      let captured: any;
      await check("macOS font preset hides host sentinels, keeps iframe/Worker consistent and loads URL fonts", async () => {
        captured = await runMode("fonts-disabled", policy("disabled"), "mac03-fonts.png");
        assertWebfonts(captured);
        assert.equal(hidden(captured.fonts), true);
        assert.equal(hidden(captured.iframeFonts), true);
        assert.equal(workerEqual(captured.fonts), true);
        assert.equal(workerEqual(captured.iframeFonts), true);
        for (const key of ["SimSun", "PingFang SC", "Songti SC", "Helvetica", "Menlo"]) assert.ok(Math.abs(captured.cssLocal[key].dom - captured.cssLocal.baseline.dom) <= 0.5, `${key} local() alias bypassed`);
        assert.equal(captured.webfonts.statuses.initial, true);
        assert.equal(captured.webfonts.attempts.length, 4);
        assert.ok(captured.webfonts.attempts.every((attempt: any) => attempt.status === "loaded" && attempt.check === true));
        assert.notEqual(captured.webfonts.initial.last.dom, captured.webfonts.fallback.dom);
        assert.notEqual(captured.webfonts.dynamic.last.dom, captured.webfonts.fallback.dom);
        assert.notEqual(captured.webfonts.api.last.dom, captured.webfonts.fallback.dom);
        assert.ok((captured.requests["/fonts/cousine.ttf?initial"] ?? 0) > 0);
        assert.ok((captured.requests["/fonts/cousine.ttf?dynamic"] ?? 0) > 0);
        assert.ok((captured.requests["/fonts/cousine.ttf?api"] ?? 0) > 0);
        assert.equal(captured.rtc.available, false);
        const prefs = await readFile(join(profile.dataDir, "prefs.js"), "utf8");
        assert.match(prefs, /font\.system\.whitelist", "Arimo,Cousine,Tinos,Noto Sans SC,Noto Sans TC,Noto Sans JP,Noto Sans KR,Noto Sans Symbols 2"/);
      });
      return captured;
    })();

    await check("font preset is independent of WebRTC real and stable across restart", async () => {
      const real = await runMode("fonts-real", policy("real"), "mac03-fonts-real.png");
      assertWebfonts(real);
      assert.equal(hidden(real.fonts), true);
      assert.equal(real.rtc.available, true);
      assert.equal(real.dataChannel.received, "multizen-preflight");
      const restarted = await runMode("fonts-restarted", policy("real"));
      assertWebfonts(restarted);
      assert.equal(hidden(restarted.fonts), true);
      assert.equal(measuresClose(restarted.fonts, disabled.fonts), true, "font measurements must stay stable across restart");
      assert.deepEqual(restarted.canvas ?? null, null);
      assert.equal(restarted.fontRevision, "camoufox-mac-v1");
      assert.equal(restarted.fontSeed, disabled.fontSeed);
      assert.equal(restarted.fontPreset, "camoufox-mac-v1:US");
    });

    await check("restoring engine default releases preset limits and keeps all webfont paths working", async () => {
      const restored = await runMode("restored", policy(undefined, false, true), "mac03-restored.png");
      assertWebfonts(restored);
      for (const name of ["PingFang SC", "Songti SC", "Heiti SC"]) assert.equal(present(restored.fonts, name), true, `${name} should return after restore`);
      assert.equal(restored.rtc.available, true);
      const prefs = await readFile(join(profile.dataDir, "prefs.js"), "utf8");
      const marker = JSON.parse(await readFile(join(profile.dataDir, "multizen-privacy-preferences.json"), "utf8"));
      // The default compatibility whitelist remains owned so it can be safely
      // replaced on the next launch. RTC and preset fallback prefs are released.
      assert.deepEqual(Object.keys(marker.originals), ["font.system.whitelist"]);
      assert.doesNotMatch(prefs, /font\.system\.whitelist", "Arimo,Cousine,Tinos,Noto Sans SC,Noto Sans TC,Noto Sans JP,Noto Sans KR,Noto Sans Symbols 2"/);
    });

    await check("macOS font preset works with a Windows persona", async () => {
      const win = pm.create({ name: "MAC-03 Windows persona", engine: "camoufox", startUrl: localUrl, fingerprint: { device: "windows-desktop-intel", timezone: "Asia/Tokyo", privacy: policy("disabled") } });
      const launch = await driver!.launch(win.id);
      const fonts = await mainProbe(win.id, fontProbe);
      report.modes.push({ name: "windows-persona", state: launch.privacyState?.state, engineIdentity: launch.privacyState?.engineIdentity, fonts });
      assert.equal(hidden(fonts), true);
      await driver!.close(win.id);
    });

    if (!localOnly && process.env.MAC03_PROXY === "1") {
      await check("proxy-region font resolution applies the macOS preset for a supported country", async () => {
        const proxyProfile = pm.create({ name: "MAC-03 proxy fonts", engine: "camoufox", startUrl: localUrl, proxy: { type: "socks5", host: "127.0.0.1", port: 10808 }, fingerprint: { privacy: { schemaVersion: 1, fonts: { mode: "region-preset", regionSource: "proxy", presetRevision: "camoufox-mac-v1" }, webrtc: "disabled" } } });
        const launch = await driver!.launch(proxyProfile.id);
        const fonts = await mainProbe(proxyProfile.id, fontProbe);
        report.modes.push({ name: "proxy-region", state: launch.privacyState?.state, fontPreset: launch.privacyState?.fontPreset, engineIdentity: launch.privacyState?.engineIdentity, fonts });
        assert.equal(hidden(fonts), true);
        assert.match(launch.privacyState?.fontPreset ?? "", /camoufox-mac-v1:(US|GB|SG|CN|TW|HK|JP|KR)$/);
        await driver!.close(proxyProfile.id);
      });
    } else {
      report.checks.push({ name: "proxy-region font resolution", status: "skipped", reason: "MAC03_PROXY is not 1" });
    }

    await check("a Windows preset revision is rejected on macOS while mac revision is accepted", async () => {
      const winRevision = { schemaVersion: 1, fonts: { mode: "region-preset", regionSource: "fixed", country: "US", presetRevision: "camoufox-win-v1" }, webrtc: "disabled" };
      assert.throws(() => resolvePrivacyLaunch({ ...profile, id: "mac03-win-revision", fingerprint: { ...profile.fingerprint, privacy: winRevision } } as Profile, "camoufox"), /PRIVACY_FONT_PRESET_UNSUPPORTED/);
      setPolicy(profile.id, policy("disabled"));
      const macPlan = resolvePrivacyLaunch(pm.get(profile.id)!, "camoufox");
      assert.equal(macPlan.fontRevision, "camoufox-mac-v1");
    });

    await check("a missing measured font file is rejected before launch", async () => {
      badKernel = join(out, "bad-font-kernel");
      execFileSync("cp", ["-cR", install, badKernel]);
      await rm(join(badKernel, "Camoufox.app/Contents/Resources/fonts/NotoSansSC-Regular.otf"));
      const badProfile = pm.create({ name: "MAC-03 bad font kernel", engine: "camoufox", fingerprint: { privacy: policy("disabled") } });
      const plan = resolvePrivacyLaunch(pm.get(badProfile.id)!, "camoufox");
      let failure: any;
      try { await verifyPrivacyKernel(join(badKernel, "Camoufox.app/Contents/MacOS/camoufox"), plan); } catch (error) { failure = { code: (error as { errorCode?: string }).errorCode, message: String(error) }; }
      assert.equal(failure?.code, "PRIVACY_KERNEL_UNVERIFIED");
    });
  } catch (error) {
    report.error = String(error);
    console.error(error);
    try { await writeFile(join(out, "mac03-report.json"), JSON.stringify(report, null, 2) + "\n"); } catch {}
    await driver?.closeAll().catch(() => {});
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (badKernel) await rm(badKernel, { recursive: true, force: true }).catch(() => {});
    app.exit(1);
    return;
  }
  await writeFile(join(out, "mac03-report.json"), JSON.stringify(report, null, 2) + "\n");
  await driver?.closeAll();
  await new Promise<void>(resolve => server.close(() => resolve()));
  if (badKernel) await rm(badKernel, { recursive: true, force: true }).catch(() => {});
  console.log(JSON.stringify({ out, checks: report.checks.length, modes: report.modes.length }));
  app.exit(report.checks.some(item => item.status === "fail") ? 1 : 0);
});
