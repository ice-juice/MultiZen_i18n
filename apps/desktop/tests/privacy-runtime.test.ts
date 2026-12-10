import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { browserPrivacyCapabilities, defaultBrowserPrivacyPolicy, type Profile } from "@multizen/types";
import { resolvePrivacyLaunch, camoufoxPrivacyInput, camoufoxPrivacyPrefs, camoufoxDefaultFontPrefs, camoufoxPrivacyEnvironment, verifyPrivacyKernel, verifyAppliedPrivacy, beginPrivacyApplication, completePrivacyApplication, failPrivacyApplication, getPrivacyApplication } from "../src/main/privacy/browserPrivacy";
import { prepareManagedPrivacyPreferences } from "../src/main/privacy/managedPreferences";

const profile = (privacy?: unknown) => ({ id: "privacy-runtime-test", fingerprint: { device: "windows-desktop-intel", privacy } }) as Profile;
const fixed = { schemaVersion: 1, fonts: { mode: "region-preset", regionSource: "fixed", country: "US", presetRevision: "camoufox-win-v1" }, webrtc: "disabled" };

describe("privacy capability boundaries", () => {
  it.each([
    ["win32", "arm64"], ["win32", "ia32"], ["win32", undefined],
    ["darwin", "x64"], ["linux", "x64"], [undefined, undefined],
  ])("keeps unverified %s/%s defaults and explicit requests distinct", (platform, arch) => {
    const host = { platform, arch };
    expect(defaultBrowserPrivacyPolicy("camoufox", host)).toBeUndefined();
    expect(browserPrivacyCapabilities("camoufox", host, "windows-desktop-intel")).toEqual({
      webrtc: { disabled: false, real: false, masked: false }, fonts: { regionPreset: false },
    });
    if (platform && arch) for (const webrtc of ["disabled", "real"] as const) {
      expect(() => resolvePrivacyLaunch(profile({ schemaVersion: 1, webrtc }), "camoufox", { hasProxy: false, platform, arch })).toThrow("PRIVACY_PLATFORM_UNSUPPORTED");
    }
  });
  it("registers macOS arm64 WebRTC and the macOS font preset for Mac and Windows personas", () => {
    const host = { platform: "darwin", arch: "arm64" };
    const macFixed = { ...fixed, fonts: { ...fixed.fonts, presetRevision: "camoufox-mac-v1" } };
    expect(defaultBrowserPrivacyPolicy("camoufox", host)).toEqual({ schemaVersion: 1, webrtc: "disabled" });
    expect(defaultBrowserPrivacyPolicy("cloakbrowser", host)).toBeUndefined();
    for (const device of ["macbook-air-13-m3", "windows-desktop-intel"]) {
      expect(browserPrivacyCapabilities("camoufox", host, device)).toEqual({
        webrtc: { disabled: true, real: true, masked: false }, fonts: { regionPreset: true, presetRevision: "camoufox-mac-v1" },
      });
      for (const webrtc of ["disabled", "real"] as const) {
        const explicit = { ...profile({ schemaVersion: 1, webrtc }), fingerprint: { device, privacy: { schemaVersion: 1, webrtc } } } as Profile;
        expect(resolvePrivacyLaunch(explicit, "camoufox", { hasProxy: false, ...host }).webrtc).toBe(webrtc);
      }
      const fontProfile = { ...profile(macFixed), fingerprint: { device, privacy: macFixed } } as Profile;
      const plan = resolvePrivacyLaunch(fontProfile, "camoufox", { hasProxy: false, ...host });
      expect(plan.fontRevision).toBe("camoufox-mac-v1");
      expect(plan.fonts).toHaveLength(8);
      expect(plan.fontSentinels).toEqual(["PingFang SC", "Songti SC", "Heiti SC"]);
    }
    expect(() => resolvePrivacyLaunch(profile(fixed), "camoufox", { hasProxy: false, ...host })).toThrow("PRIVACY_FONT_PRESET_UNSUPPORTED");
    expect(() => resolvePrivacyLaunch(profile({ schemaVersion: 1, webrtc: "masked" }), "camoufox", { hasProxy: false, ...host })).toThrow("PRIVACY_WEBRTC_MASK_UNVERIFIED");
  });
  it("allows Windows x64 WebRTC for a Mac persona while keeping its font preset unavailable", () => {
    const host = { platform: "win32", arch: "x64" };
    expect(defaultBrowserPrivacyPolicy("camoufox", host)).toEqual({ schemaVersion: 1, webrtc: "disabled" });
    expect(defaultBrowserPrivacyPolicy("cloakbrowser", host)).toBeUndefined();
    expect(browserPrivacyCapabilities("camoufox", host, "macbook-air-13-m3")).toEqual({
      webrtc: { disabled: true, real: true, masked: false }, fonts: { regionPreset: false, presetRevision: "camoufox-win-v1" },
    });
    const mac = { ...profile({ schemaVersion: 1, webrtc: "real" }), fingerprint: { device: "macbook-air-13-m3", privacy: { schemaVersion: 1, webrtc: "real" } } } as Profile;
    expect(resolvePrivacyLaunch(mac, "camoufox", { hasProxy: false, ...host }).webrtc).toBe("real");
    expect(() => resolvePrivacyLaunch({ ...mac, fingerprint: { ...mac.fingerprint, privacy: fixed } }, "camoufox", { hasProxy: false, ...host })).toThrow("PRIVACY_FONT_PRESET_UNSUPPORTED");
  });
  it("preserves legacy and rejects masked requests on both engines", () => {
    expect(resolvePrivacyLaunch(profile(), "cloakbrowser").requested).toBeUndefined();
    for (const engine of ["cloakbrowser", "camoufox"] as const) expect(() => resolvePrivacyLaunch(profile({ schemaVersion: 1, webrtc: "masked" }), engine)).toThrow("PRIVACY_WEBRTC_MASK_UNVERIFIED");
  });
  it("does not pretend Chromium parameters implement explicit modes", () => {
    for (const webrtc of ["disabled", "real"]) expect(() => resolvePrivacyLaunch(profile({ schemaVersion: 1, webrtc }), "cloakbrowser")).toThrow("PRIVACY_ENGINE_UNSUPPORTED");
    expect(() => resolvePrivacyLaunch(profile(fixed), "cloakbrowser")).toThrow("PRIVACY_ENGINE_UNSUPPORTED");
  });
  it("rejects a preset revision measured on another host", () => {
    const macHost = { platform: "darwin", arch: "arm64" };
    const winHost = { platform: "win32", arch: "x64" };
    const macFixed = { ...fixed, fonts: { ...fixed.fonts, presetRevision: "camoufox-mac-v1" } };
    expect(() => resolvePrivacyLaunch(profile(fixed), "camoufox", { hasProxy: false, ...macHost })).toThrow("PRIVACY_FONT_PRESET_UNSUPPORTED");
    expect(() => resolvePrivacyLaunch(profile(macFixed), "camoufox", { hasProxy: false, ...winHost })).toThrow("PRIVACY_FONT_PRESET_UNSUPPORTED");
  });
  it("requires a compatible platform, persona, and actual country for automatic fonts", () => {
    expect(() => resolvePrivacyLaunch(profile(fixed), "camoufox", { hasProxy: false, platform: "linux", arch: "x64" })).toThrow("PRIVACY_PLATFORM_UNSUPPORTED");
    const input = profile({ ...fixed, fonts: { mode: "region-preset", regionSource: "proxy", presetRevision: "camoufox-win-v1" } });
    expect(() => resolvePrivacyLaunch(input, "camoufox", { hasProxy: false, country: "US", platform: "win32", arch: "x64" })).toThrow("PRIVACY_GEO_REQUIRED");
    expect(() => resolvePrivacyLaunch(input, "camoufox", { hasProxy: true, platform: "win32", arch: "x64" })).toThrow("PRIVACY_GEO_REQUIRED");
    expect(() => resolvePrivacyLaunch(input, "camoufox", { hasProxy: true, country: "XX", platform: "win32", arch: "x64" })).toThrow("PRIVACY_FONT_PRESET_UNSUPPORTED");
  });
  it("maps only bundled system fonts without retaining the webfont-blocking native list", () => {
    const plan = resolvePrivacyLaunch(profile(fixed), "camoufox", { hasProxy: false, platform: "win32", arch: "x64" });
    expect(plan.fonts).toHaveLength(8);
    expect(plan.fonts).not.toContain("Microsoft YaHei");
    expect(camoufoxPrivacyInput(plan)).toMatchObject({ block_webrtc: true });
    expect(camoufoxPrivacyPrefs(plan)).toMatchObject({ "gfx.bundled-fonts.activate": 1, "font.name.serif.x-western": "Tinos", "media.peerconnection.enabled": false });
    const result = camoufoxPrivacyEnvironment({ CAMOU_CONFIG_1: '{"fonts":["SimSun"],"timezone":"Asia/Tokyo"}', KEEP: "same" }, plan)!;
    const native = JSON.parse(result.CAMOU_CONFIG_1!);
    expect(native.fonts).toBeUndefined();
    expect(native.timezone).toBe("Asia/Tokyo");
    expect(native["fonts:spacing_seed"]).toBe(plan.fontSeed);
    expect(result.KEEP).toBe("same");
    expect(camoufoxPrivacyPrefs(plan)["font.system.whitelist"]).toContain("Noto Sans SC");
  });
  it("preserves all other fingerprint fields across multi-chunk environment encoding", () => {
    const plan = resolvePrivacyLaunch(profile(fixed), "camoufox", { hasProxy: false, platform: "win32", arch: "x64" });
    const config: Record<string, unknown> = { fonts: ["SimSun"], timezone: "Asia/Tokyo", "screen.width": 1920, "screen.height": 1080 };
    for (let index = 0; index < 220; index++) config[`fingerprint.field.${index}`] = "x".repeat(30);
    const encoded = JSON.stringify(config), env: Record<string, string> = { KEEP: "same" };
    for (let index = 0; index < encoded.length; index += 2047) env[`CAMOU_CONFIG_${Math.floor(index / 2047) + 1}`] = encoded.slice(index, index + 2047);
    const result = camoufoxPrivacyEnvironment(env, plan)!;
    const chunks = Object.entries(result).filter(([key]) => /^CAMOU_CONFIG_\d+$/.test(key)).sort(([a], [b]) => Number(a.slice(13)) - Number(b.slice(13)));
    expect(chunks.map(([key]) => key)).toEqual(chunks.map((_, index) => `CAMOU_CONFIG_${index + 1}`));
    const parsed = JSON.parse(chunks.map(([, value]) => value).join(""));
    expect(parsed.fonts).toBeUndefined();
    expect(parsed.timezone).toBe("Asia/Tokyo");
    expect(parsed["screen.width"]).toBe(1920);
    expect(parsed["fingerprint.field.219"]).toBe("x".repeat(30));
    expect(parsed["fonts:spacing_seed"]).toBe(plan.fontSeed);
    expect(result.KEEP).toBe("same");
  });
  it("fails closed on missing kernel files without starting a browser", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mz-privacy-invalid-"));
    const plan = resolvePrivacyLaunch(profile(fixed), "camoufox", { hasProxy: false, platform: "win32", arch: "x64" });
    await expect(verifyPrivacyKernel(join(dir, "camoufox.exe"), plan)).rejects.toThrow("PRIVACY_KERNEL_UNVERIFIED");
    const mac = resolvePrivacyLaunch(profile({ schemaVersion: 1, webrtc: "disabled" }), "camoufox", { hasProxy: false, platform: "darwin", arch: "arm64" });
    await expect(verifyPrivacyKernel(join(dir, "camoufox"), mac)).rejects.toThrow("PRIVACY_KERNEL_UNVERIFIED");
    await expect(verifyPrivacyKernel(join(dir, "camoufox.exe"), mac)).rejects.toThrow("PRIVACY_KERNEL_UNVERIFIED");
    const macFixed = { ...fixed, fonts: { ...fixed.fonts, presetRevision: "camoufox-mac-v1" } };
    const macFonts = resolvePrivacyLaunch(profile(macFixed), "camoufox", { hasProxy: false, platform: "darwin", arch: "arm64" });
    await expect(verifyPrivacyKernel(join(dir, "camoufox"), macFonts)).rejects.toThrow("PRIVACY_KERNEL_UNVERIFIED");
  });
  it("does not make the WebRTC manifest depend on font resources or Windows font sentinels", async () => {
    const plan = resolvePrivacyLaunch(profile({ schemaVersion: 1, webrtc: "disabled" }), "camoufox", { hasProxy: false, platform: "darwin", arch: "arm64" });
    expect(plan.fonts).toBeUndefined();
    expect(camoufoxPrivacyPrefs(plan)).toEqual({ "media.peerconnection.enabled": false });
    await expect(verifyAppliedPrivacy({ evaluate: async () => ({ rtc: false, unexpectedFonts: ["SimSun"] }) }, plan)).resolves.toBeUndefined();
  });
  it.each([undefined, { schemaVersion: 1 }, { schemaVersion: 1, fonts: { mode: "engine-default" } }])("keeps the default native font visibility while allowing arbitrary webfont names %#", privacy => {
    const plan = resolvePrivacyLaunch(profile(privacy), "camoufox", { hasProxy: false, platform: "win32", arch: "x64" });
    const env = { CAMOU_CONFIG_2: 'un"],"fonts:spacing_seed":17,"locale:language":"ja"}', CAMOU_CONFIG_1: '{"fonts":["Arial","SimS', KEEP: "unchanged" };
    expect(camoufoxDefaultFontPrefs(env, plan)).toEqual({ "font.system.whitelist": "Arial,SimSun" });
    const normalized = camoufoxPrivacyEnvironment(env, plan)!;
    expect(JSON.parse(normalized.CAMOU_CONFIG_1!)).toEqual({ "fonts:spacing_seed": 17, "locale:language": "ja" });
    expect(normalized.KEEP).toBe("unchanged");
    expect(env.CAMOU_CONFIG_2).toContain('"fonts:spacing_seed":17');
    expect(plan.requested).toEqual(privacy);
  });
  it.each([undefined, { schemaVersion: 1 }, { schemaVersion: 1, fonts: { mode: "engine-default" }, webrtc: "disabled" }])("normalizes macOS arm64 default fonts without changing the request or its identity %#", privacy => {
    const plan = resolvePrivacyLaunch(profile(privacy), "camoufox", { hasProxy: false, platform: "darwin", arch: "arm64" });
    const original = { fonts: ["PingFang SC", "Helvetica", "Menlo"], "fonts:spacing_seed": 37, timezone: "Asia/Tokyo", "navigator.platform": "MacIntel" };
    const encoded = JSON.stringify(original);
    const env = { CAMOU_CONFIG_2: encoded.slice(28), CAMOU_CONFIG_1: encoded.slice(0, 28), KEEP: "same" };
    expect(camoufoxDefaultFontPrefs(env, plan)).toEqual({ "font.system.whitelist": "PingFang SC,Helvetica,Menlo" });
    expect(JSON.parse(camoufoxPrivacyEnvironment(env, plan)!.CAMOU_CONFIG_1!)).toEqual({ ...original, fonts: undefined });
    expect(env.CAMOU_CONFIG_1 + env.CAMOU_CONFIG_2).toBe(encoded);
    expect(plan.requested).toEqual(privacy);
    expect(plan.fonts).toBeUndefined();
  });
  it("keeps default normalization scoped to the verified host and rejects malformed native lists", () => {
    const mac = resolvePrivacyLaunch(profile(), "camoufox", { hasProxy: false, platform: "darwin", arch: "x64" });
    const env = { CAMOU_CONFIG_1: '{"fonts":["Arial"]}' };
    expect(camoufoxDefaultFontPrefs(env, mac)).toEqual({});
    expect(camoufoxPrivacyEnvironment(env, mac)).toBe(env);
    const win = resolvePrivacyLaunch(profile(), "camoufox", { hasProxy: false, platform: "win32", arch: "x64" });
    expect(camoufoxDefaultFontPrefs(undefined, win)).toEqual({});
    expect(camoufoxPrivacyEnvironment(undefined, win)).toBeUndefined();
    expect(() => camoufoxPrivacyEnvironment(undefined, resolvePrivacyLaunch(profile(fixed), "camoufox", { hasProxy: false, platform: "win32", arch: "x64" }))).toThrow("PRIVACY_KERNEL_UNVERIFIED");
    for (const fonts of [["Arial,Unlisted"], [42], "Arial", null]) {
      expect(() => camoufoxDefaultFontPrefs({ CAMOU_CONFIG_1: JSON.stringify({ fonts }) }, win)).toThrow("PRIVACY_KERNEL_UNVERIFIED");
    }
    expect(camoufoxDefaultFontPrefs({ CAMOU_CONFIG_1: '{}' }, win)).toEqual({});
    expect(camoufoxDefaultFontPrefs(env, resolvePrivacyLaunch(profile(fixed), "camoufox", { hasProxy: false, platform: "win32", arch: "x64" }))).toEqual({});
  });
  it("rejects a browser that ignored the requested runtime policy", async () => {
    const plan = resolvePrivacyLaunch(profile(fixed), "camoufox", { hasProxy: false, platform: "win32", arch: "x64" });
    await expect(verifyAppliedPrivacy({ evaluate: async () => ({ rtc: true, unexpectedFonts: [] }) }, plan)).rejects.toThrow("PRIVACY_APPLY_FAILED");
    await expect(verifyAppliedPrivacy({ evaluate: async () => ({ rtc: false, unexpectedFonts: ["SimSun"] }) }, plan)).rejects.toThrow("PRIVACY_APPLY_FAILED");
    await expect(verifyAppliedPrivacy({ evaluate: async () => ({ rtc: false, unexpectedFonts: [] }) }, plan)).resolves.toBeUndefined();
  });
  it("keeps requested, applied, stopped, and failed states distinct", () => {
    const p = profile(fixed), plan = resolvePrivacyLaunch(p, "camoufox", { hasProxy: false, platform: "win32", arch: "x64" });
    beginPrivacyApplication(p, "camoufox", "route-a");
    expect(getPrivacyApplication(p.id, true)?.effective).toBeUndefined();
    completePrivacyApplication(p.id, plan, "measured-identity");
    expect(getPrivacyApplication(p.id, true)).toMatchObject({ state: "applied", effective: fixed, routeFingerprint: "route-a" });
    expect(getPrivacyApplication(p.id, false)).toMatchObject({ state: "inactive", effective: undefined });
    failPrivacyApplication(p.id, { errorCode: "PRIVACY_ROUTE_CHANGED" });
    expect(getPrivacyApplication(p.id, true)).toMatchObject({ state: "failed", reasonCode: "PRIVACY_ROUTE_CHANGED" });
  });
});

