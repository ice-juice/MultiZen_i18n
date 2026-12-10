import type Database from "better-sqlite3";
import type { ExtensionArtifactV2, ExtensionConfig, ExtensionJob, ExtensionLease, ExtensionLibraryEntry, ExtensionLibraryQuery } from "@multizen/types";
import { extensionError, EXTENSION_ARTIFACT_ID } from "@multizen/types";

const KINDS = new Set(["extract", "import", "export", "apply", "migrate"]);
const JOB_STATES = new Set(["queued", "running", "completed", "failed", "cancelled", "interrupted"]);
const ACTIVE_JOB_STATES = new Set(["queued", "running", "interrupted"]);
const ITEM_STATES = new Set(["queued", "running", "pending-restart", "pending", "loaded", "skipped", "failed", "cancelled"]);
const SOURCES = new Set(["profile", "file", "folder", "web-store", "bundle"]);
const LEASE_KINDS = new Set(["draft", "runtime", "job", "rollback"]);
const safeId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/.test(value);
const validTime = (value: unknown): value is string => typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));
function fail(code = "EXT_METADATA_INVALID"): never { throw extensionError(code); }
function bounded(value: unknown, max: number, empty = false): value is string {
  return typeof value === "string" && value.length <= max && (empty || value.length > 0) && !/[\x00-\x1f]/.test(value);
}
function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }

/** Validates host/portable metadata without treating a supplied signature label as proof. */
export function validateExtensionArtifact(value: unknown): ExtensionArtifactV2 {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const a = value as ExtensionArtifactV2;
  if (a.schemaVersion !== 2 || !EXTENSION_ARTIFACT_ID.test(a.artifactId) || a.digest !== a.artifactId) fail();
  if (!["chromium", "firefox"].includes(a.family) || !bounded(a.name, 512) || !bounded(a.version, 128)) fail();
  if (!Number.isSafeInteger(a.manifestVersion) || a.manifestVersion < 2 || a.manifestVersion > 3) fail();
  if (!Number.isSafeInteger(a.normalizationVersion) || a.normalizationVersion < 1 || a.normalizationVersion > 65535) fail();
  if (!Number.isSafeInteger(a.unpackedBytes) || a.unpackedBytes < 0 || a.unpackedBytes > 150 * 1024 * 1024) fail();
  if (a.format !== (a.family === "chromium" ? "chromium-directory" : "firefox-xpi")) fail();
  if (!["preserved", "new-identity", "path-dependent", "unknown"].includes(a.identityMode)) fail();
  if (!["verified", "unverified", "invalid", "not-applicable"].includes(a.signature) || typeof a.pinnedInLibrary !== "boolean") fail();
  for (const id of [a.browserExtensionId, a.sourceBrowserExtensionId]) {
    if (id === undefined) continue;
    if (!bounded(id, 255) || /[\\/:]/.test(id) || id === "." || id === "..") fail();
    if (a.family === "chromium" && !/^[a-p]{32}$/.test(id)) fail();
  }
  if (["preserved", "new-identity"].includes(a.identityMode) && !a.browserExtensionId) fail();
  if (a.sourcePackageDigest !== undefined && !EXTENSION_ARTIFACT_ID.test(a.sourcePackageDigest)) fail();
  if (!a.requirements || typeof a.requirements !== "object" || typeof a.requirements.nativeMessaging !== "boolean") fail();
  for (const v of [a.requirements.minEngineVersion, a.requirements.maxEngineVersion]) if (v !== undefined && !bounded(v, 128)) fail();
  if (!a.source || !SOURCES.has(a.source.kind) || !validTime(a.source.importedAt)) fail();
  if (a.signatureEvidence !== undefined) {
    const e = a.signatureEvidence;
    if (!e || !bounded(e.verifier, 128) || !bounded(e.engineVersion, 128) || !validTime(e.checkedAt)) fail();
  }
  if (a.signature === "verified" && !a.signatureEvidence) fail("EXT_SIGNATURE_UNVERIFIED");
  return clone({
    schemaVersion: 2, artifactId: a.artifactId, family: a.family, name: a.name,
    version: a.version, manifestVersion: a.manifestVersion, browserExtensionId: a.browserExtensionId,
    sourceBrowserExtensionId: a.sourceBrowserExtensionId, identityMode: a.identityMode,
    format: a.format, digest: a.digest, sourcePackageDigest: a.sourcePackageDigest,
    normalizationVersion: a.normalizationVersion, unpackedBytes: a.unpackedBytes,
    signature: a.signature, signatureEvidence: a.signatureEvidence ? {
      verifier: a.signatureEvidence.verifier, engineVersion: a.signatureEvidence.engineVersion, checkedAt: a.signatureEvidence.checkedAt,
    } : undefined,
    requirements: { minEngineVersion: a.requirements.minEngineVersion, maxEngineVersion: a.requirements.maxEngineVersion, nativeMessaging: a.requirements.nativeMessaging },
    pinnedInLibrary: a.pinnedInLibrary, source: { kind: a.source.kind, importedAt: a.source.importedAt },
  });
}

