import assert from "node:assert/strict";
import { app, safeStorage } from "electron";
import Database from "better-sqlite3";
import { join } from "node:path";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { ProfileManager, exportProfile, importProfile } from "@multizen/profile-manager";
import { normalizeProfileNetwork, normalizeProxyEndpoint } from "@multizen/types";
import type { ProfileNetwork } from "@multizen/types";

const root = process.env.MULTIZEN_NETWORK_STORE_TEST_DATA!;
assert.ok(root);
app.setPath("userData", root);
const checks: string[] = [];
const codec = { encrypt: (s: string) => safeStorage.encryptString(s), decrypt: (b: Buffer) => safeStorage.decryptString(b) };
const code = (expected: string) => (error: unknown) => (error as { errorCode?: string })?.errorCode === expected;
async function main() {
  await app.whenReady();
  assert.ok(safeStorage.isEncryptionAvailable(), "Real OS encryption required for this acceptance");
  const dbPath = join(root, "profiles.db");
  const settingsPath = join(root, "settings.json");
  await writeFile(settingsPath, '{"appProxyMode":"direct"}');
  // Existing pre-network database with committed WAL data, left open during migration.
  const legacyDb = new Database(dbPath); legacyDb.pragma("journal_mode = WAL");
  legacyDb.exec("CREATE TABLE profiles (id TEXT PRIMARY KEY,name TEXT NOT NULL,notes TEXT,tags TEXT NOT NULL DEFAULT '[]',proxy TEXT,fingerprint TEXT NOT NULL,data_dir TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,last_opened_at TEXT)");
  const upgrading = new ProfileManager({ dbPath, profilesRoot: join(root, "profiles"), proxySecrets: codec, migrationSettingsPath: settingsPath });
  legacyDb.close(); upgrading.close();
  const backups = await readdir(join(root, "backups")); assert.equal(backups.length, 1);
  const backupPath = join(root, "backups", backups[0]!);
  const snapshot = new Database(join(backupPath, "profiles.db"), { readonly: true });
  assert.equal((snapshot.prepare("PRAGMA table_info(profiles)").all() as { name: string }[]).some(c => c.name === "network_config"), false); snapshot.close();
  assert.equal(await readFile(join(backupPath, "settings.json"), "utf8"), '{"appProxyMode":"direct"}');
  const manager = new ProfileManager({ dbPath, profilesRoot: join(root, "profiles"), proxySecrets: codec });
  assert.equal((await readdir(join(root, "backups"))).length, 1);
  checks.push("legacy schema and settings are backed up before migration; reopen does not repeat the migration");
  const direct = manager.create({ name: "legacy-direct" });
  const legacy = manager.create({ name: "legacy-proxy", proxy: { type: "socks5", host: "exit.test", port: 1080, username: "fixture-user", password: "fixture-password" } });
  assert.equal(manager.get(direct.id)?.network, undefined);
  const adopted = manager.adoptLegacyProxy(legacy.id, "Imported exit");
  assert.equal(adopted.proxy, undefined);
  assert.equal(adopted.network?.mode, "profile");
  const bId = (adopted.network as { proxyId: string }).proxyId;
  const b = manager.proxies.get(bId);
  assert.equal(b.hasAuth, true);
  assert.equal("password" in b, false);
  assert.equal("username" in b, false);
  assert.equal(manager.proxies.resolve(bId).password, "fixture-password");
  const inspect = new Database(dbPath);
  const encrypted = (inspect.prepare("SELECT secret FROM proxy_catalog WHERE id=?").get(bId) as { secret: Buffer }).secret;
  assert.ok(Buffer.isBuffer(encrypted));
  assert.equal(encrypted.includes(Buffer.from("fixture-password")), false);
  assert.equal((inspect.prepare("SELECT proxy FROM profiles WHERE id=?").get(legacy.id) as { proxy: null }).proxy, null);
  checks.push("legacy route preserved; adoption atomically replaces inline credentials with an OS-encrypted catalog reference");

  const a = manager.proxies.create({ name: "front", type: "https", host: "front.test", port: 443 });
  const route: ProfileNetwork = { version: 1, mode: "chain", upstream: { source: "catalog", proxyId: a.id }, exitProxyId: bId };
  const p = manager.create({ name: "chain", network: route });
  assert.deepEqual(manager.get(p.id)?.network, route);
  assert.deepEqual(manager.list().find(item => item.id === p.id)?.network, route);
  assert.equal(manager.proxies.usage(a.id)[0]?.role, "upstream");
  assert.throws(() => manager.proxies.delete(a.id, a.revision), code("PROXY_IN_USE"));
  assert.throws(() => manager.proxies.update(a.id, a.revision, { name: "invalid", type: "https", host: a.host, port: a.port, username: "u", password: "p" }), code("PROXY_UPSTREAM_AUTH_UNSUPPORTED"));
  assert.throws(() => manager.proxies.update(a.id, a.revision, { name: "loop", type: "http", host: b.host, port: b.port }), code("NETWORK_LOOP"));
  assert.equal(manager.proxies.get(a.id).revision, 1);
  manager.setProxyCountry(p.id, "us");
  const a2 = manager.proxies.update(a.id, a.revision, { name: "front changed", type: "http", host: "other.test", port: 8080 });
  assert.equal(a2.revision, 2);
  assert.equal(manager.get(p.id)?.proxyCountry, undefined);
  assert.throws(() => manager.proxies.update(a.id, 1, { name: "stale", type: "http", host: "stale.test", port: 80 }), code("PROXY_REVISION_CONFLICT"));
  const b2 = manager.proxies.update(bId, b.revision, { name: "exit edited", type: b.type, host: b.host, port: b.port, username: "", password: "" });
  assert.equal(manager.proxies.resolve(bId).password, "fixture-password");
  manager.proxies.update(bId, b2.revision, { name: "exit no auth", type: b.type, host: b.host, port: b.port, clearAuth: true });
  assert.equal(manager.proxies.get(bId).hasAuth, false);
  checks.push("role restrictions, reference-protected deletion, atomic shared edits, revision conflicts and password retain/clear semantics");

  manager.update(p.id, { name: "renamed" });
  assert.deepEqual(manager.get(p.id)?.network, route);
  for (const bad of [null, {}, { version: 2, mode: "direct" }, { version: 1, mode: "xray", instanceId: "x" }, { version: 1, mode: "chain", upstream: { source: "catalog", proxyId: bId }, exitProxyId: bId }]) {
    assert.throws(() => manager.update(p.id, { network: bad as ProfileNetwork }));
    assert.deepEqual(manager.get(p.id)?.network, route);
  }
  assert.throws(() => manager.update(p.id, { proxy: { type: "http", host: "bypass.test", port: 80 } }), code("NETWORK_LEGACY_CONFLICT"));
  assert.throws(() => manager.create({ name: "missing", network: { version: 1, mode: "profile", proxyId: "missing" } }), code("PROXY_NOT_FOUND"));
  assert.throws(() => normalizeProfileNetwork({ version: 1, mode: "direct", unexpected: true }), code("NETWORK_INVALID"));
  assert.deepEqual(normalizeProxyEndpoint({ type: "socks5", host: "[::1]", port: 1080 }), { type: "socks5", host: "::1", port: 1080 });
  for (const host of ["evil.test/path", "user@host", "a b", "evil\\host", "host#fragment"]) assert.throws(() => normalizeProxyEndpoint({ type: "http", host, port: 80 }));
  checks.push("unknown/future routes and malformed addresses fail closed; unrelated profile patches preserve the saved route");

  const failure = new ProfileManager({ dbPath: join(root, "no-crypto.db"), profilesRoot: join(root, "no-crypto") });
  const old = failure.create({ name: "retain", proxy: legacy.proxy });
  assert.throws(() => failure.adoptLegacyProxy(old.id, "must rollback"), code("PROXY_SECRET_UNAVAILABLE"));
  assert.equal(failure.proxies.list().length, 0);
  assert.deepEqual(failure.get(old.id)?.proxy, legacy.proxy);
  failure.close();
  checks.push("unavailable encryption leaves legacy settings intact and rolls back adoption");

  // Restore credentials before testing the passphrase-encrypted archive.
  const latestB = manager.proxies.get(bId);
  manager.proxies.update(bId, latestB.revision, { name: b.name, type: b.type, host: b.host, port: b.port, username: "archive-user", password: "archive-secret" });
  const archive = join(root, "network.mzar");
  await exportProfile(manager.get(p.id)!, "fixture-passphrase", archive, { proxies: manager.proxies.archive([a.id, bId]) });
  const raw = await readFile(archive);
  assert.equal(raw.readUInt16BE(4), 3);
  assert.equal(raw.includes(Buffer.from("archive-secret")), false);
  await assert.rejects(importProfile(archive, "wrong", join(root, "wrong")));
  const imported = await importProfile(archive, "fixture-passphrase", join(root, "profiles"), { idTaken: id => !!manager.get(id) });
  const restored = manager.insertImportedNetwork(imported, imported.proxyArchive ?? []);
  assert.notEqual(restored.id, p.id);
  assert.equal(restored.network?.mode, "chain");
  const restoredRoute = restored.network as Extract<ProfileNetwork, { mode: "chain" }>;
  assert.notEqual(restoredRoute.exitProxyId, bId);
  assert.equal(manager.proxies.resolve(restoredRoute.exitProxyId).password, "archive-secret");
  assert.deepEqual(manager.get(p.id)?.network, route);
  const future = Buffer.from(raw); future.writeUInt16BE(4, 4);
  const futurePath = join(root, "future.mzar"); await writeFile(futurePath, future);
  await assert.rejects(importProfile(futurePath, "fixture-passphrase", join(root, "future")), /Unsupported archive version/);
  assert.throws(() => manager.insertImportedNetwork({ ...p, id: "rollback-import" }, [{ id: a.id, name: "incomplete", endpoint: manager.proxies.resolve(a.id) }]), code("NETWORK_ARCHIVE_INVALID"));
  assert.equal(manager.get("rollback-import"), null);
  checks.push("v3 encrypted archive roundtrip remaps IDs and credentials, rejects bad passphrases/future versions/incomplete proxy snapshots");
  for (const version of [1, 2]) {
    const oldArchive = await importProfile(join(process.cwd(), `tests/fixtures/network-legacy-v${version}.mzar`), "legacy-fixture", join(root, "legacy-imports"));
    assert.equal(oldArchive.name, `Legacy archive v${version}`);
    assert.equal(oldArchive.network, undefined);
    assert.equal(oldArchive.proxy?.host, "legacy.example");
    manager.insertImported(oldArchive);
  }
  checks.push("pre-change exporter v1/v2 fixtures import with their original single-proxy semantics");
  inspect.close(); manager.close();
  const reopened = new ProfileManager({ dbPath, profilesRoot: join(root, "profiles"), proxySecrets: codec });
  assert.deepEqual(reopened.get(p.id)?.network, route);
  assert.equal(reopened.proxies.resolve(restoredRoute.exitProxyId).password, "archive-secret");
  reopened.close();
  checks.push("SQLite migration is idempotent and OS-encrypted proxy credentials survive reopening");
  console.log(JSON.stringify({ result: "PASS", electron: process.versions.electron, checks }, null, 2));
}
main().then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
