import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { createCipheriv, createDecipheriv, generateKeyPairSync, scryptSync } from "node:crypto";
import Database from "better-sqlite3";
import { ProfileManager } from "../src/ProfileManager.js";
import { generateFingerprint, reconcileFingerprint, migrateLegacyArchiveFingerprint } from "../src/fingerprint.js";
import { ensureFingerprintIdentity, fingerprintSource, legacyCloakbrowserSeed } from "../src/identity.js";
import { exportProfile, importProfile } from "../src/archive.js";
import { parseFingerprintIdentity, type EngineFingerprintSnapshot, type FingerprintConfig } from "@multizen/types";
import { ExtensionsService } from "../../../apps/desktop/src/main/extensions/ExtensionsService";

const root = process.env.MULTIZEN_IDENTITY_TEST_ROOT;
assert(root, "isolated test directory is required");
mkdirSync(root, { recursive: true });
const dbPath = join(root, "profiles.sqlite");
const pm = new ProfileManager({ dbPath, profilesRoot: join(root, "profiles") });
const raw = new Database(dbPath);
const checks: string[] = [];
const pass = (name: string): void => { checks.push(name); };
const reject = (fn: () => unknown, code: string): void => { assert.throws(fn, (error: unknown) => (error as { errorCode?: string }).errorCode === code); };

function snapshot(fp: FingerprintConfig): EngineFingerprintSnapshot {
  return { schemaVersion: 1, identityRevision: fp.identity!.revision, adapterVersion: "test-v1", kernelIdentity: "test-kernel", engineVersion: "152.0.4",
    sourceFingerprint: fingerprintSource(fp), config: { "audio:seed": 101, "canvas:seed": 202, "fonts:spacing_seed": 303 }, firefoxUserPrefs: { "webgl.enable-webgl2": true } };
}

/** Produce an actual older encrypted wire format, rather than invoking the new exporter. */
function downgradeArchive(source: string, destination: string, version: number, passphrase: string, originalFingerprint?: Record<string, unknown>): void {
  const data = readFileSync(source);
  const salt = data.subarray(6, 22), iv = data.subarray(22, 34);
  const key = scryptSync(passphrase, salt, 32);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(data.subarray(-16));
  const clear = Buffer.concat([decipher.update(data.subarray(34, -16)), decipher.final()]);
  const length = clear.readUInt32BE(0), manifest = JSON.parse(clear.subarray(4, 4 + length).toString());
  manifest.version = version;
  if (version < 3) { delete manifest.proxies; delete manifest.profile.network; }
  if (version < 4) delete manifest.xray;
  delete manifest.profile.fingerprint.identity;
  delete manifest.profile.fingerprint.seed;
  delete manifest.profile.fingerprint.timezonePolicy;
  if (originalFingerprint) {
    manifest.profile.fingerprint = originalFingerprint;
    delete manifest.profile.engine;
    delete manifest.profile.extensions;
    delete manifest.profile.icon;
    delete manifest.profile.startUrl;
    delete manifest.profile.searchProvider;
    delete manifest.profile.searchProviderManaged;
  }
  const json = Buffer.from(JSON.stringify(manifest));
  const prefix = Buffer.alloc(4); prefix.writeUInt32BE(json.length);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([prefix, json, clear.subarray(4 + length)])), cipher.final()]);
  const header = Buffer.from(data.subarray(0, 34)); header.writeUInt16BE(version, 4);
  writeFileSync(destination, Buffer.concat([header, encrypted, cipher.getAuthTag()]));
}

