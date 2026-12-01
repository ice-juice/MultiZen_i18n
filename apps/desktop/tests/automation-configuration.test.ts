import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { ProfileManager } from "../../../packages/profile-manager/src/ProfileManager";
import { exportProfile, importProfile } from "../../../packages/profile-manager/src/archive";
import { defaultAutomationConfig, parseAutomationConfig, type Profile, type ProfileAutomationState } from "../../../packages/types/src/index";
import { SettingsStore } from "../../../packages/settings-store/src/index";
import { JevCredentialStore, type JevSecretCodec, type JevCredentialStatus } from "../src/main/automation/JevCredentialStore";
import { resolveAutomationPolicy } from "../src/main/automation/AutomationPolicyResolver";

vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

const roots: string[] = [];
const managers: ProfileManager[] = [];
function sandbox() { const path = fs.mkdtempSync(join(tmpdir(), "multizen-automation-config-")); roots.push(path); return path; }
function profiles(root = sandbox()) {
  const manager = new ProfileManager({ dbPath: join(root, "profiles.db"), profilesRoot: join(root, "profiles") });
  managers.push(manager);
  return { manager, root };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const manager of managers.splice(0)) { try { manager.close(); } catch { /* test may already close */ } }
  for (const path of roots.splice(0)) fs.rmSync(path, { recursive: true, force: true });
});

