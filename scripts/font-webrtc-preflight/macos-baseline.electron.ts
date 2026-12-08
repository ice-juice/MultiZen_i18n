// HISTORICAL MAC-01 baseline runner: asserts the pre-MAC-02 behavior where a
// new darwin/arm64 Camoufox profile had no explicit policy. After MAC-02 the
// default is { webrtc: "disabled" }; run this against the MAC-01 commit for
// exact reproduction and use macos-webrtc.electron.ts for current behavior.
import { app } from "electron";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProfileManager } from "../../packages/profile-manager/src/ProfileManager";
import { exportProfile, importProfile } from "../../packages/profile-manager/src/archive";
import { FirefoxBrowserDriver } from "../../apps/desktop/src/main/FirefoxBrowserDriver";
import { camoufoxConfigForProfile } from "../../apps/desktop/src/main/firefoxFingerprint";
import type { Profile } from "@multizen/types";

const out = process.env.MAC01_OUT!;
const engineDir = process.env.CAMOUFOX_INSTALL_DIR!;
app.setPath("userData", join(out, "electron"));

const command = (file: string, args: string[]): string | null => {
  try { return execFileSync(file, args, { encoding: "utf8" }).trim(); }
  catch { return null; }
};
const sha256 = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
const swVers = command("sw_vers", []) ?? "";
const field = (name: string) => swVers.match(new RegExp(`^${name}:\\s*(.+)$`, "m"))?.[1] ?? null;
const report: Record<string, any> = {
  schemaVersion: 1,
  task: "MAC-01 native macOS baseline and reproduction",
  at: new Date().toISOString(),
  candidate: {
    commit: command("git", ["rev-parse", "HEAD"]),
    branch: command("git", ["branch", "--show-current"]),
    worktreeStatus: command("git", ["status", "--porcelain"]),
    dirty: (command("git", ["status", "--porcelain"]) ?? "").length > 0,
  },
  environment: {
    productVersion: field("ProductVersion"),
    buildVersion: field("BuildVersion"),
    osRelease: command("uname", ["-r"]),
    kernelArch: command("uname", ["-m"]),
    hwModel: command("sysctl", ["-n", "hw.model"]),
    physicalCpu: command("sysctl", ["-n", "machdep.cpu.brand_string"]),
    arm64Hardware: command("sysctl", ["-n", "hw.optional.arm64"]),
    rosettaTranslated: command("sysctl", ["-n", "sysctl.proc_translated"]),
    processPlatform: process.platform,
    processArch: process.arch,
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
    electronAppVersion: app.getVersion(),
    productPackageVersion: JSON.parse(await readFile("apps/desktop/package.json", "utf8")).version,
    appPackaged: app.isPackaged,
    userData: app.getPath("userData"),
  },
  kernel: {
    installPath: engineDir,
    executable: join(engineDir, "Camoufox.app/Contents/MacOS/camoufox"),
    version: JSON.parse(await readFile(join(engineDir, "version.json"), "utf8")),
    expectedArchiveSha256: (await readFile("apps/desktop/src/main/CamoufoxBootstrap.ts", "utf8")).match(/"mac\.arm64":\s*"([a-f0-9]{64})"/)?.[1] ?? null,
    files: {},
  },
  checks: [],
  profiles: {},
  launches: [],
  limitations: [
    "MAC-01 is baseline and reproduction only; no native macOS WebRTC or font capability is opened.",
    "darwin/x64 and Windows native hosts were not measured in this run.",
    "No public STUN/TURN, cross-device media, proxy route, installer, signing or notarization acceptance.",
  ],
};
const launches: Array<Record<string, unknown>> = [];
let newProfileId = "";
let explicitProfileId = "";
const check = async (name: string, fn: () => Promise<void> | void) => {
  try { await fn(); report.checks.push({ name, status: "pass" }); console.log("PASS " + name); }
  catch (error) { report.checks.push({ name, status: "fail", error: String(error) }); console.error("FAIL " + name + ": " + String(error)); throw error; }
};
const snapshot = (profile: Profile) => ({
  id: profile.id, name: profile.name, engine: profile.engine, device: profile.fingerprint.device,
  privacy: profile.fingerprint.privacy ?? null, privacyDiagnostic: profile.privacyDiagnostic ?? null,
  startUrl: profile.startUrl ?? null,
});