async function main(): Promise<void> {
  try {
    const seeded = generateFingerprint("fixed-identity");
    assert.deepEqual(seeded, generateFingerprint("fixed-identity"));
    assert.equal(seeded.seed, "fixed-identity");
    assert.notEqual(generateFingerprint().seed, generateFingerprint().seed);
    pass("generated identity stores stable seed and genuinely rotates on regenerate");

    let profile = pm.create({ name: "identity", fingerprint: seeded });
    assert.equal(profile.fingerprint.identity?.revision, 1);
    const native = profile.fingerprint.identity!.cloakbrowserSeed;
    profile = pm.update(profile.id, { name: "renamed" });
    assert.equal(profile.fingerprint.identity?.revision, 1);
    const stored = snapshot(profile.fingerprint);
    profile = pm.saveEngineFingerprintSnapshot(profile.id, "camoufox", stored, 1);
    assert.deepEqual(pm.get(profile.id)?.fingerprint.identity?.snapshots?.camoufox, stored);
    assert.equal(pm.saveEngineFingerprintSnapshot(profile.id, "camoufox", stored, 1).fingerprint.identity?.revision, 1);
    reject(() => pm.saveEngineFingerprintSnapshot(profile.id, "camoufox", { ...stored, config: { "audio:seed": 999 } }, 1), "FINGERPRINT_SNAPSHOT_CONFLICT");
    pass("snapshot commit is persistent, idempotent and protects same-revision writers");

    const localeChanged = reconcileFingerprint(profile.fingerprint, { localeId: profile.fingerprint.locale === "en-US" ? "de-DE" : "en-US" });
    profile = pm.update(profile.id, { fingerprint: localeChanged });
    assert.equal(profile.fingerprint.identity?.revision, 2);
    assert.equal(profile.fingerprint.identity?.cloakbrowserSeed, native);
    assert.deepEqual(profile.fingerprint.webgl, seeded.webgl);
    assert.deepEqual(profile.fingerprint.identity?.snapshots?.camoufox, stored);
    reject(() => pm.saveEngineFingerprintSnapshot(profile.id, "camoufox", stored, 1), "FINGERPRINT_IDENTITY_CONFLICT");
    const nextSnapshot = snapshot(profile.fingerprint);
    profile = pm.saveEngineFingerprintSnapshot(profile.id, "camoufox", nextSnapshot, 2);
    assert.equal(profile.fingerprint.identity?.snapshots?.camoufox?.identityRevision, 2);
    reject(() => pm.update(profile.id, { fingerprint: { ...profile.fingerprint, identity: { ...profile.fingerprint.identity!, revision: 1 } } }), "FINGERPRINT_IDENTITY_CONFLICT");
    pass("semantic edits revise atomically, preserve hardware and reject stale snapshots and forms");

    const beforeRotate = profile.fingerprint;
    profile = pm.update(profile.id, { fingerprint: generateFingerprint("rotated-identity") });
    assert.equal(profile.fingerprint.identity?.revision, 3);
    assert.notEqual(profile.fingerprint.identity?.cloakbrowserSeed, native);
    assert.equal(profile.fingerprint.identity?.snapshots, undefined);
    profile = pm.restoreFingerprintRevision(profile.id, 2);
    assert.equal(profile.fingerprint.identity?.revision, 4);
    assert.equal(profile.fingerprint.seed, beforeRotate.seed);
    assert.equal(profile.fingerprint.identity?.cloakbrowserSeed, native);
    assert.deepEqual(profile.fingerprint.identity?.snapshots?.camoufox?.config, nextSnapshot.config);
    assert.equal(profile.fingerprint.identity?.snapshots?.camoufox?.identityRevision, 4);
    assert(pm.listFingerprintRevisions(profile.id).some(item => item.revision === 1));
    pass("regeneration replaces identity and configuration rollback restores full snapshot as a new revision");

    const legacy = pm.create({ name: "legacy" });
    const old = { ...legacy.fingerprint }; delete old.seed; delete old.identity; delete old.timezonePolicy;
    raw.prepare("UPDATE profiles SET fingerprint=? WHERE id=?").run(JSON.stringify(old), legacy.id);
    const migrated = pm.ensureFingerprintIdentity(legacy.id);
    assert.equal(migrated.fingerprint.seed, legacy.id);
    assert.equal(migrated.fingerprint.identity?.cloakbrowserSeed, legacyCloakbrowserSeed(legacy.id));
    assert.equal(migrated.fingerprint.identity?.origin, "legacy");
    assert.equal(migrated.fingerprint.identity?.snapshots, undefined);
    assert.equal(migrated.fingerprint.timezonePolicy, "fixed");
    assert.deepEqual(pm.ensureFingerprintIdentity(legacy.id).fingerprint, migrated.fingerprint);
    assert.equal(pm.listFingerprintRevisions(legacy.id).filter(item => item.revision === 0).length, 1);
    const explicit = ensureFingerprintIdentity({ ...old, seed: "historical-seed" }, "different-record-id");
    assert.equal(explicit.identity?.cloakbrowserSeed, legacyCloakbrowserSeed("historical-seed"));
    pass("legacy migration preserves original effective noise and records its unfixed Camoufox origin");

    for (const value of [null, { ...seeded.identity, schemaVersion: 2 }, { ...seeded.identity, revision: 0 }, { ...seeded.identity, extra: true }]) {
      reject(() => parseFingerprintIdentity(value), "FINGERPRINT_IDENTITY_INVALID");
    }
    reject(() => pm.create({ name: "snapshot-smuggling", fingerprint: profile.fingerprint }), "FINGERPRINT_IDENTITY_INVALID");
    reject(() => pm.saveEngineFingerprintSnapshot(profile.id, "camoufox", { ...snapshot(profile.fingerprint), config: { "proxy.password": "fake-test-value" } }, 4), "FINGERPRINT_IDENTITY_INVALID");
    const currentKey = JSON.stringify(pm.get(profile.id)?.fingerprint);
    reject(() => pm.update(profile.id, { fingerprint: { timezonePolicy: "invalid" as never } }), "FINGERPRINT_IDENTITY_INVALID");
    assert.equal(JSON.stringify(pm.get(profile.id)?.fingerprint), currentKey);
    pass("unknown metadata and runtime secrets are rejected without partial writes");

    const archive = join(root, "identity.mzar"), passphrase = "isolated-identity-test";
    writeFileSync(join(profile.dataDir, "synthetic-state.txt"), "session marker");
    await exportProfile(profile, passphrase, archive);
    assert.equal(readFileSync(archive).readUInt16BE(4), 6);
    const imported = await importProfile(archive, passphrase, join(root, "imported"), { idTaken: () => true });
    assert.notEqual(imported.id, profile.id);
    assert.deepEqual(imported.fingerprint, profile.fingerprint);
    assert.equal(readFileSync(join(imported.dataDir, "synthetic-state.txt"), "utf8"), "session marker");
    const inserted = pm.insertImported(imported);
    assert.equal(inserted.fingerprint.identity?.cloakbrowserSeed, native);
    pass("v6 archives preserve fingerprint plus browser state despite a local record id collision");

    const copied = pm.createIdentityCopy(profile.id, "new identity copy");
    assert.notEqual(copied.id, profile.id);
    assert.notEqual(copied.fingerprint.seed, profile.fingerprint.seed);
    assert.equal(copied.fingerprint.device, profile.fingerprint.device);
    assert.equal(copied.fingerprint.locale, profile.fingerprint.locale);
    assert.equal(copied.fingerprint.identity?.snapshots, undefined);
    assert.throws(() => readFileSync(join(copied.dataDir, "synthetic-state.txt")));
    reject(() => pm.update(copied.id, { fingerprint: { platform: "MacIntel" } }), "FINGERPRINT_INCOHERENT");
    reject(() => pm.update(copied.id, { fingerprint: { languages: ["xx-YY"] } }), "FINGERPRINT_INCOHERENT");
    pass("fresh identity copy keeps persona constraints but excludes browser state; raw group contradictions fail atomically");

    for (const version of [1, 2, 3, 4]) {
      const oldPath = join(root, `v${version}.mzar`);
      downgradeArchive(archive, oldPath, version, passphrase);
      const restored = await importProfile(oldPath, passphrase, join(root, `legacy-v${version}`), { idTaken: () => true });
      assert.notEqual(restored.id, profile.id);
      assert.equal(restored.fingerprint.seed, profile.id);
      assert.equal(restored.fingerprint.identity?.cloakbrowserSeed, legacyCloakbrowserSeed(profile.id));
      assert.equal(restored.fingerprint.identity?.origin, "legacy");
    }
    pass("real v1-v4 encrypted archives fix legacy seed before id collision resolution");

    // Historical sparse shape and values from 2aa21de0, when .mzar v1 was
    // introduced. These genuinely lack the modern device/CH/language/DPR keys.
    const sparseWindows = {
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
      locale: "en-US", timezone: "America/Chicago", screen: { width: 1920, height: 1080 },
      webgl: { vendor: "Google Inc. (NVIDIA)", renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0)" },
      hardwareConcurrency: 16, deviceMemory: 32, platform: "Win32",
    };
    const sparseMac = {
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
      locale: "en-US", timezone: "America/New_York", screen: { width: 1440, height: 900 },
      webgl: { vendor: "Apple Inc.", renderer: "Apple M1 Pro" }, hardwareConcurrency: 10, deviceMemory: 16, platform: "MacIntel",
    };
    for (const [label, legacyFingerprint] of [["windows", sparseWindows], ["mac", sparseMac]] as const) {
      const oldPath = join(root, `original-v1-${label}.mzar`);
      downgradeArchive(archive, oldPath, 1, passphrase, legacyFingerprint);
      const restored = await importProfile(oldPath, passphrase, join(root, `original-v1-${label}`), { idTaken: () => true });
      for (const [key, value] of Object.entries(legacyFingerprint)) assert.deepEqual(restored.fingerprint[key as keyof FingerprintConfig], value);
      assert.equal(restored.fingerprint.platform, label === "mac" ? "MacIntel" : "Win32");
      assert(restored.fingerprint.device.startsWith(label === "mac" ? "mac" : "windows"));
      assert.equal(restored.fingerprint.seed, profile.id);
      assert.deepEqual(restored.fingerprint.identity?.migration?.originalFingerprint, legacyFingerprint);
      assert(restored.fingerprint.identity?.migration?.inferredFields.includes("dpr"));
      assert(restored.fingerprint.clientHints.secChUa.includes('"Chromium";v="130"'));
      assert(restored.fingerprint.clientHints.secChUaFullVersionList.includes('"Google Chrome";v="130.0.0.0"'));
      const saved = pm.insertImported(restored);
      assert(pm.listFingerprintRevisions(saved.id).some(item => item.revision === 0 && item.reason === "legacy-archive"));
      const edited = pm.update(saved.id, { fingerprint: { privacy: { schemaVersion: 1, webrtc: "disabled" } } }, { expectedFingerprintRevision: 1 });
      const reverted = pm.restoreFingerprintRevision(edited.id, 0, 2);
      assert.equal(reverted.fingerprint.seed, profile.id);
      assert.deepEqual(reverted.fingerprint.identity?.migration?.originalFingerprint, legacyFingerprint);
      assert.equal(reverted.fingerprint.userAgent, legacyFingerprint.userAgent);
    }
    reject(() => migrateLegacyArchiveFingerprint({ locale: "en-US", timezone: "America/New_York", screen: { width: 1920, height: 1080 } }, "unknown-os", 1), "FINGERPRINT_LEGACY_INCOMPLETE");
    reject(() => migrateLegacyArchiveFingerprint({ ...sparseWindows, platform: "MacIntel" }, "conflicting-os", 1), "FINGERPRINT_LEGACY_INCOMPLETE");
    reject(() => migrateLegacyArchiveFingerprint(sparseWindows, "damaged-v6", 6), "FINGERPRINT_IDENTITY_INVALID");
    const sparseFirefox = { ...sparseWindows, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0" };
    reject(() => migrateLegacyArchiveFingerprint(sparseFirefox, "unknown-browser", 1), "FINGERPRINT_LEGACY_INCOMPLETE");
    const firefox = migrateLegacyArchiveFingerprint(sparseFirefox, "explicit-firefox", 1, "camoufox");
    assert.equal(firefox.userAgent, sparseFirefox.userAgent);
    assert.equal(firefox.clientHints.secChUa, "");
    pass("original sparse v1 Windows and Mac personas retain observations, record inferred fields and rollback; unsupported ambiguity and damaged v6 fail closed");

    const oldForm = profile.fingerprint;
    profile = pm.update(profile.id, { fingerprint: generateFingerprint("remote-new-seed") }, { expectedFingerprintRevision: 4 });
    reject(() => pm.update(profile.id, { fingerprint: oldForm }, { expectedFingerprintRevision: 4 }), "FINGERPRINT_IDENTITY_CONFLICT");
    reject(() => pm.restoreFingerprintRevision(profile.id, 2, 4), "FINGERPRINT_IDENTITY_CONFLICT");
    profile = pm.restoreFingerprintRevision(profile.id, 4, 5);
    assert.equal(profile.fingerprint.identity?.revision, 6);
    pass("expected revision protects both regeneration and restoration even after another writer changes seed");

    const release = pm.reserveProfileData(profile.id);
    assert.equal(pm.get(profile.id)?.id, profile.id);
    reject(() => pm.reserveProfileData(profile.id), "FINGERPRINT_PROFILE_BUSY");
    reject(() => pm.update(profile.id, { name: "during-export" }), "FINGERPRINT_PROFILE_BUSY");
    reject(() => pm.delete(profile.id), "FINGERPRINT_PROFILE_BUSY");
    reject(() => pm.markOpened(profile.id), "FINGERPRINT_PROFILE_BUSY");
    reject(() => pm.setProxyCountry(profile.id, "us"), "FINGERPRINT_PROFILE_BUSY");
    reject(() => pm.restoreFingerprintRevision(profile.id, 2), "FINGERPRINT_PROFILE_BUSY");
    reject(() => pm.saveEngineFingerprintSnapshot(profile.id, "camoufox", snapshot(profile.fingerprint), 6), "FINGERPRINT_PROFILE_BUSY");
    reject(() => pm.setAutomationPolicy(profile.id, 0, { jevEnabled: true }), "FINGERPRINT_PROFILE_BUSY");
    assert.deepEqual(pm.ensureFingerprintIdentity(profile.id).fingerprint, profile.fingerprint);
    release(); release();
    profile = pm.update(profile.id, { name: "after-export" });
    assert.equal(profile.name, "after-export");
    pass("export reservation blocks all profile writers while allowing reads and idempotent identity checks");

    const historical = pm.create({ name: "older chrome and GPU data" });
    const historicalFingerprint = { ...historical.fingerprint, userAgent: historical.fingerprint.userAgent.replace(/Chrome\/[\d.]+/, "Chrome/120.0.0.0"), webgl: { vendor: "legacy-vendor", renderer: "legacy-renderer" } };
    delete historicalFingerprint.identity; delete historicalFingerprint.seed;
    raw.prepare("UPDATE profiles SET fingerprint=? WHERE id=?").run(JSON.stringify(historicalFingerprint), historical.id);
    const releaseLegacy = pm.reserveProfileData(historical.id);
    reject(() => pm.ensureFingerprintIdentity(historical.id), "FINGERPRINT_PROFILE_BUSY");
    assert.equal(pm.get(historical.id)?.fingerprint.identity, undefined);
    releaseLegacy();
    const repairedPrivacy = pm.update(historical.id, { fingerprint: { privacy: { schemaVersion: 1, webrtc: "disabled" } } }, { expectedFingerprintRevision: 0 });
    assert.equal(repairedPrivacy.fingerprint.userAgent, historicalFingerprint.userAgent);
    assert.deepEqual(repairedPrivacy.fingerprint.webgl, historicalFingerprint.webgl);
    pass("legacy revision zero CAS happens before migration and privacy-only edits preserve untouched historical fields");

    const releaseFirst = pm.beginProfileDataMutation(profile.id);
    const releaseSecond = pm.beginProfileDataMutation(profile.id);
    reject(() => pm.reserveProfileData(profile.id), "FINGERPRINT_PROFILE_BUSY");
    pm.update(profile.id, { notes: "mutation owner can still commit" });
    releaseFirst(); releaseFirst();
    reject(() => pm.reserveProfileData(profile.id), "FINGERPRINT_PROFILE_BUSY");
    releaseSecond();
    const releasedReservation = pm.reserveProfileData(profile.id);
    reject(() => pm.beginProfileDataMutation(profile.id), "FINGERPRINT_PROFILE_BUSY");
    releasedReservation();
    pass("nested asynchronous mutation leases block export until the final writer exits and release idempotently");

    const extensionProfile = pm.create({ name: "extension mutation fixture", extensions: [{ id: "legacy-fixture", name: "Synthetic", version: "1", enabled: true, scope: "profile", dir: "extensions/legacy-fixture", source: "folder" }] });
    const extensionDirectory = join(extensionProfile.dataDir, "extensions/legacy-fixture");
    assert(resolve(extensionDirectory).startsWith(resolve(extensionProfile.dataDir) + sep));
    mkdirSync(extensionDirectory, { recursive: true });
    writeFileSync(join(extensionDirectory, "fixture.txt"), "synthetic extension bytes");
    const extensions = new ExtensionsService({ profileManager: pm, extensionStoreRoot: join(root, "extension-store"), engineVersion: () => "146.0.0.0" });
    const installDirectory = join(root, "new-extension");
    mkdirSync(installDirectory, { recursive: true });
    const publicKey = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } }).publicKey.toString("base64");
    writeFileSync(join(installDirectory, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Identity mutation fixture", version: "1.0", key: publicKey }));
    const store = (extensions as unknown as { store: { prepare: (...args: unknown[]) => Promise<unknown> } }).store;
    const originalPrepare = store.prepare.bind(store);
    let continuePrepare!: () => void, reachedPrepare!: () => void;
    const delayed = new Promise<void>(resolve => { continuePrepare = resolve; });
    const reached = new Promise<void>(resolve => { reachedPrepare = resolve; });
    store.prepare = async (...args: unknown[]) => { const result = await originalPrepare(...args); reachedPrepare(); await delayed; return result; };
    const installing = extensions.installFromFile(extensionProfile.id, installDirectory);
    await reached;
    assert.equal(pm.get(extensionProfile.id)?.extensions?.length, 1);
    reject(() => pm.reserveProfileData(extensionProfile.id), "FINGERPRINT_PROFILE_BUSY");
    continuePrepare(); await installing; store.prepare = originalPrepare;
    assert.equal(pm.get(extensionProfile.id)?.extensions?.length, 2);
    assert(existsSync(extensionDirectory));
    pm.reserveProfileData(extensionProfile.id)();
    await assert.rejects(extensions.installFromFile(extensionProfile.id, join(root, "missing-extension.zip")));
    pm.reserveProfileData(extensionProfile.id)();
    extensions.prepareFromWebStore = async () => { throw new Error("isolated download failure"); };
    await assert.rejects(extensions.installFromWebStore(extensionProfile.id, "synthetic-id"), /isolated download failure/);
    pm.reserveProfileData(extensionProfile.id)();
    pass("actual extension service holds its mutation lease through delayed program preparation and releases failed installs without network access");
    console.log(JSON.stringify({ result: "PASS", checks }, null, 2));
  } finally { raw.close(); pm.close(); }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