describe("environment automation policy persistence", () => {
  it("migrates a pre-automation database additively and repeatedly without full backups", () => {
    const { manager, root } = profiles();
    const created = manager.create({ name: "legacy" });
    manager.close();
    const db = new Database(join(root, "profiles.db"));
    db.exec("ALTER TABLE profiles DROP COLUMN automation_config; ALTER TABLE profiles DROP COLUMN automation_revision");
    db.close();
    for (let attempt = 0; attempt < 2; attempt++) {
      const migrated = profiles(root).manager;
      expect(migrated.get(created.id)).toMatchObject({ name: "legacy", automation: defaultAutomationConfig(), automationRevision: 0 });
      expect(migrated.list()[0]).toMatchObject({ automation: defaultAutomationConfig(), automationRevision: 0 });
      migrated.close();
    }
    expect(fs.existsSync(join(root, "backups"))).toBe(false);
  });

  it("defaults new environments off while a trusted UI create can explicitly enable", () => {
    const { manager } = profiles();
    expect(manager.create({ name: "default" }).automation).toEqual(defaultAutomationConfig());
    expect(manager.create({ name: "explicit" }, { automation: { schemaVersion: 1, jevEnabled: true } }))
      .toMatchObject({ automation: { schemaVersion: 1, jevEnabled: true }, automationRevision: 1 });
    expect(() => manager.create({ name: "invalid" }, { automation: { schemaVersion: 2, jevEnabled: true } as never }))
      .toThrow("AUTOMATION_INVALID_INPUT");
  });

  it("rejects automation fields from ordinary metadata inputs", () => {
    const { manager } = profiles();
    expect(() => manager.create({ name: "MCP", automation: { schemaVersion: 1, jevEnabled: true } } as never))
      .toThrow("AUTOMATION_DEDICATED_SETTER_REQUIRED");
    const item = manager.create({ name: "A" });
    expect(() => manager.update(item.id, { name: "bad", automationRevision: 8 } as never))
      .toThrow("AUTOMATION_DEDICATED_SETTER_REQUIRED");
    expect(manager.get(item.id)?.name).toBe("A");
  });

  it("CAS returns current state on conflict and same value does not revoke again", () => {
    const { manager } = profiles();
    const item = manager.create({ name: "A" });
    const events: Array<{ id: string; state: ProfileAutomationState }> = [];
    const unsubscribe = manager.onAutomationPolicyChanged((id, state) => events.push({ id, state }));
    const enabled = manager.setAutomationPolicy(item.id, 0, { jevEnabled: true });
    expect(enabled.revision).toBe(1);
    expect(manager.setAutomationPolicy(item.id, 1, { jevEnabled: true })).toEqual(enabled);
    expect(events).toHaveLength(1);
    try { manager.setAutomationPolicy(item.id, 0, { jevEnabled: false }); throw new Error("expected conflict"); }
    catch (error) { expect(error).toMatchObject({ code: "AUTOMATION_CONFLICT", current: enabled }); }
    unsubscribe();
    manager.setAutomationPolicy(item.id, 1, { jevEnabled: false });
    expect(events).toHaveLength(1);
  });

  it("delayed name edits preserve a newly disabled setting and environments stay independent", () => {
    const { manager } = profiles();
    const a = manager.create({ name: "A" }, { automation: { schemaVersion: 1, jevEnabled: true } });
    const b = manager.create({ name: "B" });
    const staleMetadata = { name: "A renamed", tags: ["old draft"] };
    manager.setAutomationPolicy(a.id, 1, { jevEnabled: false });
    manager.update(a.id, staleMetadata);
    expect(manager.get(a.id)).toMatchObject({ name: "A renamed", automation: defaultAutomationConfig(), automationRevision: 2 });
    expect(manager.getAutomationPolicy(b.id)).toEqual({ config: defaultAutomationConfig(), revision: 0 });
  });

  it.each(["{", JSON.stringify({ schemaVersion: 99, jevEnabled: true }), JSON.stringify({ schemaVersion: 1, jevEnabled: "true" })])
    ("damaged automation config reads disabled with diagnostic and remains repairable: %s", raw => {
      const { manager, root } = profiles(); const item = manager.create({ name: "readable" });
      const db = new Database(join(root, "profiles.db"));
      db.prepare("UPDATE profiles SET automation_config = ? WHERE id = ?").run(raw, item.id); db.close();
      expect(manager.get(item.id)).toMatchObject({ name: "readable", automation: defaultAutomationConfig() });
      expect(manager.getAutomationPolicy(item.id).diagnostic).toBeDefined();
      expect(manager.setAutomationPolicy(item.id, 0, { jevEnabled: false })).toEqual({ config: defaultAutomationConfig(), revision: 1 });
    });

  it("invalid revision is disabled and diagnosed instead of enabling stale decisions", () => {
    const { manager, root } = profiles(); const item = manager.create({ name: "revision" }, { automation: { schemaVersion: 1, jevEnabled: true } });
    const db = new Database(join(root, "profiles.db"));
    db.prepare("UPDATE profiles SET automation_revision = -1 WHERE id = ?").run(item.id); db.close();
    expect(manager.getAutomationPolicy(item.id)).toEqual({ config: defaultAutomationConfig(), revision: 0, diagnostic: "AUTOMATION_CONFIG_INVALID" });
  });

  it("imported or duplicate records cannot inherit model consent or revision", () => {
    const { manager, root } = profiles(); const original = manager.create({ name: "source" }, { automation: { schemaVersion: 1, jevEnabled: true } });
    const copy = manager.insertImported({ ...original, id: "copy", dataDir: join(root, "profiles/copy") });
    expect(copy).toMatchObject({ automation: defaultAutomationConfig(), automationRevision: 0 });
    expect(manager.get(original.id)?.automation?.jevEnabled).toBe(true);
  });

  it("export and import remove consent and unrecognized credential/task metadata", async () => {
    const { manager, root } = profiles(); const original = manager.create({ name: "portable" }, { automation: { schemaVersion: 1, jevEnabled: true } });
    fs.writeFileSync(join(original.dataDir, "safe.txt"), "fixture");
    const input = { ...original, jevApiKey: "SECRET_DO_NOT_EXPORT", lastTest: "SECRET_TEST", tasks: ["SECRET_TASK"] } as Profile;
    const archive = join(root, "profile.mzar");
    await exportProfile(input, "test passphrase", archive);
    const restored = await importProfile(archive, "test passphrase", join(root, "restored"));
    expect(restored).toMatchObject({ automation: defaultAutomationConfig(), automationRevision: 0 });
    expect(JSON.stringify(restored)).not.toMatch(/SECRET_/);
    expect(fs.readFileSync(join(restored.dataDir, "safe.txt"), "utf8")).toBe("fixture");
    expect(manager.get(original.id)?.automation?.jevEnabled).toBe(true);
  });
});

function encryptedCodec(): JevSecretCodec {
  const key = randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    encrypt(value) { const nonce = randomBytes(12); const cipher = createCipheriv("aes-256-gcm", key, nonce); return Buffer.concat([nonce, cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()]); },
    decrypt(value) { const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12)); decipher.setAuthTag(value.subarray(-16)); return Buffer.concat([decipher.update(value.subarray(12, -16)), decipher.final()]).toString("utf8"); },
  };
}

