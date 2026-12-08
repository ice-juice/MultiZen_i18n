import { app } from "electron";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProfileManager } from "../../packages/profile-manager/src/ProfileManager";
import { FirefoxBrowserDriver } from "../../apps/desktop/src/main/FirefoxBrowserDriver";
import { camoufoxConfigForProfile } from "../../apps/desktop/src/main/firefoxFingerprint";
import { resolvePrivacyLaunch, verifyPrivacyKernel } from "../../apps/desktop/src/main/privacy/browserPrivacy";
import { rtcProbe, dataChannelProbe } from "./probes.mjs";
import type { Profile } from "@multizen/types";

const out = process.env.MAC02_OUT!;
const install = process.env.CAMOUFOX_INSTALL_DIR!;
app.setPath("userData", join(out, "electron"));
const report: Record<string, any> = {
  schemaVersion: 1,
  task: "MAC-02 native macOS WebRTC disabled/real",
  at: new Date().toISOString(),
  scope: "macOS arm64 native host, actual Camoufox 152.0.4-beta.30, product FirefoxBrowserDriver, direct and SOCKS product proxy paths; no public STUN/TURN or cross-device media certification",
  candidate: {
    commit: (() => { try { return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch { return null; } })(),
    branch: (() => { try { return execFileSync("git", ["branch", "--show-current"], { encoding: "utf8" }).trim(); } catch { return null; } })(),
    worktreeStatus: (() => { try { return execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim(); } catch { return null; } })(),
  },
  environment: {
    os: execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim(),
    build: execFileSync("sw_vers", ["-buildVersion"], { encoding: "utf8" }).trim(),
    arch: process.arch,
    platform: process.platform,
    rosetta: (() => { try { return execFileSync("sysctl", ["-n", "sysctl.proc_translated"], { encoding: "utf8" }).trim(); } catch { return null; } })(),
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
  },
  checks: [],
  modes: [],
  failures: [],
  limitations: [],
};
const policy = (webrtc?: "disabled" | "real" | "masked", legacy = false) => legacy ? { schemaVersion: 1 } : { schemaVersion: 1, webrtc };
const check = async (name: string, fn: () => Promise<void> | void) => {
  try { await fn(); report.checks.push({ name, status: "pass" }); console.log("PASS " + name); }
  catch (error) { report.checks.push({ name, status: "fail", error: String(error) }); throw error; }
};
const summary = (rtc: any) => ({
  available: rtc?.available,
  candidateCount: rtc?.candidates?.length ?? 0,
  protocols: [...new Set((rtc?.candidates ?? []).map((candidate: any) => `${candidate.protocol ?? "end"}/${candidate.type ?? "-"}`))],
  sdp: Boolean(rtc?.localSdp),
  stats: rtc?.stats?.length ?? 0,
  error: rtc?.error,
});
const channel = (data: any) => ({ available: data?.available, connected: data?.connected, received: data?.received, states: data?.states, errors: data?.errors });
const refused = async (operation: Promise<unknown>, code: string) => {
  let failure: any;
  try { await operation; } catch (error) { failure = { message: String(error), errorCode: (error as { errorCode?: string }).errorCode }; }
  assert.equal(failure?.errorCode, code);
  return failure;
};

app.whenReady().then(async () => {
  const web = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html;charset=utf-8" });
    response.end('<!doctype html><meta charset="utf-8"><title>MAC-02 WebRTC</title><p>WebRTC mode fixture</p>');
  });
  await new Promise<void>(resolve => web.listen(0, "127.0.0.1", resolve));
  const localUrl = `http://127.0.0.1:${(web.address() as { port: number }).port}/`;
  let driver: FirefoxBrowserDriver | undefined;
  let badKernel: string | undefined;
  try {
    await mkdir(out, { recursive: true });
    const root = join(out, "profiles-db");
    const pm = new ProfileManager({ dbPath: join(root, "profiles.db"), profilesRoot: join(root, "profiles") });
    driver = new FirefoxBrowserDriver({ profileManager: pm, browserDataDir: (profile: Profile) => profile.dataDir, buildFingerprintConfig: camoufoxConfigForProfile });
    const setPolicy = (id: string, requested: any) => {
      const current = pm.get(id)!;
      return pm.update(id, { fingerprint: { ...current.fingerprint, privacy: requested } });
    };
    const mainProbe = async (id: string, fn: Function, value?: unknown): Promise<any> => {
      const expression = `(async()=>{const key='mac02-result-'+Math.random().toString(16).slice(2);const script=document.createElement('script');script.textContent=${JSON.stringify(`(async()=>{let result;try{result=await (${fn.toString()})(${JSON.stringify(value) ?? "undefined"})}catch(e){result={probeError:String(e)}}const pre=document.createElement('pre');pre.id=KEY;pre.hidden=true;pre.textContent=JSON.stringify(result);document.body.append(pre)})();`)}.replace('KEY',JSON.stringify(key));document.body.append(script);for(let i=0;i<400;i++){const el=document.getElementById(key);if(el){const result=JSON.parse(el.textContent);el.remove();script.remove();return result}await new Promise(r=>setTimeout(r,50))}throw Error('Probe timeout')})()`;
      return (await driver!.evaluateJs(id, expression) as { result: { value: unknown } }).result.value;
    };
    const profile = pm.create({
      name: "MAC-02 WebRTC", engine: "camoufox", startUrl: localUrl,
      fingerprint: { device: "macbook-air-13-m3", privacy: policy(undefined, true) },
    });
    await mkdir(profile.dataDir, { recursive: true });

    const runMode = async (name: string, requested: any, expectApi: boolean, expectChannel: boolean) => {
      setPolicy(profile.id, requested);
      const launch = await driver!.launch(profile.id);
      const rtc = await mainProbe(profile.id, rtcProbe, { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }], timeout: 7000 });
      const data = await mainProbe(profile.id, dataChannelProbe);
      report.modes.push({
        name, requested, state: launch.privacyState?.state, effective: launch.privacyState?.effective,
        engineIdentity: launch.privacyState?.engineIdentity, rtc: summary(rtc), dataChannel: channel(data),
        url: await (driver!.evaluateJs(profile.id, "location.href") as { result: { value: string } }).then(value => value.result.value).catch(() => null),
      });
      assert.equal(rtc.available, expectApi, `${name}: WebRTC API`);
      if (expectApi) {
        assert.ok(rtc.candidates.length > 0, `${name}: candidates`);
        assert.ok(rtc.localSdp, `${name}: SDP`);
      } else {
        assert.equal(rtc.candidates.length, 0, `${name}: no candidates`);
        assert.equal(rtc.localSdp, undefined, `${name}: no SDP`);
      }
      if (expectChannel) {
        assert.equal(data.received, "multizen-preflight", `${name}: DataChannel`);
        assert.deepEqual(data.states, ["connected", "connected"]);
      } else {
        assert.equal(data.available, false, `${name}: DataChannel unavailable`);
      }
      await driver!.close(profile.id);
    };

    await check("default → disabled → real → disabled → restore on one profile", async () => {
      await runMode("default", policy(undefined, true), true, true);
      await runMode("disabled", policy("disabled"), false, false);
      await runMode("real", policy("real"), true, true);
      await runMode("disabled-again", policy("disabled"), false, false);
      await runMode("restored", policy(undefined, true), true, true);
      const identities = report.modes.filter(mode => mode.requested.webrtc).map(mode => mode.engineIdentity);
      assert.ok(identities.length >= 2 && identities.every(identity => identity === identities[0]), "WebRTC modes use one stable kernel identity");
      const prefs = await readFile(join(profile.dataDir, "prefs.js"), "utf8");
      // Camoufox's launcher may keep its own broad font.system.whitelist; that
      // is not this policy. Only the application-owned WebRTC prefs must be
      // released on restore.
      assert.doesNotMatch(prefs, /user_pref\("media\.peerconnection\./);
      const marker = JSON.parse(await readFile(join(profile.dataDir, "multizen-privacy-preferences.json"), "utf8"));
      assert.deepEqual(marker.originals, {});
    });

    await check("an existing explicit disabled profile now applies WebRTC disabled instead of being blocked", async () => {
      const legacy = pm.create({ name: "MAC-02 existing disabled", engine: "camoufox", startUrl: localUrl, fingerprint: { privacy: policy("disabled") } });
      const launch = await driver!.launch(legacy.id);
      const rtc = await mainProbe(legacy.id, rtcProbe, { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }], timeout: 5000 });
      report.modes.push({ name: "existing-disabled", state: launch.privacyState?.state, engineIdentity: launch.privacyState?.engineIdentity, rtc: summary(rtc) });
      assert.equal(rtc.available, false);
      assert.deepEqual(pm.get(legacy.id)!.fingerprint.privacy, policy("disabled"));
      await driver!.close(legacy.id);
    });

    await check("real WebRTC works with a Windows persona while macOS font presets stay unavailable", async () => {
      const win = pm.create({ name: "MAC-02 Windows persona", engine: "camoufox", startUrl: localUrl, fingerprint: { device: "windows-desktop-intel", privacy: policy("real") } });
      const launch = await driver!.launch(win.id);
      const rtc = await mainProbe(win.id, rtcProbe, { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }], timeout: 7000 });
      const data = await mainProbe(win.id, dataChannelProbe);
      report.modes.push({ name: "windows-persona-real", requested: policy("real"), state: launch.privacyState?.state, engineIdentity: launch.privacyState?.engineIdentity, rtc: summary(rtc), dataChannel: channel(data) });
      assert.equal(rtc.available, true);
      assert.equal(data.received, "multizen-preflight");
      await driver!.close(win.id);
      const fixed = { schemaVersion: 1, fonts: { mode: "region-preset", regionSource: "fixed", country: "US", presetRevision: "camoufox-win-v1" }, webrtc: "real" };
      assert.throws(() => resolvePrivacyLaunch({ ...win, fingerprint: { ...win.fingerprint, privacy: fixed } } as Profile, "camoufox"), /PRIVACY_PLATFORM_UNSUPPORTED/);
    });

    await check("corrupt, masked, unsupported-platform and proxy-change paths fail closed", async () => {
      const corrupt = { ...profile, id: "mac02-corrupt", fingerprint: { ...profile.fingerprint, privacy: { schemaVersion: 99 } } } as Profile;
      assert.throws(() => resolvePrivacyLaunch(corrupt, "camoufox"), /PRIVACY_INVALID/);
      const maskedProfile = pm.create({ name: "MAC-02 masked", engine: "camoufox", startUrl: localUrl, fingerprint: { privacy: { schemaVersion: 1, webrtc: "masked" } } });
      await refused(driver!.launch(maskedProfile.id), "PRIVACY_WEBRTC_MASK_UNVERIFIED");
      assert.deepEqual(pm.get(maskedProfile.id)!.fingerprint.privacy, { schemaVersion: 1, webrtc: "masked" });
      const macX64 = { ...profile, id: "mac02-x64", fingerprint: { ...profile.fingerprint, privacy: policy("disabled") } } as Profile;
      assert.throws(() => resolvePrivacyLaunch(macX64, "camoufox", { hasProxy: false, platform: "darwin", arch: "x64" }), /PRIVACY_PLATFORM_UNSUPPORTED/);

      const networkA = { hops: [{ type: "socks5", host: "127.0.0.1", port: 10808 }], bridge: { url: "socks5://127.0.0.1:1" }, summary: { fingerprint: "route-a" } };
      const networkB = { ...networkA, summary: { fingerprint: "route-b" } };
      let calls = 0;
      const service = { current: () => (calls++ === 0 ? networkA : networkB) };
      const routeDriver = new FirefoxBrowserDriver({ profileManager: pm, browserDataDir: (value: Profile) => value.dataDir, buildFingerprintConfig: camoufoxConfigForProfile, networkService: service as never });
      const routeProfile = pm.create({ name: "MAC-02 route change", engine: "camoufox", fingerprint: { privacy: policy("disabled") } });
      await refused(routeDriver.launch(routeProfile.id), "PRIVACY_ROUTE_CHANGED");
      await routeDriver.closeAll();
    });

    await check("a modified macOS kernel is rejected before launch", async () => {
      badKernel = join(out, "bad-kernel");
      execFileSync("cp", ["-cR", install, badKernel]);
      await writeFile(join(badKernel, "Camoufox.app/Contents/Resources/camoufox.cfg"), "\nmodified-by-mac02", { flag: "a" });
      const bad = pm.create({ name: "MAC-02 bad kernel", engine: "camoufox", fingerprint: { privacy: policy("disabled") } });
      const badPlan = resolvePrivacyLaunch(pm.get(bad.id)!, "camoufox");
      await refused(verifyPrivacyKernel(join(badKernel, "Camoufox.app/Contents/MacOS/camoufox"), badPlan), "PRIVACY_KERNEL_UNVERIFIED");
      assert.deepEqual(pm.get(bad.id)!.fingerprint.privacy, policy("disabled"));
    });

    if (process.env.MAC02_PROXY === "1") {
      const proxyProfile = pm.create({ name: "MAC-02 proxy", engine: "camoufox", startUrl: "https://example.com/", proxy: { type: "socks5", host: "127.0.0.1", port: 10808 }, fingerprint: { privacy: policy("disabled") } });
      try {
        const disabledLaunch = await driver!.launch(proxyProfile.id);
        const disabledUrl = (await driver!.evaluateJs(proxyProfile.id, "location.href") as { result: { value: string } }).result.value;
        const disabledRtc = await mainProbe(proxyProfile.id, rtcProbe, { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }], timeout: 5000 });
        report.modes.push({ name: "proxy-disabled", state: disabledLaunch.privacyState?.state, engineIdentity: disabledLaunch.privacyState?.engineIdentity, url: disabledUrl, rtc: summary(disabledRtc) });
        assert.equal(disabledRtc.available, false);
        await driver!.close(proxyProfile.id);
        setPolicy(proxyProfile.id, policy("real"));
        const realLaunch = await driver!.launch(proxyProfile.id);
        const realUrl = (await driver!.evaluateJs(proxyProfile.id, "location.href") as { result: { value: string } }).result.value;
        const realRtc = await mainProbe(proxyProfile.id, rtcProbe, { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }], timeout: 5000 });
        const realData = await mainProbe(proxyProfile.id, dataChannelProbe);
        report.modes.push({ name: "proxy-real", state: realLaunch.privacyState?.state, engineIdentity: realLaunch.privacyState?.engineIdentity, url: realUrl, rtc: summary(realRtc), dataChannel: channel(realData) });
        assert.equal(realRtc.available, true);
        assert.ok(realRtc.candidates.length > 0);
        report.checks.push({ name: "product proxy: disabled blocks WebRTC; real exposes host-path candidates and its measured same-page DataChannel result", status: "pass" });
      } finally {
        await driver!.closeAll();
      }
    } else {
      report.checks.push({ name: "product proxy path", status: "skipped", reason: "MAC02_PROXY is not 1" });
    }
  } catch (error) {
    report.error = String(error);
    console.error(error);
    try { await writeFile(join(out, "mac02-report.json"), JSON.stringify(report, null, 2) + "\n"); } catch {}
    await driver?.closeAll().catch(() => {});
    await new Promise<void>(resolve => web.close(() => resolve()));
    if (badKernel) await rm(badKernel, { recursive: true, force: true }).catch(() => {});
    app.exit(1);
    return;
  }
  await writeFile(join(out, "mac02-report.json"), JSON.stringify(report, null, 2) + "\n");
  await driver?.closeAll();
  await new Promise<void>(resolve => web.close(() => resolve()));
  if (badKernel) await rm(badKernel, { recursive: true, force: true }).catch(() => {});
  console.log(JSON.stringify({ out, checks: report.checks.length, modes: report.modes.length }));
  app.exit(report.checks.some(item => item.status === "fail") ? 1 : 0);
});