function validateJob(value: ExtensionJob): ExtensionJob {
  if (!value || !safeId(value.jobId) || !safeId(value.operationId) || !KINDS.has(value.kind) || !JOB_STATES.has(value.state)) fail("EXT_JOB_INVALID");
  if (!validTime(value.createdAt) || !validTime(value.updatedAt) || typeof value.cancelRequested !== "boolean") fail("EXT_JOB_INVALID");
  if (!Array.isArray(value.items) || value.items.length > 10000 || !Array.isArray(value.artifactIds) || value.artifactIds.length > 10000) fail("EXT_JOB_INVALID");
  if (value.artifactIds.some(id => !EXTENSION_ARTIFACT_ID.test(id))) fail("EXT_JOB_INVALID");
  const ids = new Set<string>();
  for (const item of value.items) {
    if (!safeId(item.itemId) || ids.has(item.itemId) || !ITEM_STATES.has(item.state)) fail("EXT_JOB_INVALID");
    ids.add(item.itemId);
    if (item.profileId !== undefined && !safeId(item.profileId)) fail("EXT_JOB_INVALID");
    if (item.artifactId !== undefined && !EXTENSION_ARTIFACT_ID.test(item.artifactId)) fail("EXT_JOB_INVALID");
    if (item.message !== undefined && !bounded(item.message, 2000, true)) fail("EXT_JOB_INVALID");
  }
  if (JSON.stringify(value).length > 5 * 1024 * 1024) fail("EXT_JOB_INVALID");
  return clone(value);
}

