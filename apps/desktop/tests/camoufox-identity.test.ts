import { describe, expect, it } from "vitest";
import { generateFingerprint, reconcileFingerprint } from "@multizen/profile-manager";
import { camoufoxConfigForProfile, camoufoxNoiseSeed } from "../src/main/firefoxFingerprint";
import { applyCamoufoxPersonaGroups, decodeCamoufoxConfig, describeCamoufoxIdentityKernel, encodeCamoufoxConfig, verifyCamoufoxIdentity } from "../src/main/camoufoxIdentity";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineFingerprintSnapshot, Profile } from "@multizen/types";

const persona = () => reconcileFingerprint(generateFingerprint("unit-camoufox"), { device: "windows-laptop-intel", localeId: "en-US", screen: { width: 1280, height: 720 } });

describe("Camoufox identity boundaries", () => {
  it("binds the Mac package's actual MacOS/XUL and separate Resources tree", async () => {
    const root = await mkdtemp(join(tmpdir(), "camoufox-mac-layout-"));
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      const executable = join(root, "Camoufox.app", "Contents", "MacOS", "camoufox");
      const resources = join(root, "Camoufox.app", "Contents", "Resources");
      const library = join(root, "Camoufox.app", "Contents", "MacOS", "XUL");
      await mkdir(join(resources, "fonts"), { recursive: true });
      await mkdir(join(root, "Camoufox.app", "Contents", "MacOS"), { recursive: true });
      await writeFile(executable, "synthetic executable, never launched");
      await writeFile(library, "synthetic native implementation");
      await writeFile(join(resources, "application.ini"), "[App]\nVersion=152.0.4\n");
      await writeFile(join(resources, "properties.json"), "[]");
      await writeFile(join(resources, "fonts", "sample.ttf"), "synthetic font");
      Object.defineProperty(process, "platform", { value: "darwin" });
      const before = await describeCamoufoxIdentityKernel(executable);
      expect(before.resourceRoot).toBe(resources);
      await writeFile(library, "changed synthetic native implementation");
      expect((await describeCamoufoxIdentityKernel(executable)).identity).not.toBe(before.identity);
    } finally {
      Object.defineProperty(process, "platform", platform);
      await rm(root, { recursive: true, force: true });
    }
  });
  it("uses independent stable native noise streams and no raw screen-only override", () => {
    const profile = { id: "profile-a", fingerprint: persona() } as Profile;
    const a = camoufoxConfigForProfile(profile), b = camoufoxConfigForProfile(profile);
    expect(a).toEqual(b);
    expect(a.viewport).toBeNull();
    expect(a.config).not.toHaveProperty("screen.width");
    expect(new Set(["canvas", "audio", "fonts"].map(surface => camoufoxNoiseSeed("same", surface))).size).toBe(3);
    expect(camoufoxNoiseSeed("first", "canvas")).not.toBe(camoufoxNoiseSeed("second", "canvas"));
  });

  it("replaces the complete display and locale groups while releasing runtime geometry", () => {
    const fp = persona();
    const result = applyCamoufoxPersonaGroups({
      "screen.width": 2176, "screen.availWidth": 2176, "screen.availHeight": 1176,
      "window.outerWidth": 2190, "window.innerHeight": 1000, "window.devicePixelRatio": 2,
      "window.history.length": 4, "webrtc:ipv4": "192.0.2.1", "geolocation:latitude": 1,
      "locale:all": "ja-JP", "locale:script": "Jpan", "audio:seed": 44, "webGl:renderer": "fixed",
    }, fp);
    expect(result).toMatchObject({ "screen.width": 1280, "screen.height": 720, "screen.availWidth": 1280, "screen.availHeight": 680, "audio:seed": 44, "webGl:renderer": "fixed", "locale:all": fp.languages.join(",") });
    for (const key of ["window.outerWidth", "window.innerHeight", "window.devicePixelRatio", "window.history.length", "webrtc:ipv4", "geolocation:latitude", "locale:script"]) expect(result).not.toHaveProperty(key);
    expect(() => applyCamoufoxPersonaGroups({}, { ...fp, availScreen: { width: 2000, height: 800 } })).toThrow("FINGERPRINT_SCREEN_INVALID");
  });

  it("reassembles all chunks and rejects holes rather than silently re-generating", () => {
    const config = { fonts: Array.from({ length: 800 }, (_, i) => `Font ${i}`), "audio:seed": 42 };
    const env = encodeCamoufoxConfig(config, { PATH: "allowed", CAMOU_CONFIG_80: "stale" });
    expect(env.PATH).toBe("allowed");
    expect(env.CAMOU_CONFIG_80).toBeUndefined();
    expect(decodeCamoufoxConfig(env)).toEqual(config);
    delete env.CAMOU_CONFIG_2;
    expect(() => decodeCamoufoxConfig(env)).toThrow("FINGERPRINT_SNAPSHOT_INVALID");
  });

  it("rejects worker disagreement before navigating user content", async () => {
    const fp = persona();
    const native = applyCamoufoxPersonaGroups({ "navigator.userAgent": "Firefox/152.0", "navigator.platform": "Win32", "webGl:vendor": "Intel", "webGl:renderer": "Iris" }, fp);
    const snapshot = { config: native, sourceFingerprint: fp } as EngineFingerprintSnapshot;
    const main = { ua: "Firefox/152.0", platform: "Win32", cores: fp.hardwareConcurrency, language: fp.locale, languages: fp.languages, timezone: fp.timezone };
    const state = { main, worker: { ...main }, screen: [1280, 720, 1280, 680], dpr: fp.dpr, geometry: [1280, 600, 1280, 680], gpu: ["Intel", "Iris"] };
    await expect(verifyCamoufoxIdentity({ evaluate: async () => state }, snapshot)).resolves.toBeUndefined();
    await expect(verifyCamoufoxIdentity({ evaluate: async () => ({ ...state, worker: { ...main, language: "ja-JP" } }) }, snapshot)).rejects.toThrow("FINGERPRINT_APPLY_FAILED");
    let reads = 0;
    await expect(verifyCamoufoxIdentity({ evaluate: async () => ++reads === 1 ? { ...state, geometry: [1280, 983, 1280, 1040] } : [1280, 983, 1280, 1040] }, snapshot)).rejects.toThrow("FINGERPRINT_WINDOW_UNSUPPORTED");
    reads = 0;
    await expect(verifyCamoufoxIdentity({ evaluate: async () => ++reads === 1 ? { ...state, geometry: [1280, 983, 1280, 1040] } : [1280, 600, 1280, 680] }, snapshot)).resolves.toBeUndefined();
  });
});
