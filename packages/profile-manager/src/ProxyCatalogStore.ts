import type Database from "better-sqlite3";
import { VlessCatalog } from "./VlessCatalog.js";
import { randomUUID } from "node:crypto";
import { assertProxyRole, networkError, normalizeProxyEndpoint } from "@multizen/types";
import type { ArchivedProxy, CatalogProxyInput, CatalogProxySummary, ProfileNetwork, ProxyEndpoint, ProxyUsage } from "@multizen/types";

/** Host supplies OS-backed encryption. This package never stores a fallback key. */
export interface ProxySecretCodec { encrypt(value: string): Buffer; decrypt(value: Buffer): string; }
interface Row {
  id: string; revision: number; name: string; protocol: ProxyEndpoint["type"]; host: string;
  port: number; secret: Buffer | null; created_at: string; updated_at: string;
}

export class ProxyCatalogStore {
  readonly vless: VlessCatalog;
  private externalUsage: (id: string) => ProxyUsage[] = () => [];
  private changed: (id: string) => void = () => {};

  constructor(private readonly db: Database.Database, private readonly secrets?: ProxySecretCodec) {
    db.exec(`CREATE TABLE IF NOT EXISTS proxy_catalog (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, name TEXT NOT NULL,
      protocol TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL,
      secret BLOB, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    this.vless=new VlessCatalog(db,secrets,()=>this.changed(""));
  }

  setExternalUsageProvider(provider: (id: string) => ProxyUsage[]): void { this.externalUsage = provider; }
  onChanged(callback: (id: string) => void): void { this.changed = callback; }
  list(): CatalogProxySummary[] {
    return (this.db.prepare("SELECT * FROM proxy_catalog WHERE protocol!='vless' ORDER BY updated_at DESC, id").all() as Row[]).map(row => this.summary(row));
  }
  get(id: string): CatalogProxySummary { return this.summary(this.row(id)); }
  preview(input: CatalogProxyInput, id?: string): ProxyEndpoint { return this.normalize(input, id ? this.resolve(id) : undefined).endpoint; }
  /** Main-process use only. Never return this value through ordinary IPC/MCP. */
  resolve(id: string): ProxyEndpoint {
    const row = this.row(id);
    let auth: { username?: string; password?: string } = {};
    if (row.secret) {
      if (!this.secrets) throw networkError("PROXY_SECRET_UNAVAILABLE");
      try { auth = JSON.parse(this.secrets.decrypt(row.secret)); }
      catch { throw networkError("PROXY_SECRET_UNAVAILABLE"); }
    }
    return normalizeProxyEndpoint({ type: row.protocol, host: row.host, port: row.port, ...auth });
  }

  create(input: CatalogProxyInput): CatalogProxySummary {
    const normalized = this.normalize(input);
    const id = randomUUID();
    const now = new Date().toISOString();
    const secret = this.encryptAuth(normalized.endpoint);
    this.db.prepare(`INSERT INTO proxy_catalog (id,revision,name,protocol,host,port,secret,created_at,updated_at)
      VALUES (?,1,?,?,?,?,?,?,?)`).run(id, normalized.name, normalized.endpoint.type, normalized.endpoint.host, normalized.endpoint.port, secret, now, now);
    return this.get(id);
  }

  update(id: string, revision: number, input: CatalogProxyInput): CatalogProxySummary {
    const result = this.db.transaction(() => {
      const current = this.row(id);
      if (current.revision !== revision) throw networkError("PROXY_REVISION_CONFLICT");
      const prior = this.resolve(id);
      const normalized = this.normalize(input, prior);
      const nextSummary = { type: normalized.endpoint.type, hasAuth: !!normalized.endpoint.username };
      // Editing a shared proxy cannot invalidate any already-saved role.
      for (const usage of this.usage(id)) assertProxyRole(nextSummary, usage.role === "upstream" || usage.kind === "application" ? "upstream" : "exit");
      this.db.prepare(`UPDATE proxy_catalog SET revision=revision+1,name=?,protocol=?,host=?,port=?,secret=?,updated_at=? WHERE id=? AND revision=?`)
        .run(normalized.name, normalized.endpoint.type, normalized.endpoint.host, normalized.endpoint.port, this.encryptAuth(normalized.endpoint), new Date().toISOString(), id, revision);
      for (const row of this.db.prepare("SELECT network_config FROM profiles WHERE network_config IS NOT NULL").all() as { network_config: string }[]) this.validateNetwork(JSON.parse(row.network_config));
      // Invalidate profile geo evidence within the same SQLite transaction.
      for (const usage of this.profileUsage(id)) this.db.prepare("UPDATE profiles SET proxy_country=NULL WHERE id=?").run(usage.id);
      return this.get(id);
    })();
    this.changed(id);
    return result;
  }

  delete(id: string, revision: number): void {
    this.db.transaction(() => {
      if (this.row(id).revision !== revision) throw networkError("PROXY_REVISION_CONFLICT");
      if (this.usage(id).length) throw networkError("PROXY_IN_USE");
      this.db.prepare("DELETE FROM proxy_catalog WHERE id=?").run(id);
    })();
    this.changed(id);
  }

  usage(id: string): ProxyUsage[] { return [...this.profileUsage(id), ...this.externalUsage(id)]; }
  validateNetwork(network: ProfileNetwork): void {
    if (network.mode === "profile") assertProxyRole(this.get(network.proxyId), "exit");
    if (network.mode === "chain") {
      assertProxyRole(this.get(network.exitProxyId), "exit");
      if (network.upstream.source === "catalog") {
        const a = this.get(network.upstream.proxyId);
        const b = this.get(network.exitProxyId);
        assertProxyRole(a, "upstream");
        if (a.host === b.host && a.port === b.port) throw networkError("NETWORK_LOOP");
      }
    }
  }

  archive(ids: string[]): ArchivedProxy[] { return [...new Set(ids)].map(id => ({ id, name: this.get(id).name, endpoint: this.resolve(id) })); }

  private profileUsage(id: string): ProxyUsage[] {
    const rows = this.db.prepare("SELECT id,name,network_config FROM profiles WHERE network_config IS NOT NULL").all() as { id: string; name: string; network_config: string }[];
    const result: ProxyUsage[] = [];
    for (const row of rows) {
      let n: ProfileNetwork;
      try { n = JSON.parse(row.network_config); } catch { throw networkError("NETWORK_INVALID"); }
      if (n.mode === "profile" && n.proxyId === id) result.push({ kind: "profile", id: row.id, name: row.name, role: "exit" });
      if (n.mode === "chain") {
        if (n.exitProxyId === id) result.push({ kind: "profile", id: row.id, name: row.name, role: "exit" });
        if (n.upstream.source === "catalog" && n.upstream.proxyId === id) result.push({ kind: "profile", id: row.id, name: row.name, role: "upstream" });
      }
    }
    return result;
  }
  private row(id: string): Row {
    const row = this.db.prepare("SELECT * FROM proxy_catalog WHERE id=? AND protocol!='vless'").get(id) as Row | undefined;
    if (!row) throw networkError("PROXY_NOT_FOUND");
    return row;
  }
  private summary(row: Row): CatalogProxySummary {
    return { id: row.id, revision: row.revision, name: row.name, type: row.protocol, host: row.host,
      port: row.port, hasAuth: !!row.secret, createdAt: row.created_at, updatedAt: row.updated_at };
  }
  private normalize(input: CatalogProxyInput, previous?: ProxyEndpoint): { name: string; endpoint: ProxyEndpoint } {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["name", "type", "host", "port", "username", "password", "clearAuth"].includes(key))) throw networkError("PROXY_CONFIG_INVALID");
    if (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 120 || /[\x00-\x1f\x7f]/.test(input.name)) throw networkError("PROXY_CONFIG_INVALID");
    if (input.clearAuth !== undefined && typeof input.clearAuth !== "boolean") throw networkError("PROXY_CONFIG_INVALID");
    if (input.clearAuth && (input.username || input.password)) throw networkError("PROXY_CONFIG_INVALID");
    const endpoint = normalizeProxyEndpoint({ type: input.type, host: input.host, port: input.port,
      username: input.clearAuth ? undefined : input.username || previous?.username,
      password: input.clearAuth ? undefined : input.password || previous?.password });
    return { name: input.name.trim(), endpoint };
  }
  private encryptAuth(endpoint: ProxyEndpoint): Buffer | null {
    if (!endpoint.username) return null;
    if (!this.secrets) throw networkError("PROXY_SECRET_UNAVAILABLE");
    try {
      const plain = JSON.stringify({ username: endpoint.username, password: endpoint.password ?? "" });
      const encrypted = this.secrets.encrypt(plain);
      if (!encrypted.length || this.secrets.decrypt(encrypted) !== plain) throw new Error();
      return encrypted;
    } catch { throw networkError("PROXY_SECRET_UNAVAILABLE"); }
  }
}