/** Owns metadata in the same connection and transaction domain as profiles. */
export class ExtensionLibraryRepository {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS extension_artifacts (
      artifact_id TEXT PRIMARY KEY, family TEXT NOT NULL, metadata TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS extension_artifact_sources (
      artifact_id TEXT NOT NULL REFERENCES extension_artifacts(artifact_id) ON DELETE CASCADE,
      source TEXT NOT NULL, PRIMARY KEY(artifact_id, source)
    );
    CREATE TABLE IF NOT EXISTS extension_jobs (
      job_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
      payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_extension_jobs_state ON extension_jobs(state);
    CREATE TABLE IF NOT EXISTS extension_leases (
      lease_id TEXT PRIMARY KEY, kind TEXT NOT NULL, owner_id TEXT NOT NULL,
      payload TEXT NOT NULL, expires_at TEXT
    );`);
  }

  get(artifactId: string): ExtensionArtifactV2 | null {
    if (!EXTENSION_ARTIFACT_ID.test(artifactId)) return null;
    const row = this.db.prepare("SELECT metadata,pinned FROM extension_artifacts WHERE artifact_id=?").get(artifactId) as { metadata: string; pinned: number } | undefined;
    if (!row) return null;
    return validateExtensionArtifact({ ...JSON.parse(row.metadata), pinnedInLibrary: row.pinned === 1 });
  }

  list(query: ExtensionLibraryQuery = {}): ExtensionLibraryEntry[] {
    if (query.family !== undefined && !["chromium", "firefox"].includes(query.family)) fail();
    const offset = query.offset ?? 0, limit = query.limit ?? 1000;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 10000) fail();
    const needle = (query.search ?? "").toLocaleLowerCase();
    const rows = this.db.prepare("SELECT artifact_id FROM extension_artifacts ORDER BY created_at,artifact_id").all() as { artifact_id: string }[];
    return rows.map(row => this.get(row.artifact_id)!).filter(a => (!query.family || query.family === a.family) && (!needle || `${a.name} ${a.version} ${a.browserExtensionId ?? ""}`.toLocaleLowerCase().includes(needle)))
      .map(a => this.entry(a)).sort((a,b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version) || a.artifactId.localeCompare(b.artifactId)).slice(offset, offset + limit);
  }

  upsert(value: ExtensionArtifactV2): ExtensionArtifactV2 {
    const artifact = validateExtensionArtifact(value);
    return this.db.transaction(() => {
      const previous = this.get(artifact.artifactId);
      if (previous) {
        const immutable = (a: ExtensionArtifactV2) => ({ schemaVersion: a.schemaVersion, artifactId: a.artifactId, family: a.family, name: a.name, version: a.version, manifestVersion: a.manifestVersion, browserExtensionId: a.browserExtensionId, format: a.format, digest: a.digest, normalizationVersion: a.normalizationVersion, unpackedBytes: a.unpackedBytes, requirements: a.requirements });
        if (JSON.stringify(immutable(previous)) !== JSON.stringify(immutable(artifact))) fail("EXT_CONTENT_CONFLICT");
        artifact.identityMode = previous.identityMode;
        artifact.sourceBrowserExtensionId = previous.sourceBrowserExtensionId;
        // Re-import cannot downgrade an existing native signature verdict.
        if (["verified", "invalid"].includes(previous.signature) && ["unverified", "not-applicable"].includes(artifact.signature)) {
          artifact.signature = previous.signature;
          artifact.signatureEvidence = previous.signatureEvidence;
        }
        artifact.pinnedInLibrary ||= previous.pinnedInLibrary;
      }
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO extension_artifacts(artifact_id,family,metadata,pinned,created_at,updated_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(artifact_id) DO UPDATE SET metadata=excluded.metadata,pinned=excluded.pinned,updated_at=excluded.updated_at`)
        .run(artifact.artifactId, artifact.family, JSON.stringify(artifact), artifact.pinnedInLibrary ? 1 : 0, now, now);
      this.db.prepare("INSERT OR IGNORE INTO extension_artifact_sources(artifact_id,source) VALUES(?,?)").run(artifact.artifactId, JSON.stringify(artifact.source));
      return artifact;
    }).immediate();
  }

  upsertMany(artifacts: ExtensionArtifactV2[]): ExtensionArtifactV2[] {
    if (!Array.isArray(artifacts) || artifacts.length > 1000) fail();
    return this.db.transaction(() => artifacts.map(artifact => this.upsert(artifact))).immediate();
  }

  setPinned(artifactId: string, pinned: boolean): ExtensionLibraryEntry | null {
    if (typeof pinned !== "boolean") fail();
    const artifact = this.get(artifactId);
    if (!artifact) return null;
    this.db.prepare("UPDATE extension_artifacts SET pinned=?,updated_at=? WHERE artifact_id=?").run(pinned ? 1 : 0, new Date().toISOString(), artifactId);
    return this.entry({ ...artifact, pinnedInLibrary: pinned });
  }

  profileRefs(artifactId: string): string[] {
    if (!EXTENSION_ARTIFACT_ID.test(artifactId)) return [];
    const rows = this.db.prepare("SELECT id,extensions FROM profiles WHERE extensions IS NOT NULL").all() as { id: string; extensions: string }[];
    return rows.filter(row => {
      try { const refs: unknown = JSON.parse(row.extensions); return Array.isArray(refs) && refs.some((ref: ExtensionConfig) => ref?.artifactId === artifactId); }
      catch { return false; }
    }).map(row => row.id);
  }

  isRetained(artifactId: string): boolean {
    if (this.get(artifactId)?.pinnedInLibrary || this.profileRefs(artifactId).length) return true;
    if (this.listLeases().some(lease => lease.artifactIds.includes(artifactId))) return true;
    return this.listJobs().some(job => ACTIVE_JOB_STATES.has(job.state) && job.artifactIds.includes(artifactId));
  }

  remove(artifactId: string): boolean {
    return this.db.transaction(() => {
      if (this.isRetained(artifactId)) return false;
      return this.db.prepare("DELETE FROM extension_artifacts WHERE artifact_id=?").run(artifactId).changes > 0;
    }).immediate();
  }

  getJob(jobIdOrOperationId: string): ExtensionJob | null {
    if (!safeId(jobIdOrOperationId)) return null;
    const row = this.db.prepare("SELECT payload FROM extension_jobs WHERE job_id=? OR operation_id=?").get(jobIdOrOperationId, jobIdOrOperationId) as { payload: string } | undefined;
    return row ? validateJob(JSON.parse(row.payload)) : null;
  }

  putJob(value: ExtensionJob): ExtensionJob {
    const job = validateJob(value);
    return this.db.transaction(() => {
      const existing = this.getJob(job.operationId) ?? this.getJob(job.jobId);
      if (existing) {
        if (existing.kind !== job.kind || existing.operationId !== job.operationId) fail("EXT_OPERATION_CONFLICT");
        if (existing.jobId !== job.jobId) return existing;
        if (existing.createdAt !== job.createdAt) fail("EXT_JOB_INVALID");
        if (!["queued", "running", "interrupted"].includes(existing.state) && job.state !== existing.state) fail("EXT_JOB_TERMINAL");
      }
      this.db.prepare(`INSERT INTO extension_jobs(job_id,operation_id,state,payload,created_at,updated_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(job_id) DO UPDATE SET state=excluded.state,payload=excluded.payload,updated_at=excluded.updated_at`)
        .run(job.jobId, job.operationId, job.state, JSON.stringify(job), job.createdAt, job.updatedAt);
      return job;
    }).immediate();
  }

  listJobs(query: { profileId?: string } = {}): ExtensionJob[] {
    const rows = this.db.prepare("SELECT payload FROM extension_jobs ORDER BY created_at DESC,job_id").all() as { payload: string }[];
    return rows.map(row => validateJob(JSON.parse(row.payload))).filter(job => !query.profileId || job.items.some(item => item.profileId === query.profileId));
  }

  /** Mark interrupted work explicitly; service reconciliation decides whether to resume. */
  recoverInterruptedJobs(): ExtensionJob[] {
    return this.db.transaction(() => this.listJobs().filter(job => job.state === "queued" || job.state === "running").map(job => this.putJob({ ...job, state: "interrupted", updatedAt: new Date().toISOString(), reasonCode: "EXT_JOB_INTERRUPTED" }))).immediate();
  }

  putLease(value: ExtensionLease): ExtensionLease {
    if (!value || !safeId(value.leaseId) || !safeId(value.ownerId) || !LEASE_KINDS.has(value.kind) || !validTime(value.createdAt) || (value.expiresAt !== undefined && !validTime(value.expiresAt))) fail("EXT_LEASE_INVALID");
    if (!Array.isArray(value.artifactIds) || value.artifactIds.length > 10000 || value.artifactIds.some(id => !this.get(id))) fail("EXT_ARTIFACT_NOT_FOUND");
    const old = this.db.prepare("SELECT payload FROM extension_leases WHERE lease_id=?").get(value.leaseId) as { payload: string } | undefined;
    if (old) { const prior = JSON.parse(old.payload) as ExtensionLease; if (prior.kind !== value.kind || prior.ownerId !== value.ownerId) fail("EXT_LEASE_CONFLICT"); }
    const lease = clone(value); lease.artifactIds = [...new Set(lease.artifactIds)];
    this.db.prepare(`INSERT INTO extension_leases(lease_id,kind,owner_id,payload,expires_at) VALUES(?,?,?,?,?) ON CONFLICT(lease_id) DO UPDATE SET payload=excluded.payload,expires_at=excluded.expires_at`)
      .run(lease.leaseId, lease.kind, lease.ownerId, JSON.stringify(lease), lease.expiresAt ?? null);
    return lease;
  }

  releaseLease(leaseId: string): void {
    if (!safeId(leaseId)) fail("EXT_LEASE_INVALID");
    this.db.prepare("DELETE FROM extension_leases WHERE lease_id=?").run(leaseId);
  }

  listLeases(): ExtensionLease[] {
    const now = Date.now();
    const rows = this.db.prepare("SELECT payload FROM extension_leases").all() as { payload: string }[];
    return rows.map(row => JSON.parse(row.payload) as ExtensionLease).filter(lease => !lease.expiresAt || Date.parse(lease.expiresAt) > now);
  }

  private entry(artifact: ExtensionArtifactV2): ExtensionLibraryEntry {
    const profileIds = this.profileRefs(artifact.artifactId);
    return { ...artifact, referenceCount: profileIds.length, profileIds };
  }
}