describe("Jev credential storage", () => {
  it("stores only ciphertext, returns metadata and delivers plaintext only inside trusted callback", async () => {
    const path = join(sandbox(), "credentials.json"); const store = new JevCredentialStore(path, encryptedCodec());
    expect(store.status()).toMatchObject({ configured: false, readable: false, reason: "JEV_KEY_MISSING" });
    const status = await store.save("synthetic-secret-key");
    expect(status).toMatchObject({ configured: true, readable: true, lastTest: null });
    expect(JSON.stringify(status)).not.toContain("synthetic-secret-key");
    expect(fs.readFileSync(path, "utf8")).not.toContain("synthetic-secret-key");
    expect(store.withCredential(status.credentialRevision, credential => credential.apiKey === "synthetic-secret-key")).toBe(true);
    expect(() => store.withCredential("old", () => true)).toThrow("JEV_CREDENTIAL_CHANGED");
  });

  it("rotates and deletes revisions, persists deletion, and rejects stale test results", async () => {
    const path = join(sandbox(), "credentials.json"); const codec = encryptedCodec(); const store = new JevCredentialStore(path, codec);
    const events: unknown[] = []; store.onChanged(event => events.push(event));
    const first = await store.save("key-first");
    expect(await store.recordTest(first.credentialRevision, { status: "passed", checkedAt: "2026-12-01T12:00:00Z" })).toBe(true);
    const second = await store.save("key-second");
    expect(second.credentialRevision).not.toBe(first.credentialRevision);
    expect(second.lastTest).toBeNull();
    expect(await store.recordTest(first.credentialRevision, { status: "failed", checkedAt: "2026-12-01T12:01:00Z", reasonCode: "JEV_AUTH_FAILED" })).toBe(false);
    const removed = await store.delete();
    expect(removed.configured).toBe(false);
    expect(removed.credentialRevision).not.toBe(second.credentialRevision);
    expect(new JevCredentialStore(path, codec).status()).toEqual(removed);
    expect(events).toHaveLength(3);
    expect(JSON.stringify(events)).not.toMatch(/key-first|key-second/);
    await store.delete(); expect(events).toHaveLength(3);
  });

  it("empty save preserves the existing key and does not mean delete", async () => {
    const store = new JevCredentialStore(join(sandbox(), "key.json"), encryptedCodec());
    const first = await store.save("retained-key");
    await expect(store.save("  ")).rejects.toThrow("JEV_KEY_EMPTY");
    expect(store.status()).toEqual(first);
  });

  it("unavailable encryption never writes plaintext and never blocks ordinary routing", async () => {
    const path = join(sandbox(), "key.json"); const codec = encryptedCodec(); codec.isEncryptionAvailable = () => false;
    const store = new JevCredentialStore(path, codec);
    await expect(store.save("synthetic-secret")).rejects.toThrow("JEV_ENCRYPTION_UNAVAILABLE");
    expect(fs.existsSync(path)).toBe(false);
    expect(resolveAutomationPolicy({ requestKind: "ordinary" }).effectiveMode).toBe("standard");
  });

  it("failed replacement preserves prior ciphertext/revision and emits no revocation", async () => {
    const path = join(sandbox(), "key.json"); const store = new JevCredentialStore(path, encryptedCodec());
    const before = await store.save("original-secret"); const bytes = fs.readFileSync(path, "utf8"); const changed = vi.fn(); store.onChanged(changed);
    vi.mocked(fs.renameSync).mockImplementationOnce(() => { throw new Error("synthetic filesystem failure"); });
    await expect(store.save("replacement-secret")).rejects.toThrow("JEV_KEY_SAVE_FAILED");
    expect(fs.readFileSync(path, "utf8")).toBe(bytes);
    expect(store.status()).toEqual(before);
    expect(changed).not.toHaveBeenCalled();
  });

  it("corrupt records and decryption failures are metadata-only unavailable states", async () => {
    const path = join(sandbox(), "key.json"); const codec = encryptedCodec(); const store = new JevCredentialStore(path, codec);
    const state = await store.save("decrypt-secret"); codec.decrypt = () => { throw new Error("SECRET_INTERNAL_ERROR"); };
    expect(store.status()).toMatchObject({ configured: true, readable: false, reason: "JEV_KEY_UNREADABLE", credentialRevision: state.credentialRevision });
    expect(() => store.withCredential(state.credentialRevision, () => {})).toThrow("JEV_KEY_UNREADABLE");
    fs.writeFileSync(path, "SECRET_INVALID_JSON");
    expect(store.status()).toMatchObject({ readable: false, reason: "JEV_KEY_UNREADABLE" });
    expect(JSON.stringify(store.status())).not.toContain("SECRET_");
  });
});

