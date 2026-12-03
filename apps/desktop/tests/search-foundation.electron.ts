import { app } from "electron";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import Database from "better-sqlite3";
import { ProfileManager } from "../../../packages/profile-manager/src/ProfileManager";
import { exportProfile, importProfile } from "../../../packages/profile-manager/src/archive";
import { SettingsStore } from "../../../packages/settings-store/src/index";
import { SEARCH_PROVIDERS, SEARCH_PROVIDER_IDS, getManagedSearchProvider, type Profile, type SearchProviderId } from "../../../packages/types/src/index";

const root = process.env.MULTIZEN_SEARCH_FOUNDATION_DATA!;
const output = process.env.MULTIZEN_SEARCH_FOUNDATION_REPORT!;
if (!root || !output) throw new Error("Owned fixture paths are required");
app.setPath("userData", join(root, "electron"));
const checks: string[] = [];
const managers: ProfileManager[] = [];
let number = 0;
function workspace() { const path = join(root, `case-${++number}`); mkdirSync(path, { recursive: true }); return path; }
function manager(path = workspace(), getDefaultSearchProvider?: () => SearchProviderId) {
  const value = new ProfileManager({ dbPath: join(path, "profiles.db"), profilesRoot: join(path, "profiles"), getDefaultSearchProvider });
  managers.push(value); return { value, path };
}
async function check(name: string, run: () => void | Promise<void>) { await run(); checks.push(name); console.log(`PASS ${name}`); }

/** Rewrite only a fixture's encrypted manifest to simulate archives produced by old/new clients. */
function rewriteManifest(path: string, mutate: (profile: Record<string, unknown>) => void) {
  const passphrase = "fixture-only-passphrase";
  const buf = readFileSync(path);
  const key = scryptSync(passphrase, buf.subarray(6, 22), 32);
  const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(22, 34));
  decipher.setAuthTag(buf.subarray(-16));
  const plaintext = Buffer.concat([decipher.update(buf.subarray(34, -16)), decipher.final()]);
  const originalLength = plaintext.readUInt32BE(0);
  const manifest = JSON.parse(plaintext.subarray(4, 4 + originalLength).toString("utf8"));
  mutate(manifest.profile);
  const json = Buffer.from(JSON.stringify(manifest));
  const prefix = Buffer.alloc(4); prefix.writeUInt32BE(json.length);
  const rewritten = Buffer.concat([prefix, json, plaintext.subarray(4 + originalLength)]);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(rewritten), cipher.final()]);
  writeFileSync(path, Buffer.concat([buf.subarray(0, 22), iv, ciphertext, cipher.getAuthTag()]));
}