it("restores only owned Firefox prefs when switching to engine defaults, then releases ownership", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mz-privacy-prefs-")), file = join(dir, "prefs.js");
  await writeFile(file, 'user_pref("font.name.serif.x-western", "Original Serif");\nuser_pref("unrelated", 42);\n');
  await prepareManagedPrivacyPreferences(dir, { "font.name.serif.x-western": "Tinos", "media.peerconnection.ice.proxy_only": false });
  await writeFile(file, 'user_pref("font.name.serif.x-western", "Tinos");\nuser_pref("unrelated", 43);\nuser_pref("media.peerconnection.ice.proxy_only", false);\n');
  await prepareManagedPrivacyPreferences(dir, {});
  expect(await readFile(file, "utf8")).toContain('"Original Serif"');
  expect(await readFile(file, "utf8")).toContain('"unrelated", 43');
  expect(await readFile(file, "utf8")).not.toContain("proxy_only");
  await writeFile(file, 'user_pref("font.name.serif.x-western", "User Edit");\n');
  await prepareManagedPrivacyPreferences(dir, {});
  expect(await readFile(file, "utf8")).toContain('"User Edit"');
});

it("rejects forged preference ownership before modifying prefs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mz-privacy-prefs-invalid-")), file = join(dir, "prefs.js");
  await writeFile(file, "// untouched");
  await writeFile(join(dir, "multizen-privacy-preferences.json"), JSON.stringify({ schemaVersion: 1, originals: { unrelated: [] } }));
  await expect(prepareManagedPrivacyPreferences(dir, {})).rejects.toThrow("PRIVACY_INVALID");
  expect(await readFile(file, "utf8")).toBe("// untouched");
  await writeFile(join(dir, "multizen-privacy-preferences.json"), JSON.stringify({ schemaVersion: 1, originals: { "media.peerconnection.enabled": ['user_pref("media.peerconnection.enabled", true); user_pref("unrelated", false);'] } }));
  await expect(prepareManagedPrivacyPreferences(dir, {})).rejects.toThrow("PRIVACY_INVALID");
  expect(await readFile(file, "utf8")).toBe("// untouched");
});