describe("policy routing and non-sensitive settings", () => {
  const policy: ProfileAutomationState = { config: { schemaVersion: 1, jevEnabled: true }, revision: 1 };
  const credential: JevCredentialStatus = { configured: true, readable: true, credentialRevision: "fixture", lastTest: null };

  it("ordinary and explicitly standard requests never read model-dependent state", () => {
    for (const request of [{ requestKind: "ordinary" as const }, { requestKind: "run" as const, mode: "standard" as const }]) {
      const input = Object.defineProperties(request, { policy: { get() { throw new Error("policy read"); } }, credential: { get() { throw new Error("credential read"); } } });
      expect(resolveAutomationPolicy(input).effectiveMode).toBe("standard");
    }
    const disabled = Object.defineProperty({ requestKind: "run" as const, policy: { config: defaultAutomationConfig(), revision: 0 } }, "credential", { get() { throw new Error("credential read"); } });
    expect(resolveAutomationPolicy(disabled).reason).toBe("PROFILE_DISABLED");
  });

  it("keeps saved intent distinct from current availability and does no networking", () => {
    expect(resolveAutomationPolicy({ requestKind: "run", policy })).toMatchObject({ effectiveMode: "standard", reason: "JEV_KEY_MISSING" });
    expect(resolveAutomationPolicy({ requestKind: "run", policy, credential: { ...credential, readable: false } }).reason).toBe("JEV_KEY_UNREADABLE");
    expect(resolveAutomationPolicy({ requestKind: "run", policy, credential })).toEqual({ effectiveMode: "jev", availability: "ready_unverified" });
    expect(resolveAutomationPolicy({ requestKind: "run", policy, credential, networkAvailable: false }).reason).toBe("JEV_NETWORK_UNAVAILABLE");
    expect(resolveAutomationPolicy({ requestKind: "run", policy, credential, providerAvailable: false }).reason).toBe("JEV_UNAVAILABLE");
    expect(resolveAutomationPolicy({ requestKind: "run", policy, credential, rules: "user_invalid" }).reason).toBe("JEV_USER_RULES_INVALID");
    expect(resolveAutomationPolicy({ requestKind: "run", policy, credential, cooldown: true }).reason).toBe("JEV_COOLDOWN");
    expect(policy.config.jevEnabled).toBe(true);
  });

  it("persists only a fixed model configuration and rejects independent Jev proxy settings", async () => {
    const path = join(sandbox(), "settings.json"); const settings = new SettingsStore(path);
    expect((await settings.load()).jevSettings).toEqual({ schemaVersion: 1, model: "jev-1.14.0" });
    await expect(settings.update({ jevSettings: { schemaVersion: 1, model: "jev-1.14.0", proxyUrl: "http://example.invalid" } } as never)).rejects.toThrow("JEV_SETTINGS_INVALID");
    await expect(settings.update({ jevApiKey: "DO_NOT_STORE" } as never)).rejects.toThrow("JEV_SETTINGS_INVALID");
    await settings.update({ uiLanguage: "zh-CN" });
    expect(fs.readFileSync(path, "utf8")).not.toContain("DO_NOT_STORE");
    const loaded = await settings.load(); loaded.jevSettings!.model = "wrong" as never;
    expect((await settings.load()).jevSettings?.model).toBe("jev-1.14.0");
  });

  it("invalid schema values never enable Jev", () => {
    for (const input of [undefined, null, "broken", true, [], { schemaVersion: 2, jevEnabled: true }, { schemaVersion: 1, jevEnabled: true, key: "SECRET" }]) {
      expect(parseAutomationConfig(input).config.jevEnabled).toBe(false);
    }
    expect(resolveAutomationPolicy({ requestKind: "run", policy: { config: { schemaVersion: 2, jevEnabled: true }, revision: 1 }, credential } as never).effectiveMode).toBe("standard");
    expect(resolveAutomationPolicy({ requestKind: "run", policy, credential, mode: "force_jev" } as never).effectiveMode).toBe("standard");
  });
});