async function run() {
  await check("fixed provider roster contains only Google, Bing and DuckDuckGo", () => {
    assert.deepEqual([...SEARCH_PROVIDER_IDS], ["google", "bing", "duckduckgo"]);
    assert.deepEqual(SEARCH_PROVIDERS.map(p => p.id), [...SEARCH_PROVIDER_IDS]);
    for (const provider of SEARCH_PROVIDERS) {
      const u = new URL(provider.searchUrl.replace("{searchTerms}", "fixture"));
      assert.equal(u.protocol, "https:"); assert.deepEqual([...u.searchParams.keys()], ["q"]);
    }
  });

  await check("missing and invalid historical settings load Google while invalid writes leave the file unchanged", async () => {
    for (const raw of [{}, { defaultSearchProvider: "baidu" }, { defaultSearchProvider: null }, { defaultSearchProvider: 3 }]) {
      const path = join(workspace(), "settings.json"); writeFileSync(path, JSON.stringify(raw));
      const settings = new SettingsStore(path); assert.equal((await settings.load()).defaultSearchProvider, "google");
      for (const invalid of ["baidu", "Google", "", null, undefined, { url: "https://custom.invalid" }]) {
        const before = readFileSync(path, "utf8");
        await assert.rejects(settings.update({ defaultSearchProvider: invalid } as never), /SEARCH_PROVIDER_INVALID/);
        assert.equal(readFileSync(path, "utf8"), before);
      }
    }
  });

  await check("global defaults snapshot on create and survive application reload without changing existing profiles", async () => {
    const path = workspace(); const settings = new SettingsStore(join(path, "settings.json"));
    let current = await settings.load(); const { value } = manager(path, () => current.defaultSearchProvider);
    const a = value.create({ name: "A", startUrl: "https://work.invalid" });
    current = await settings.update({ defaultSearchProvider: "bing" });
    const b = value.create({ name: "B" }); const explicit = value.create({ name: "C", searchProvider: "duckduckgo" });
    assert.deepEqual([a.searchProvider, b.searchProvider, explicit.searchProvider], ["google", "bing", "duckduckgo"]);
    assert.equal(value.get(a.id)?.searchProvider, "google"); assert.equal(value.get(a.id)?.startUrl, "https://work.invalid");
    assert.ok(value.list().every(p => p.searchProviderManaged === true));
    value.close();
    const reloaded = await new SettingsStore(join(path, "settings.json")).load();
    const reopened = manager(path, () => reloaded.defaultSearchProvider).value;
    assert.equal(reopened.get(a.id)?.searchProvider, "google");
    assert.equal(reopened.create({ name: "D" }).searchProvider, "bing");
  });

  await check("concurrent setting writes preserve both language and search preference", async () => {
    const settings = new SettingsStore(join(workspace(), "settings.json"));
    await Promise.all([settings.update({ defaultSearchProvider: "duckduckgo" }), settings.update({ uiLanguage: "zh-CN" })]);
    assert.equal((await settings.load()).defaultSearchProvider, "duckduckgo");
    assert.equal((await settings.load()).uiLanguage, "zh-CN");
  });

  await check("legacy migration preserves reserved strings and ordinary edits never opt old rows into management", () => {
    const { path, value } = manager(); const old = value.create({ name: "legacy" }); value.close();
    const db = new Database(join(path, "profiles.db"));
    db.prepare("UPDATE profiles SET search_provider=? WHERE id=?").run("legacy-unrecognized", old.id);
    db.exec("ALTER TABLE profiles DROP COLUMN search_provider_managed"); db.close();
    for (let attempt = 0; attempt < 2; attempt++) {
      const reopened = manager(path, () => "bing").value;
      assert.equal(reopened.get(old.id)?.searchProvider, "legacy-unrecognized");
      assert.equal(reopened.get(old.id)?.searchProviderManaged, false);
      assert.equal(reopened.list()[0]?.searchProviderManaged, false);
      reopened.update(old.id, { name: "renamed", notes: "autosave", searchProvider: undefined });
      assert.equal(reopened.get(old.id)?.searchProvider, "legacy-unrecognized");
      assert.equal(reopened.get(old.id)?.searchProviderManaged, false); reopened.close();
    }
    assert.equal(existsSync(join(path, "backups")), false);
  });

  await check("explicit edits enable management, null cancels it, and unrelated edits preserve the choice", () => {
    const { value } = manager(); const p = value.create({ name: "new" });
    assert.equal(p.searchProvider, "google"); assert.equal(p.searchProviderManaged, true);
    value.update(p.id, { searchProvider: "bing" }); value.update(p.id, { name: "new name" });
    assert.equal(value.get(p.id)?.searchProvider, "bing"); assert.equal(value.get(p.id)?.searchProviderManaged, true);
    value.update(p.id, { searchProvider: null }); value.update(p.id, { notes: "after cancel" });
    assert.equal(value.get(p.id)?.searchProvider, undefined); assert.equal(value.get(p.id)?.searchProviderManaged, false);
    value.update(p.id, { searchProvider: "duckduckgo" });
    assert.equal(getManagedSearchProvider(value.get(p.id)!), "duckduckgo");
  });

  await check("invalid provider and forged management fields are rejected before files, IDs or rows are created", () => {
    const { value, path } = manager(); const p = value.create({ name: "retained" });
    for (const invalid of ["baidu", "GOOGLE", "", null, 42, "https://www.google.com/"]) {
      assert.throws(() => value.create({ name: "bad", searchProvider: invalid } as never), /SEARCH_PROVIDER_INVALID/);
      if (invalid !== null) assert.throws(() => value.update(p.id, { name: "bad", searchProvider: invalid } as never), /SEARCH_PROVIDER_INVALID/);
    }
    for (const key of ["searchProviderManaged", "search_provider_managed"]) {
      assert.throws(() => value.create({ name: "bad", [key]: false } as never), /SEARCH_MANAGEMENT_READ_ONLY/);
      assert.throws(() => value.update(p.id, { [key]: true } as never), /SEARCH_MANAGEMENT_READ_ONLY/);
    }
    assert.equal(value.list().length, 1); assert.equal(readdirSync(join(path, "profiles")).length, 1);
    assert.equal(value.get(p.id)?.name, "retained");
    assert.equal(value.create({ name: "next" }).profileNumber, p.profileNumber! + 1);
  });

  await check("invalid injected default fails instead of silently manufacturing a different selection", () => {
    const { value, path } = manager(undefined, () => "baidu" as never);
    assert.throws(() => value.create({ name: "bad default" }), /SEARCH_PROVIDER_INVALID/);
    assert.equal(value.list().length, 0); assert.deepEqual(readdirSync(join(path, "profiles")), []);
    assert.equal(value.create({ name: "explicit", searchProvider: "google" }).searchProvider, "google");
  });

  await check("export/import keeps explicit management and search choice independently of destination defaults", async () => {
    const { value, path } = manager(); const source = value.create({ name: "portable", searchProvider: "duckduckgo", startUrl: "about:blank" });
    writeFileSync(join(source.dataDir, "fixture.txt"), "keep content");
    const archive = join(path, "portable.mzar");
    await exportProfile({ ...source, searchApplication: { state: "applied" } } as Profile, "fixture-only-passphrase", archive);
    const destination = manager(workspace(), () => "bing").value;
    const imported = await importProfile(archive, "fixture-only-passphrase", join(path, "restored"));
    const inserted = destination.insertImported(imported);
    assert.equal(inserted.searchProvider, "duckduckgo"); assert.equal(inserted.searchProviderManaged, true);
    assert.equal(inserted.startUrl, "about:blank"); assert.equal(readFileSync(join(inserted.dataDir, "fixture.txt"), "utf8"), "keep content");
    assert.equal((imported as unknown as Record<string, unknown>).searchApplication, undefined);
    assert.equal(destination.create({ name: "local" }).searchProvider, "bing");
  });

  await check("old archives without management marker stay unmanaged even when their reserved provider is valid", async () => {
    const { value, path } = manager(); const source = value.create({ name: "legacy", searchProvider: "google" });
    const archive = join(path, "legacy.mzar"); await exportProfile(source, "fixture-only-passphrase", archive);
    rewriteManifest(archive, profile => { delete profile.searchProviderManaged; });
    const imported = await importProfile(archive, "fixture-only-passphrase", join(path, "restored"));
    assert.equal(imported.searchProvider, "google"); assert.equal(imported.searchProviderManaged, false);
    assert.equal(getManagedSearchProvider(imported), undefined);
    const other = manager(workspace(), () => "bing").value;
    assert.equal(other.insertImported(imported).searchProviderManaged, false);
  });

  await check("unmanaged legacy strings survive archive roundtrip and database insertion", async () => {
    const { value, path } = manager(); const source = value.create({ name: "legacy" });
    const legacy = { ...source, searchProvider: "old-reserved-provider", searchProviderManaged: undefined };
    const archive = join(path, "reserved.mzar"); await exportProfile(legacy, "fixture-only-passphrase", archive);
    const restored = await importProfile(archive, "fixture-only-passphrase", join(path, "restored"), { idTaken: () => true });
    assert.equal(restored.searchProvider, "old-reserved-provider"); assert.equal(restored.searchProviderManaged, false);
    assert.equal(value.insertImported(restored).searchProvider, "old-reserved-provider");
  });

  await check("managed archives with invalid providers or markers fail before extraction or insertion", async () => {
    for (const mutate of [
      (profile: Record<string, unknown>) => { profile.searchProvider = "baidu"; },
      (profile: Record<string, unknown>) => { delete profile.searchProvider; },
      (profile: Record<string, unknown>) => { profile.searchProviderManaged = "true"; },
    ]) {
      const { value, path } = manager(); const source = value.create({ name: "source" });
      const archive = join(path, "bad.mzar"); await exportProfile(source, "fixture-only-passphrase", archive); rewriteManifest(archive, mutate);
      const destination = join(path, "restored");
      await assert.rejects(importProfile(archive, "fixture-only-passphrase", destination), /SEARCH_(PROVIDER|MANAGEMENT)_INVALID/);
      assert.equal(existsSync(destination), false);
    }
    const { value, path } = manager(); const source = value.create({ name: "source" });
    assert.throws(() => value.insertImported({ ...source, id: "bad", dataDir: join(path, "bad"), searchProvider: "baidu" }), /SEARCH_PROVIDER_INVALID/);
    assert.equal(existsSync(join(path, "bad")), false); assert.equal(value.list().length, 1);
    assert.throws(() => getManagedSearchProvider({ searchProvider: "bad", searchProviderManaged: true }), /SEARCH_PROVIDER_INVALID/);
  });
}

app.whenReady().then(async () => {
  let failure: string | undefined;
  try { await run(); } catch (error) { failure = error instanceof Error ? error.stack : String(error); console.error(failure); }
  finally {
    for (const value of managers) { try { value.close(); } catch { /* Some cases deliberately reopen the database. */ } }
    writeFileSync(output, JSON.stringify({ result: failure ? "FAIL" : "PASS", checks, failure, runtime: { electron: process.versions.electron, node: process.versions.node, modules: process.versions.modules } }, null, 2));
    app.exit(failure ? 1 : 0);
  }
});
