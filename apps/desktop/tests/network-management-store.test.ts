import { afterEach, expect, it } from "vitest";
import Database from "better-sqlite3";
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { ProxyCatalogStore } from "../../../packages/profile-manager/src/ProxyCatalogStore";
import { XrayInstanceStore } from "../../../packages/profile-manager/src/XrayInstanceStore";
import type { VlessInput } from "@multizen/types";

const databases: Database.Database[] = [];
afterEach(() => databases.splice(0).forEach(db => db.close()));
const input: VlessInput = { type: "vless", name: "Seattle", host: "node.example", port: 443,
  uuid: "a6e30136-b46b-486f-b650-59f3c3bb9b0e", vless: { version: 1, transport: "tcp", security: "tls", serverName: "tls.example", fingerprint: "chrome", flow: "", alpn: [] } };
function fixture() {
  const db = new Database(":memory:"); databases.push(db);
  db.exec("CREATE TABLE profiles(id TEXT PRIMARY KEY,name TEXT,network_config TEXT)");
  const key = randomBytes(32);
  const nodes = new ProxyCatalogStore(db, {
    encrypt(text) { const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv); const encrypted = Buffer.concat([cipher.update(text), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), encrypted]); },
    decrypt(bytes) { const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12)); decipher.setAuthTag(bytes.subarray(12, 28)); return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(); },
  }).vless;
  return { db, nodes, instances: new XrayInstanceStore(db, nodes) };
}
it("reuses normalized credentials and connections without changing existing names or creating another entry", () => {
  const { nodes, instances } = fixture();
  const first = instances.createConfigured(input);
  const duplicate = instances.createConfigured({ ...input, name: "Another label", host: "NODE.EXAMPLE.", uuid: input.uuid!.toUpperCase(), vless: { ...input.vless, serverName: "TLS.EXAMPLE." } });
  expect(duplicate).toMatchObject({ instance: first.instance, instanceReused: true, nodeReused: true });
  expect(nodes.list()).toHaveLength(1); expect(instances.list()).toHaveLength(1);
  expect(JSON.stringify(duplicate)).not.toContain(input.uuid);
});
it.each(["credential", "sni", "transport", "port", "fingerprint"])("keeps distinct %s connections at the same server", kind => {
  const { nodes, instances } = fixture(); instances.createConfigured(input);
  const second = structuredClone(input);
  if (kind === "credential") second.uuid = "b6e30136-b46b-486f-b650-59f3c3bb9b0e";
  if (kind === "sni") second.vless.serverName = "other.example";
  if (kind === "transport") second.vless = { ...second.vless, transport: "ws", wsHost: "web.example", wsPath: "/vless", alpn: ["http/1.1"] };
  if (kind === "port") second.port = 8443;
  if (kind === "fingerprint") second.vless.fingerprint = "firefox";
  expect(instances.createConfigured(second).instanceReused).toBe(false);
  expect(nodes.list()).toHaveLength(2); expect(instances.list()).toHaveLength(2);
});
it("allows an explicit independent runtime while reusing the same node configuration", () => {
  const { nodes, instances } = fixture(); const first = instances.createConfigured(input);
  const second = instances.createConfigured({ ...input, name: "Independent" }, true);
  expect(second.instance.id).not.toBe(first.instance.id); expect(second.instance.proxyId).toBe(first.instance.proxyId);
  expect(nodes.list()).toHaveLength(1); expect(instances.list()).toHaveLength(2);
  expect(second.instance.enabled).toBe(false);
});
it("rolls back the new node if instance persistence fails", () => {
  const { db, nodes, instances } = fixture();
  db.exec("CREATE TRIGGER reject_test_instance BEFORE INSERT ON xray_instances BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  expect(() => instances.createConfigured(input)).toThrow("fixture failure");
  expect(nodes.list()).toEqual([]); expect(instances.list()).toEqual([]);
});
it("rejects duplicate edits while preserving revision, ciphertext and active references", () => {
  const { db, nodes, instances } = fixture(); const first = instances.createConfigured(input);
  const other = instances.createConfigured({ ...input, uuid: "b6e30136-b46b-486f-b650-59f3c3bb9b0e" });
  const before = nodes.resolve(other.instance.proxyId);
  expect(() => nodes.update(before.id, before.revision, input)).toThrow("VLESS_DUPLICATE");
  expect(nodes.resolve(before.id)).toEqual(before);
  db.prepare("INSERT INTO profiles VALUES(?,?,?)").run("profile", "Environment", JSON.stringify({ version: 1, mode: "xray", instanceId: first.instance.id }));
  expect(() => instances.delete(first.instance.id)).toThrow("XRAY_IN_USE");
  expect(() => nodes.delete(first.instance.proxyId, 1)).toThrow("PROXY_IN_USE");
});
