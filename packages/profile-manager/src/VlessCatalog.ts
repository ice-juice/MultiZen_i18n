import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { networkError, normalizeVless } from "@multizen/types";
import type { VlessInput, VlessNode, VlessSummary } from "@multizen/types";
import type { ProxySecretCodec } from "./ProxyCatalogStore.js";

/** VLESS view over the same proxy_catalog; never a second mutable node list. */
export class VlessCatalog {
  checkEncryption(): void {
    this.encrypt(randomUUID());
  }
  constructor(
    private db: Database.Database,
    private secrets: ProxySecretCodec | undefined,
    private changed: () => void,
  ) {
    const cols = db.prepare("PRAGMA table_info(proxy_catalog)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "config"))
      db.exec("ALTER TABLE proxy_catalog ADD COLUMN config TEXT");
  }
  list(): VlessSummary[] {
    return (
      this.db
        .prepare("SELECT id FROM proxy_catalog WHERE protocol='vless' ORDER BY updated_at DESC")
        .all() as { id: string }[]
    ).map((r) => this.get(r.id));
  }
  get(id: string): VlessSummary {
    const r = this.row(id);
    return {
      id: r.id,
      revision: r.revision,
      name: r.name,
      type: "vless",
      host: r.host,
      port: r.port,
      hasAuth: true,
      vless: JSON.parse(r.config),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }
  resolve(id: string): VlessNode {
    const r = this.row(id);
    if (!this.secrets) throw networkError("PROXY_SECRET_UNAVAILABLE");
    try {
      const uuid = JSON.parse(this.secrets.decrypt(r.secret)).uuid;
      const summary = this.get(id);
      const clean = normalizeVless({
        name: r.name,
        type: "vless",
        host: r.host,
        port: r.port,
        vless: summary.vless,
        uuid,
      });
      return { ...summary, ...clean };
    } catch {
      throw networkError("PROXY_SECRET_UNAVAILABLE");
    }
  }
  create(input: VlessInput): VlessSummary {
    const c = normalizeVless(input);
    const id = randomUUID(),
      now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO proxy_catalog(id,revision,name,protocol,host,port,secret,config,created_at,updated_at) VALUES(?,1,?,'vless',?,?,?,?,?,?)",
      )
      .run(id, c.name, c.host, c.port, this.encrypt(c.uuid), JSON.stringify(c.vless), now, now);
    this.changed();
    return this.get(id);
  }
  update(id: string, revision: number, input: VlessInput): VlessSummary {
    this.db.transaction(() => {
      if (this.get(id).revision !== revision) throw networkError("PROXY_REVISION_CONFLICT");
      const c = normalizeVless(input, this.resolve(id).uuid);
      this.db
        .prepare(
          "UPDATE proxy_catalog SET revision=revision+1,name=?,host=?,port=?,secret=?,config=?,updated_at=? WHERE id=?",
        )
        .run(
          c.name,
          c.host,
          c.port,
          this.encrypt(c.uuid),
          JSON.stringify(c.vless),
          new Date().toISOString(),
          id,
        );
    })();
    this.changed();
    return this.get(id);
  }
  delete(id: string, revision: number): void {
    this.db.transaction(() => {
      if (this.get(id).revision !== revision) throw networkError("PROXY_REVISION_CONFLICT");
      if (this.db.prepare("SELECT id FROM xray_instances WHERE proxy_id=? LIMIT 1").get(id))
        throw networkError("PROXY_IN_USE");
      this.db.prepare("DELETE FROM proxy_catalog WHERE id=?").run(id);
    })();
    this.changed();
  }
  private row(id: string): any {
    const r = this.db
      .prepare("SELECT * FROM proxy_catalog WHERE id=? AND protocol='vless'")
      .get(id);
    if (!r) throw networkError("PROXY_NOT_FOUND");
    return r;
  }
  private encrypt(uuid: string): Buffer {
    if (!this.secrets) throw networkError("PROXY_SECRET_UNAVAILABLE");
    try {
      const plain = JSON.stringify({ uuid });
      const result = this.secrets.encrypt(plain);
      if (!result.length || this.secrets.decrypt(result) !== plain) throw Error();
      return result;
    } catch {
      throw networkError("PROXY_SECRET_UNAVAILABLE");
    }
  }
}