app.whenReady().then(async () => {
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
    ]) report.kernel.files[file] = await sha256(join(engineDir, file));

    const root = join(out, "profiles-db");
    const pm = new ProfileManager({ dbPath: join(root, "profiles.db"), profilesRoot: join(root, "profiles") });
    const driver = new FirefoxBrowserDriver({ profileManager: pm, browserDataDir: (profile: Profile) => profile.dataDir, buildFingerprintConfig: camoufoxConfigForProfile });
    const launchAndClose = async (id: string, label: string) => {
      const launched = await driver.launch(id);
      launches.push({ case: label, ok: true, state: launched.privacyState?.state ?? null, effective: launched.privacyState?.effective ?? null });
      await driver.close(id);
    };

    await check("new Camoufox profile on darwin/arm64 has no explicit default policy", async () => {
      const created = pm.create({ name: "MAC-01 new", engine: "camoufox" });
      newProfileId = created.id;
      report.profiles.created = snapshot(pm.get(created.id)!);
      assert.equal(report.profiles.created.privacy, null);
      await launchAndClose(created.id, "new-profile-launch");
      assert.equal(pm.get(created.id)!.fingerprint.privacy, undefined);
      report.profiles.afterLaunch = snapshot(pm.get(created.id)!);
    });

    await check("editing a macOS profile preserves the absence of a policy", async () => {
      const current = pm.get(newProfileId)!;
      const updated = pm.update(current.id, { name: "MAC-01 edited", fingerprint: { ...current.fingerprint, privacy: undefined, locale: "en-US" } });
      report.profiles.edited = snapshot(pm.get(updated.id)!);
      assert.equal(pm.get(updated.id)!.fingerprint.privacy, undefined);
      await launchAndClose(updated.id, "edited-profile-launch");
      assert.equal(pm.get(updated.id)!.fingerprint.privacy, undefined);
    });

    await check("new Camoufox profile with a Windows persona on macOS has no explicit default policy", async () => {
      const created = pm.create({ name: "MAC-01 windows persona", engine: "camoufox", fingerprint: { device: "windows-desktop-intel" } });
      report.profiles.windowsPersona = snapshot(pm.get(created.id)!);
      assert.equal(pm.get(created.id)!.fingerprint.privacy, undefined);
      await launchAndClose(created.id, "windows-persona-launch");
      assert.equal(pm.get(created.id)!.fingerprint.privacy, undefined);
    });

    await check("existing explicit disabled policy is preserved but blocked with a clear reason", async () => {
      const explicit = pm.create({ name: "MAC-01 explicit disabled", engine: "camoufox", fingerprint: { privacy: { schemaVersion: 1, webrtc: "disabled" } } });
      explicitProfileId = explicit.id;
      const before = pm.get(explicit.id)!;
      report.profiles.explicit = snapshot(before);
      assert.deepEqual(pm.get(explicit.id)!.fingerprint.privacy, { schemaVersion: 1, webrtc: "disabled" });
      let failure: any;
      try { await driver.launch(explicit.id); } catch (error) { failure = { message: String(error), errorCode: (error as { errorCode?: string }).errorCode }; }
      launches.push({ case: "explicit-disabled-launch", ok: false, failure });
      assert.equal(failure?.errorCode, "PRIVACY_PLATFORM_UNSUPPORTED");
      const after = pm.get(explicit.id)!;
      assert.deepEqual(after.fingerprint.privacy, { schemaVersion: 1, webrtc: "disabled" });
      assert.equal(after.name, "MAC-01 explicit disabled");
      assert.equal(after.dataDir, before.dataDir);
      report.profiles.explicitAfterFailure = snapshot(after);
    });

    await check("manual recovery to legacy preserves the profile and allows launch", async () => {
      const explicit = pm.get(explicitProfileId)!;
      const recovered = pm.update(explicit.id, { fingerprint: { ...explicit.fingerprint, privacy: { schemaVersion: 1 } } });
      report.profiles.recovered = snapshot(pm.get(recovered.id)!);
      assert.deepEqual(pm.get(recovered.id)!.fingerprint.privacy, { schemaVersion: 1 });
      await launchAndClose(recovered.id, "recovered-launch");
      assert.deepEqual(pm.get(recovered.id)!.fingerprint.privacy, { schemaVersion: 1 });
    });

    const windowsPolicy = { schemaVersion: 1, fonts: { mode: "region-preset", regionSource: "fixed", country: "US", presetRevision: "camoufox-win-v1" }, webrtc: "disabled" } as const;
    await check("importing a Windows explicit policy preserves it and remains blocked", async () => {
      const source = pm.create({ name: "MAC-01 windows origin", engine: "camoufox", fingerprint: { device: "windows-desktop-intel", privacy: windowsPolicy } });
      const archive = join(out, "windows-origin.mzar");
      await exportProfile(source, "mac01-passphrase", archive);
      const imported = await importProfile(archive, "mac01-passphrase", join(root, "imported"));
      const inserted = pm.insertImported({ ...imported, id: "mac01-imported-windows-policy" });
      report.profiles.importedWindows = snapshot(inserted);
      assert.deepEqual(inserted.fingerprint.privacy, windowsPolicy);
      let failure: any;
      try { await driver.launch(inserted.id); } catch (error) { failure = { message: String(error), errorCode: (error as { errorCode?: string }).errorCode }; }
      launches.push({ case: "imported-windows-policy-launch", ok: false, failure });
      assert.equal(failure?.errorCode, "PRIVACY_PLATFORM_UNSUPPORTED");
      assert.deepEqual(pm.get(inserted.id)!.fingerprint.privacy, windowsPolicy);
    });

    await check("importing a Windows legacy profile does not inject a new default", async () => {
      const source = pm.create({ name: "MAC-01 windows legacy", engine: "camoufox" });
      const archive = join(out, "windows-legacy.mzar");
      await exportProfile(source, "mac01-passphrase", archive);
      const imported = await importProfile(archive, "mac01-passphrase", join(root, "imported-legacy"));
      const inserted = pm.insertImported({ ...imported, id: "mac01-imported-windows-legacy" });
      report.profiles.importedLegacy = snapshot(inserted);
      assert.equal(inserted.fingerprint.privacy, undefined);
    });

    report.capabilities = {
      schemaVersion: 1,
      note: "Independent status per native host, simulated device and mode. MAC-01 only establishes the baseline; it does not open macOS WebRTC or fonts.",
      rows: [
        { platform: "darwin", arch: "arm64", nativeHost: true, simulatedDevice: "macos", webrtc: { disabled: "untested", real: "untested", masked: "blocked" }, fonts: { regionPreset: "untested" }, baseline: "pass" },
        { platform: "darwin", arch: "arm64", nativeHost: true, simulatedDevice: "windows", webrtc: { disabled: "untested", real: "untested", masked: "blocked" }, fonts: { regionPreset: "untested" }, baseline: "pass" },
        { platform: "darwin", arch: "x64", nativeHost: false, simulatedDevice: "macos", webrtc: { disabled: "untested", real: "untested", masked: "blocked" }, fonts: { regionPreset: "untested" }, baseline: "untested (no native x64 machine)" },
        { platform: "darwin", arch: "x64", nativeHost: false, simulatedDevice: "windows", webrtc: { disabled: "untested", real: "untested", masked: "blocked" }, fonts: { regionPreset: "untested" }, baseline: "untested (no native x64 machine)" },
        { platform: "win32", arch: "x64", nativeHost: false, simulatedDevice: "windows", webrtc: { disabled: "verified (2026-12-08 Windows report)", real: "verified (2026-12-08 Windows report)", masked: "blocked" }, fonts: { regionPreset: "verified (2026-12-08 Windows report)" }, baseline: "not re-run here" },
        { platform: "win32", arch: "x64", nativeHost: false, simulatedDevice: "macos", webrtc: { disabled: "verified (2026-12-08 Windows report)", real: "verified (2026-12-08 Windows report)", masked: "blocked" }, fonts: { regionPreset: "not eligible" }, baseline: "not re-run here" },
        { platform: "win32", arch: "arm64", nativeHost: false, simulatedDevice: "windows", webrtc: { disabled: "untested", real: "untested", masked: "blocked" }, fonts: { regionPreset: "untested" }, baseline: "untested" },
        { platform: "linux", arch: "x64", nativeHost: false, simulatedDevice: "linux", webrtc: { disabled: "untested", real: "untested", masked: "blocked" }, fonts: { regionPreset: "untested" }, baseline: "untested" },
      ],
    };
    report.launches = launches;
    report.launches.push({ case: "summary", launched: launches.filter(item => item.case !== "summary" && item.ok).length, blocked: launches.filter(item => item.case !== "summary" && item.failure).length });
    await writeFile(join(out, "mac01-report.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify({ out, checks: report.checks.length, launches: report.launches.length }));
    await driver.closeAll();
    app.exit(0);
  } catch (error) {
    report.error = String(error);
    try { await writeFile(join(out, "mac01-report.json"), JSON.stringify(report, null, 2) + "\n"); } catch {}
    console.error(error);
    app.exit(1);
  }
});
