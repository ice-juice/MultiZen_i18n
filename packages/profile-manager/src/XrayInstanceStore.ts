import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { networkError, networkInstanceId } from "@multizen/types";
import type { XrayInstance, VlessInput, XrayCreateResult } from "@multizen/types";
import type { VlessCatalog } from "./VlessCatalog.js";
export class XrayInstanceStore {
  externalUsage: (id: string) => boolean = () => false;
  constructor(
    private db: Database.Database,
    private nodes: VlessCatalog,
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS xray_instances(id TEXT PRIMARY KEY,name TEXT NOT NULL,proxy_id TEXT NOT NULL,revision INTEGER NOT NULL,enabled INTEGER NOT NULL DEFAULT 0)",
    );
  }
  list(): XrayInstance[] {
    return (
      this.db.prepare("SELECT id FROM xray_instances ORDER BY rowid").all() as { id: string }[]
    ).map((r) => this.get(r.id));
  }
  get(id: string): XrayInstance {
    const r = this.db.prepare("SELECT * FROM xray_instances WHERE id=?").get(id) as any;
    if (!r) throw networkError("XRAY_NOT_FOUND");
    return {
      id: r.id,
      name: r.name,
      proxyId: r.proxy_id,
      revision: r.revision,
      enabled: !!r.enabled,
    };
  }
  create(name: string, proxyId: string, independent = false): XrayInstance {
    if (typeof name !== "string" || !name.trim() || name.length > 120 || /[\x00-\x1f]/.test(name))
      throw networkError("VLESS_INVALID");
    this.nodes.get(proxyId);
    if (!independent) {
      const existing = this.list().find(instance => this.nodes.sameConnection(instance.proxyId, proxyId));
      if (existing) return existing;
    }
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO xray_instances(id,name,proxy_id,revision,enabled) VALUES(?,?,?,1,0)")
      .run(id, name.trim(), proxyId);
    return this.get(id);
  }
  createConfigured(input: VlessInput, independent = false): XrayCreateResult {
    if (typeof independent !== "boolean") throw networkError("VLESS_INVALID");
    return this.db.transaction(() => {
      const existingNode = this.nodes.findEquivalent(input);
      const node = existingNode ?? this.nodes.create(input);
      const existingInstance = this.list().find(instance => this.nodes.sameConnection(instance.proxyId, node.id));
      if (existingInstance && !independent) return { instance: existingInstance, nodeReused: true, instanceReused: true };
      return { instance: this.create(input.name, node.id, true), nodeReused: !!existingNode, instanceReused: false };
    })();
  }
  setEnabled(id: string, enabled: boolean): void {
    this.get(id);
    this.db.prepare("UPDATE xray_instances SET enabled=? WHERE id=?").run(enabled ? 1 : 0, id);
  }
  references(id: string): { id: string; name: string }[] {
    return (
      this.db
        .prepare("SELECT id,name,network_config FROM profiles WHERE network_config IS NOT NULL")
        .all() as any[]
    )
      .filter((r) => networkInstanceId(JSON.parse(r.network_config)) === id)
      .map((r) => ({ id: r.id, name: r.name }));
  }
  delete(id: string): void {
    const r = this.get(id);
    if (r.enabled || this.references(id).length || this.externalUsage(id))
      throw networkError("XRAY_IN_USE");
    this.db.prepare("DELETE FROM xray_instances WHERE id=?").run(id);
  }
}
