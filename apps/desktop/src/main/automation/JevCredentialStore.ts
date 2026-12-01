import * as fs from "node:fs";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";

export interface JevSecretCodec {
  isEncryptionAvailable(): boolean;
  encrypt(value: string): Buffer;
  decrypt(value: Buffer): string;
}

export type JevCredentialReason = "JEV_KEY_MISSING" | "JEV_KEY_UNREADABLE" | "JEV_ENCRYPTION_UNAVAILABLE";
export interface JevCredentialTest {
  status: "passed" | "failed";
  checkedAt: string;
  reasonCode?: "JEV_AUTH_FAILED" | "JEV_NETWORK_UNAVAILABLE" | "JEV_UNAVAILABLE";
}
export interface JevCredentialStatus {
  configured: boolean;
  readable: boolean;
  credentialRevision: string;
  lastTest: JevCredentialTest | null;
  reason?: JevCredentialReason;
}
export interface JevCredentialChange {
  reason: "saved" | "deleted";
  previousCredentialRevision: string;
  status: JevCredentialStatus;
}
interface CredentialRecord {
  schemaVersion: 1;
  credentialRevision: string;
  encryptedKey: string | null;
  lastTest: JevCredentialTest | null;
}
type ReadRecord = { record: CredentialRecord } | { reason: JevCredentialReason; revision: string; configured: boolean };

/** Main-process-only store. No plaintext getter, environment discovery or networking. */
export class JevCredentialStore {
  private writes: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<(event: JevCredentialChange) => void>();

  constructor(private readonly filePath: string, private readonly codec: JevSecretCodec) {}

  status(): JevCredentialStatus {
    const loaded = this.read();
    if (!("record" in loaded)) return {
      configured: loaded.configured, readable: false, credentialRevision: loaded.revision,
      lastTest: null, reason: loaded.reason,
    };
    const record = loaded.record;
    if (record.encryptedKey === null) return {
      configured: false, readable: false, credentialRevision: record.credentialRevision,
      lastTest: null, reason: "JEV_KEY_MISSING",
    };
    if (!this.encryptionAvailable()) return {
      configured: true, readable: false, credentialRevision: record.credentialRevision,
      lastTest: cloneTest(record.lastTest), reason: "JEV_ENCRYPTION_UNAVAILABLE",
    };
    try {
      validateKey(this.codec.decrypt(Buffer.from(record.encryptedKey, "base64")));
      return { configured: true, readable: true, credentialRevision: record.credentialRevision, lastTest: cloneTest(record.lastTest) };
    } catch {
      return { configured: true, readable: false, credentialRevision: record.credentialRevision, lastTest: cloneTest(record.lastTest), reason: "JEV_KEY_UNREADABLE" };
    }
  }

  save(value: string): Promise<JevCredentialStatus> {
    // Capture before queueing so callers cannot mutate a later operation.
    let key: string;
    try { key = validateKey(value); } catch (error) { return Promise.reject(error); }
    return this.enqueue(() => {
      if (!this.encryptionAvailable()) throw credentialError("JEV_ENCRYPTION_UNAVAILABLE");
      let encrypted: Buffer;
      try {
        encrypted = this.codec.encrypt(key);
        if (!Buffer.isBuffer(encrypted) || encrypted.length === 0 || this.codec.decrypt(encrypted) !== key) throw new Error();
      } catch { throw credentialError("JEV_ENCRYPTION_UNAVAILABLE"); }
      const previous = this.status();
      const record: CredentialRecord = { schemaVersion: 1, credentialRevision: randomUUID(), encryptedKey: encrypted.toString("base64"), lastTest: null };
      this.persist(record);
      const status = this.status();
      this.emit({ reason: "saved", previousCredentialRevision: previous.credentialRevision, status });
      return status;
    });
  }

  delete(): Promise<JevCredentialStatus> {
    return this.enqueue(() => {
      const previous = this.status();
      if (!previous.configured && previous.reason === "JEV_KEY_MISSING") return previous;
      // A tombstone retains the new revision across application restarts.
      const record: CredentialRecord = { schemaVersion: 1, credentialRevision: randomUUID(), encryptedKey: null, lastTest: null };
      this.persist(record);
      const status = this.status();
      this.emit({ reason: "deleted", previousCredentialRevision: previous.credentialRevision, status });
      return status;
    });
  }

  /** Only the current key's explicit connection test may update its metadata. */
  recordTest(expectedRevision: string, result: JevCredentialTest): Promise<boolean> {
    let captured: JevCredentialTest;
    try { captured = validateTest(result); } catch (error) { return Promise.reject(error); }
    return this.enqueue(() => {
      const loaded = this.read();
      if (!("record" in loaded) || loaded.record.credentialRevision !== expectedRevision || loaded.record.encryptedKey === null) return false;
      this.persist({ ...loaded.record, lastTest: captured });
      return true;
    });
  }

  /** Plaintext exists only in a trusted host callback, never a returned DTO. */
  withCredential<T>(expectedRevision: string, use: (credential: { apiKey: string; credentialRevision: string }) => T): T {
    const loaded = this.read();
    if (!("record" in loaded)) throw credentialError(loaded.reason);
    const record = loaded.record;
    if (record.credentialRevision !== expectedRevision) throw credentialError("JEV_CREDENTIAL_CHANGED");
    if (record.encryptedKey === null) throw credentialError("JEV_KEY_MISSING");
    if (!this.encryptionAvailable()) throw credentialError("JEV_ENCRYPTION_UNAVAILABLE");
    let apiKey: string;
    try { apiKey = validateKey(this.codec.decrypt(Buffer.from(record.encryptedKey, "base64"))); }
    catch { throw credentialError("JEV_KEY_UNREADABLE"); }
    return use({ apiKey, credentialRevision: record.credentialRevision });
  }

  onChanged(listener: (event: JevCredentialChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private encryptionAvailable(): boolean {
    try { return this.codec.isEncryptionAvailable() === true; } catch { return false; }
  }

  private read(): ReadRecord {
    let contents: string;
    try {
      if (!fs.existsSync(this.filePath)) return { reason: "JEV_KEY_MISSING", revision: "none", configured: false };
      if (fs.statSync(this.filePath).size > 128 * 1024) return { reason: "JEV_KEY_UNREADABLE", revision: "invalid", configured: true };
      contents = fs.readFileSync(this.filePath, "utf8");
    } catch { return { reason: "JEV_KEY_UNREADABLE", revision: "unreadable", configured: true }; }
    try {
      const record: unknown = JSON.parse(contents);
      if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error();
      const value = record as Record<string, unknown>;
      if (value.schemaVersion !== 1 || typeof value.credentialRevision !== "string" || !/^[a-f0-9-]{36}$/.test(value.credentialRevision)
        || (value.encryptedKey !== null && (typeof value.encryptedKey !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.encryptedKey) || value.encryptedKey.length === 0))
        || Object.keys(value).some(key => !["schemaVersion", "credentialRevision", "encryptedKey", "lastTest"].includes(key))) throw new Error();
      const lastTest = value.lastTest == null ? null : validateTest(value.lastTest);
      return { record: { schemaVersion: 1, credentialRevision: value.credentialRevision, encryptedKey: value.encryptedKey as string | null, lastTest } };
    } catch {
      return { reason: "JEV_KEY_UNREADABLE", revision: `invalid-${createHash("sha256").update(contents).digest("hex").slice(0, 16)}`, configured: true };
    }
  }

  private persist(record: CredentialRecord): void {
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(dirname(this.filePath), { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify(record), { encoding: "utf8", mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, this.filePath);
    } catch { throw credentialError("JEV_KEY_SAVE_FAILED"); }
    finally { try { fs.unlinkSync(temporary); } catch { /* rename consumed it or no file was created */ } }
  }

  private enqueue<T>(run: () => T): Promise<T> {
    const result = this.writes.then(run);
    this.writes = result.then(() => {}, () => {});
    return result;
  }

  private emit(event: JevCredentialChange): void {
    for (const listener of this.listeners) {
      try { listener({ ...event, status: { ...event.status, lastTest: cloneTest(event.status.lastTest) } }); }
      catch { /* credential has already committed; do not turn success into a partial failure */ }
    }
  }
}

function credentialError(code: string): Error & { code: string; errorCode: string } {
  return Object.assign(new Error(code), { code, errorCode: code });
}

function validateKey(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw credentialError("JEV_KEY_EMPTY");
  const key = value.trim();
  if (key.length > 16_384 || /\s/.test(key)) throw credentialError("JEV_KEY_INVALID");
  return key;
}

function validateTest(value: unknown): JevCredentialTest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw credentialError("JEV_TEST_INVALID");
  const test = value as Record<string, unknown>;
  if ((test.status !== "passed" && test.status !== "failed") || typeof test.checkedAt !== "string" || !Number.isFinite(Date.parse(test.checkedAt))
    || (test.reasonCode !== undefined && !["JEV_AUTH_FAILED", "JEV_NETWORK_UNAVAILABLE", "JEV_UNAVAILABLE"].includes(String(test.reasonCode)))
    || Object.keys(test).some(key => !["status", "checkedAt", "reasonCode"].includes(key))) throw credentialError("JEV_TEST_INVALID");
  return { status: test.status, checkedAt: new Date(test.checkedAt).toISOString(), ...(test.reasonCode ? { reasonCode: test.reasonCode as JevCredentialTest["reasonCode"] } : {}) };
}

function cloneTest(value: JevCredentialTest | null): JevCredentialTest | null { return value ? { ...value } : null; }
