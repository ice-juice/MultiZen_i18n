import Database from "better-sqlite3";
import { v4 as uuidv4 } from "uuid";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import type {
  Profile,
  ProfileId,
  ProfileSummary,
  CreateProfileInput,
  UpdateProfileInput,
  ProxyConfig,
  FingerprintConfig,
  ExtensionConfig,
  BrowserEngine,
  SearchProviderId,
  ExtensionArtifactV2,
  ExtensionJob,
  EngineFingerprintSnapshot,
} from "@multizen/types";
import { defaultFingerprint, generateFingerprint, generateFingerprintForEngine, reconcileFingerprint, localeCatalog, assertFingerprintCoherence } from "./fingerprint.js";
import { ProxyCatalogStore, type ProxySecretCodec } from "./ProxyCatalogStore.js";
import { XrayInstanceStore } from "./XrayInstanceStore.js";
import { networkInstanceId } from "@multizen/types";
import { networkError, normalizeProfileNetwork, networkProxyIds } from "@multizen/types";
import type { ArchivedProxy, ProfileNetwork,ArchivedXray } from "@multizen/types";
import { defaultAutomationConfig, parseAutomationConfig } from "@multizen/types";
import type { ProfileAutomationConfig, ProfileAutomationState } from "@multizen/types";
import { DEFAULT_SEARCH_PROVIDER, assertSearchProviderId, isSearchProviderId, normalizeImportedSearchConfig, searchConfigError } from "@multizen/types";
import { parseBrowserPrivacyPolicy, mergeBrowserPrivacyPolicy, privacyDiagnostic, privacyError, defaultBrowserPrivacyPolicy } from "@multizen/types";
import { extensionError, EXTENSION_ARTIFACT_ID, extensionFamilyForEngine } from "@multizen/types";
import { ExtensionLibraryRepository } from "./ExtensionLibraryRepository.js";
import { fingerprintIdentityError, parseFingerprintIdentity, parseEngineFingerprintSnapshot } from "@multizen/types";
import { ensureFingerprintIdentity as materializeFingerprintIdentity, createFingerprintIdentity, reviseFingerprint, fingerprintSemanticKey, fingerprintSnapshotKey } from "./identity.js";

interface ProfileRow {
  profile_number: number;
  automation_config: string | null;
  automation_revision: number;
  network_config: string | null;
  id: string;
  name: string;
  notes: string | null;
  tags: string;
  proxy: string | null;
  fingerprint: string;
  data_dir: string;
  created_at: string;
  updated_at: string;
  last_opened_at: string | null;
  proxy_country: string | null;
  extensions: string | null;
  extensions_revision: number;
  icon: string | null;
  start_url: string | null;
  search_provider: string | null;
  search_provider_managed: number;
  engine: string | null;
}

export interface ProfileManagerOptions {
  getDefaultEngine?: () => BrowserEngine;
  /** Snapshot the current setting at create time; never apply it to old/imported rows. */
  getDefaultSearchProvider?: () => SearchProviderId;
  migrationSettingsPath?: string;
  proxySecrets?: ProxySecretCodec;
  dbPath: string;
  profilesRoot: string;
}

export class ProfileManager {
  private readonly dataReservations = new Set<ProfileId>();
  private readonly dataMutations = new Map<ProfileId, number>();
  readonly extensionLibrary: ExtensionLibraryRepository;
  private readonly automationListeners = new Set<(profileId: ProfileId, state: ProfileAutomationState) => void>();
  readonly xrayInstances: XrayInstanceStore;
  validateInstanceReady?: (id:string)=>void;
  readonly proxies: ProxyCatalogStore;
  private readonly db: Database.Database;
  private readonly profilesRoot: string;
  private readonly getDefaultSearchProvider: () => SearchProviderId;
  private readonly getDefaultEngine: () => BrowserEngine;

  constructor(opts: ProfileManagerOptions) {
    mkdirSync(opts.profilesRoot, { recursive: true });
    this.profilesRoot = opts.profilesRoot;
    this.getDefaultSearchProvider = opts.getDefaultSearchProvider ?? (() => DEFAULT_SEARCH_PROVIDER);
    this.getDefaultEngine = opts.getDefaultEngine ?? (() => "cloakbrowser");
    this.db = new Database(opts.dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    try {
      // VACUUM INTO includes committed WAL data; copying only profiles.db does not.
      const columns = this.db.prepare("PRAGMA table_info(profiles)").all() as { name: string }[];
      const proxyColumns=this.db.prepare("PRAGMA table_info(proxy_catalog)").all() as {name:string}[];
      const needsNetwork=!columns.some(column=>column.name==="network_config");
      // Back up only the database being migrated, including committed WAL data.
      // A fresh database needs no backup. This marker is the new revision column.
      if (columns.length && !columns.some(column => column.name === "extensions_revision")) {
        const backup = join(dirname(opts.dbPath), "backups", `before-extensions-v2-${uuidv4()}`);
        mkdirSync(backup, { recursive: true });
        const snapshot = join(backup, "profiles.db");
        this.db.prepare("VACUUM INTO ?").run(snapshot);
        const verified = new Database(snapshot, { readonly: true });
        try { if (verified.pragma("quick_check", { simple: true }) !== "ok") throw extensionError("EXT_MIGRATION_BACKUP_INVALID"); }
        finally { verified.close(); }
      }
      if (columns.length && (needsNetwork||!proxyColumns.some(column=>column.name==="config"))) {
        const backup = join(dirname(opts.dbPath), "backups", `before-${needsNetwork?"network":"xray"}-${uuidv4()}`);
        mkdirSync(backup, { recursive: true });
        const snapshot = join(backup, "profiles.db");
        this.db.prepare("VACUUM INTO ?").run(snapshot);
        const verified = new Database(snapshot, { readonly: true });
        try { if (verified.pragma("quick_check", { simple: true }) !== "ok") throw new Error("Network migration backup validation failed"); }
        finally { verified.close(); }
        if (opts.migrationSettingsPath && existsSync(opts.migrationSettingsPath)) copyFileSync(opts.migrationSettingsPath, join(backup, "settings.json"));
      }
      this.migrate();
      this.extensionLibrary = new ExtensionLibraryRepository(this.db);
    } catch (error) { this.db.close(); throw error; }
    this.proxies = new ProxyCatalogStore(this.db, opts.proxySecrets);
    this.xrayInstances=new XrayInstanceStore(this.db,this.proxies.vless);
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        notes TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        proxy TEXT,
        fingerprint TEXT NOT NULL,
        data_dir TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_opened_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_profiles_name ON profiles(name);
      CREATE TABLE IF NOT EXISTS fingerprint_history (
        profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        reason TEXT NOT NULL,
        PRIMARY KEY(profile_id, revision)
      );
    `);
    // Idempotent column add — existing DBs predate proxy_country.
    const cols = this.db.prepare(`PRAGMA table_info(profiles)`).all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === "network_config")) this.db.exec("ALTER TABLE profiles ADD COLUMN network_config TEXT");
    if (!cols.some((c) => c.name === "proxy_country")) {
      this.db.exec(`ALTER TABLE profiles ADD COLUMN proxy_country TEXT`);
    }
    if (!cols.some((c) => c.name === "extensions")) {
      this.db.exec(`ALTER TABLE profiles ADD COLUMN extensions TEXT`);
    }
    if (!cols.some(c => c.name === "extensions_revision")) this.db.exec("ALTER TABLE profiles ADD COLUMN extensions_revision INTEGER NOT NULL DEFAULT 0");
    if (!cols.some((c) => c.name === "icon")) {
      this.db.exec(`ALTER TABLE profiles ADD COLUMN icon TEXT`);
    }
    if (!cols.some((c) => c.name === "start_url")) {
      this.db.exec(`ALTER TABLE profiles ADD COLUMN start_url TEXT`);
    }
    if (!cols.some((c) => c.name === "search_provider")) {
      this.db.exec(`ALTER TABLE profiles ADD COLUMN search_provider TEXT`);
    }
    if (!cols.some(c => c.name === "search_provider_managed")) {
      this.db.exec("ALTER TABLE profiles ADD COLUMN search_provider_managed INTEGER NOT NULL DEFAULT 0");
    }
    if (!cols.some((c) => c.name === "engine")) {
      this.db.exec(`ALTER TABLE profiles ADD COLUMN engine TEXT`);
    }
    if (!cols.some(c => c.name === "automation_config")) this.db.exec("ALTER TABLE profiles ADD COLUMN automation_config TEXT NULL");
    if (!cols.some(c => c.name === "automation_revision")) this.db.exec("ALTER TABLE profiles ADD COLUMN automation_revision INTEGER NOT NULL DEFAULT 0");
    this.db.transaction(() => {
      const currentColumns = this.db.prepare("PRAGMA table_info(profiles)").all() as { name: string }[];
      if (!currentColumns.some(c => c.name === "profile_number")) this.db.exec("ALTER TABLE profiles ADD COLUMN profile_number INTEGER");
      // This registry intentionally outlives deleted profiles. AUTOINCREMENT
      // never assigns an old number to a different environment, even if all
      // profiles have been deleted. Imports receive a local number of their own.
      this.db.exec(`CREATE TABLE IF NOT EXISTS profile_number_registry (
        number INTEGER PRIMARY KEY AUTOINCREMENT CHECK(number > 0 AND number <= 9007199254740991),
        profile_id TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_number ON profiles(profile_number) WHERE profile_number IS NOT NULL;`);
      const assigned = this.db.prepare("SELECT id,profile_number FROM profiles WHERE profile_number IS NOT NULL").all() as { id: string; profile_number: number }[];
      for (const row of assigned) {
        if (!Number.isSafeInteger(row.profile_number) || row.profile_number <= 0) throw automationError("PROFILE_NUMBER_INVALID");
        const existing = this.db.prepare("SELECT profile_id FROM profile_number_registry WHERE number=?").get(row.profile_number) as { profile_id: string } | undefined;
        if (existing && existing.profile_id !== row.id) throw automationError("PROFILE_NUMBER_CONFLICT");
        if (!existing) this.db.prepare("INSERT INTO profile_number_registry(number,profile_id) VALUES(?,?)").run(row.profile_number, row.id);
      }
      const missing = this.db.prepare("SELECT id FROM profiles WHERE profile_number IS NULL ORDER BY created_at,id").all() as { id: string }[];
      for (const row of missing) this.db.prepare("UPDATE profiles SET profile_number=? WHERE id=?").run(this.allocateProfileNumber(row.id), row.id);
    }).immediate();
  }

  private allocateProfileNumber(profileId: ProfileId): number {
    const result = this.db.prepare("INSERT INTO profile_number_registry(profile_id) VALUES(?)").run(profileId);
    const number = Number(result.lastInsertRowid);
    if (!Number.isSafeInteger(number) || number <= 0) throw automationError("PROFILE_NUMBER_EXHAUSTED");
    return number;
  }

  /** Deleted numbers can only resolve for historical queries, never live actions. */
  getIdByNumber(profileNumber: number, includeDeleted = false): ProfileId | null {
    if (!Number.isSafeInteger(profileNumber) || profileNumber <= 0) throw automationError("PROFILE_NUMBER_INVALID");
    const row = (includeDeleted
      ? this.db.prepare("SELECT profile_id AS id FROM profile_number_registry WHERE number=?").get(profileNumber)
      : this.db.prepare("SELECT id FROM profiles WHERE profile_number=?").get(profileNumber)) as { id: string } | undefined;
    return row?.id ?? null;
  }

  list(): ProfileSummary[] {
    const rows = this.db
      .prepare(
        `SELECT id, profile_number, name, tags, last_opened_at, proxy, fingerprint, proxy_country, icon, engine, network_config, automation_config, automation_revision, search_provider, search_provider_managed
         FROM profiles ORDER BY profile_number ASC, id ASC`,
      )
      .all() as Pick<
      ProfileRow,
      | "id"
      | "profile_number"
      | "name"
      | "tags"
      | "last_opened_at"
      | "proxy"
      | "fingerprint"
      | "proxy_country"
      | "icon"
      | "engine"
      | "network_config"
      | "automation_config"
      | "automation_revision"
      | "search_provider"
      | "search_provider_managed"
    >[];
    return rows.map((r) => {
      const fingerprint = JSON.parse(r.fingerprint) as FingerprintConfig;
      const automation = automationState(r);
      return {
        privacyDiagnostic: privacyDiagnostic(fingerprint.privacy),
        automation: automation.config,
        automationRevision: automation.revision,
        automationDiagnostic: automation.diagnostic,
        searchProvider: r.search_provider ?? undefined,
        searchProviderManaged: r.search_provider_managed === 1,
        id: r.id,
        profileNumber: r.profile_number,
        name: r.name,
        tags: JSON.parse(r.tags) as string[],
        lastOpenedAt: r.last_opened_at ?? undefined,
        isRunning: false,
        icon: r.icon ?? undefined,
        proxy: r.proxy ? (JSON.parse(r.proxy) as ProxyConfig) : undefined,
        network: r.network_config ? normalizeProfileNetwork(JSON.parse(r.network_config)) : undefined,
        timezone: fingerprint.timezone,
        proxyCountry: r.proxy_country ?? undefined,
        device: fingerprint.device,
        // Pinned engine (undefined = inherits the app default). The profiles:list
        // IPC resolves this to the effective engine for the GUI badge.
        engine: (r.engine as BrowserEngine | null) ?? undefined,
      };
    });
  }

  get(id: ProfileId): Profile | null {
    const row = this.db
      .prepare(`SELECT * FROM profiles WHERE id = ?`)
      .get(id) as ProfileRow | undefined;
    if (!row) return null;
    return this.rowToProfile(row);
  }

  getExtensionRevision(id: ProfileId): number {
    const row = this.db.prepare("SELECT extensions_revision FROM profiles WHERE id=?").get(id) as { extensions_revision: number } | undefined;
    if (!row) throw extensionError("PROFILE_NOT_FOUND");
    if (!Number.isSafeInteger(row.extensions_revision) || row.extensions_revision < 0) throw extensionError("EXT_CONFIG_INVALID");
    return row.extensions_revision;
  }

  /** A short synchronous CAS is the single binding-commit boundary. */
  replaceExtensions(id: ProfileId, expectedRevision: number, bindings: ExtensionConfig[]): Profile {
    this.assertProfileWritable(id);
    return this.db.transaction(() => {
      const current = this.get(id);
      if (!current) throw extensionError("PROFILE_NOT_FOUND");
      const revision = this.getExtensionRevision(id);
      if (!Number.isSafeInteger(expectedRevision) || revision !== expectedRevision) throw extensionError("EXT_CONFIG_CONFLICT");
      const clean = this.validateExtensions(bindings);
      this.assertExtensionFamily(clean, current.engine, current.extensions ?? []);
      if (JSON.stringify(clean) === JSON.stringify(current.extensions ?? [])) return current;
      if (revision >= Number.MAX_SAFE_INTEGER) throw extensionError("EXT_REVISION_EXHAUSTED");
      this.db.prepare("UPDATE profiles SET extensions=?,extensions_revision=?,updated_at=? WHERE id=? AND extensions_revision=?")
        .run(JSON.stringify(clean), revision + 1, new Date().toISOString(), id, revision);
      return this.get(id)!;
    }).immediate();
  }

  /** The durable receipt and binding change share the exact SQLite commit. */
  replaceExtensionsWithJob(id: ProfileId, expectedRevision: number, bindings: ExtensionConfig[], job: ExtensionJob): Profile {
    this.assertProfileWritable(id);
    return this.db.transaction(() => {
      const profile = this.replaceExtensions(id, expectedRevision, bindings);
      const cleanJob = structuredClone(job);
      const previousCommits = cleanJob.checkpoint?.commits;
      const commits = previousCommits && typeof previousCommits === "object" && !Array.isArray(previousCommits) ? { ...previousCommits } : {};
      Object.assign(commits, { [id]: { revision: profile.extensionsRevision!, bindingsHash: createHash("sha256").update(JSON.stringify(profile.extensions ?? [])).digest("hex") } });
      cleanJob.checkpoint = { ...cleanJob.checkpoint, commits };
      this.extensionLibrary.putJob(cleanJob);
      // Keep the service's in-memory event/next commit aligned with the receipt.
      job.checkpoint = cleanJob.checkpoint;
      return profile;
    }).immediate();
  }

  /** Reserve a stopped profile while its configuration and data are exported. */
  reserveProfileData(id: ProfileId): () => void {
    this.assertProfileWritable(id);
    if ((this.dataMutations.get(id) ?? 0) > 0) throw fingerprintIdentityError("FINGERPRINT_PROFILE_BUSY");
    if (!this.get(id)) throw fingerprintIdentityError("PROFILE_NOT_FOUND");
    this.dataReservations.add(id);
    let released = false;
    return () => { if (!released) { released = true; this.dataReservations.delete(id); } };
  }

  private validateExtensions(value: unknown): ExtensionConfig[] {
    const clean = normalizeExtensions(value);
    for (const binding of clean) {
      if (binding.schemaVersion !== 2) continue;
      const artifact = this.extensionLibrary.get(binding.artifactId!);
      if (!artifact) throw extensionError("EXT_ARTIFACT_NOT_FOUND");
      if (binding.family !== artifact.family || binding.version !== artifact.version || binding.name !== artifact.name || binding.browserExtensionId !== artifact.browserExtensionId
        || binding.id !== (artifact.browserExtensionId ?? artifact.artifactId)) throw extensionError("EXT_BINDING_INVALID");
      if (artifact.signature === "invalid") throw extensionError("EXT_SIGNATURE_INVALID");
    }
    return clean;
  }

  /** New cross-family bindings are rejected, even disabled. An existing disabled
   * binding may remain while a profile changes engines; it cannot be reenabled. */
  private assertExtensionFamily(bindings: ExtensionConfig[], engine: BrowserEngine | undefined, previous: ExtensionConfig[] = []): void {
    const family = extensionFamilyForEngine(engine ?? this.getDefaultEngine());
    for (const binding of bindings) {
      if ((binding.family ?? "chromium") === family) continue;
      const prior = previous.find(old => binding.bindingId ? old.bindingId === binding.bindingId && old.artifactId === binding.artifactId : old.id === binding.id && old.dir === binding.dir);
      if (binding.enabled || !prior) throw extensionError("EXT_FAMILY_MISMATCH");
    }
  }

  /** Extension/file owners call this BEFORE touching a profile directory. */
  assertProfileWritable(id: ProfileId): void {
    if (this.dataReservations.has(id)) throw fingerprintIdentityError("FINGERPRINT_PROFILE_BUSY");
  }

  /** Tracks an async file mutation through its final cleanup. Nested writers
   * may share the profile; an export cannot begin until every writer releases. */
  beginProfileDataMutation(id: ProfileId): () => void {
    this.assertProfileWritable(id);
    if (!this.get(id)) throw fingerprintIdentityError("PROFILE_NOT_FOUND");
    this.dataMutations.set(id, (this.dataMutations.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.dataMutations.get(id) ?? 1) - 1;
      if (remaining > 0) this.dataMutations.set(id, remaining);
      else this.dataMutations.delete(id);
    };
  }

  private assertFingerprintRevision(profile: Profile, expectedRevision: number | undefined): void {
    if (expectedRevision === undefined) return;
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
    if ((profile.fingerprint.identity?.revision ?? 0) !== expectedRevision) throw fingerprintIdentityError("FINGERPRINT_IDENTITY_CONFLICT");
  }

  /** Idempotent metadata migration. Never regenerates hardware or native noise. */
  ensureFingerprintIdentity(id: ProfileId): Profile {
    return this.db.transaction(() => {
      const profile = this.get(id);
      if (!profile) throw fingerprintIdentityError("PROFILE_NOT_FOUND");
      const next = materializeFingerprintIdentity(profile.fingerprint, profile.id);
      if (fingerprintSnapshotKey(next) !== fingerprintSnapshotKey(profile.fingerprint)) {
        this.assertProfileWritable(id);
        this.rememberFingerprint(profile, "migration");
        this.db.prepare("UPDATE profiles SET fingerprint=? WHERE id=?").run(JSON.stringify(next), id);
      }
      return { ...profile, fingerprint: next };
    }).immediate();
  }

  /** Persist only the fingerprint column; never overwrite concurrent profile edits. */
  saveEngineFingerprintSnapshot(id: ProfileId, engine: BrowserEngine, value: EngineFingerprintSnapshot, expectedRevision: number): Profile {
    this.assertProfileWritable(id);
    if (engine !== "camoufox" && engine !== "cloakbrowser") throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
    const snapshot = parseEngineFingerprintSnapshot(value);
    return this.db.transaction(() => {
      const profile = this.get(id);
      if (!profile) throw fingerprintIdentityError("PROFILE_NOT_FOUND");
      const identity = parseFingerprintIdentity(profile.fingerprint.identity);
      if (!identity || identity.revision !== expectedRevision || snapshot.identityRevision !== expectedRevision) {
        throw fingerprintIdentityError("FINGERPRINT_IDENTITY_CONFLICT");
      }
      if (fingerprintSemanticKey(snapshot.sourceFingerprint) !== fingerprintSemanticKey(profile.fingerprint)) {
        throw fingerprintIdentityError("FINGERPRINT_IDENTITY_CONFLICT");
      }
      const previous = identity.snapshots?.[engine];
      if (previous?.identityRevision === expectedRevision && fingerprintSnapshotKey(previous) !== fingerprintSnapshotKey(snapshot)) {
        throw fingerprintIdentityError("FINGERPRINT_SNAPSHOT_CONFLICT");
      }
      const fingerprint = { ...profile.fingerprint, identity: { ...identity, snapshots: { ...identity.snapshots, [engine]: snapshot } } };
      this.db.prepare("UPDATE profiles SET fingerprint=? WHERE id=?").run(JSON.stringify(fingerprint), id);
      return { ...profile, fingerprint };
    }).immediate();
  }

  listFingerprintRevisions(id: ProfileId): Array<{ revision: number; createdAt: string; reason: string }> {
    const profile = this.get(id);
    if (!profile) throw fingerprintIdentityError("PROFILE_NOT_FOUND");
    const rows = this.db.prepare("SELECT revision,created_at AS createdAt,reason FROM fingerprint_history WHERE profile_id=? ORDER BY revision DESC").all(id) as Array<{ revision: number; createdAt: string; reason: string }>;
    return [{ revision: profile.fingerprint.identity?.revision ?? 0, createdAt: profile.updatedAt, reason: "current" }, ...rows];
  }

  /** Restores identity configuration, not browser storage or engine binaries. */
  restoreFingerprintRevision(id: ProfileId, revision: number, expectedRevision?: number): Profile {
    this.assertProfileWritable(id);
    if (!Number.isSafeInteger(revision) || revision < 0) throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
    return this.db.transaction(() => {
      const original = this.get(id);
      if (!original) throw fingerprintIdentityError("PROFILE_NOT_FOUND");
      this.assertFingerprintRevision(original, expectedRevision);
      const current = this.ensureFingerprintIdentity(id);
      if (current.fingerprint.identity!.revision === revision) return current;
      const row = this.db.prepare("SELECT fingerprint FROM fingerprint_history WHERE profile_id=? AND revision=?").get(id, revision) as { fingerprint: string } | undefined;
      if (!row) throw fingerprintIdentityError("FINGERPRINT_REVISION_NOT_FOUND");
      const restored = materializeFingerprintIdentity(JSON.parse(row.fingerprint) as FingerprintConfig, id);
      const nextRevision = current.fingerprint.identity!.revision + 1;
      const snapshots = restored.identity!.snapshots;
      if (snapshots) for (const snapshot of Object.values(snapshots)) {
        if (snapshot?.identityRevision === restored.identity!.revision) snapshot.identityRevision = nextRevision;
      }
      const fingerprint: FingerprintConfig = { ...restored, identity: { ...restored.identity!, revision: nextRevision } };
      this.rememberFingerprint(current, "restore");
      const updatedAt = new Date().toISOString();
      this.db.prepare("UPDATE profiles SET fingerprint=?,updated_at=? WHERE id=?").run(JSON.stringify(fingerprint), updatedAt, id);
      return { ...current, fingerprint, updatedAt };
    }).immediate();
  }

  private rememberFingerprint(profile: Profile, reason: string): void {
    this.db.prepare("INSERT OR IGNORE INTO fingerprint_history(profile_id,revision,fingerprint,created_at,reason) VALUES(?,?,?,?,?)")
      .run(profile.id, profile.fingerprint.identity?.revision ?? 0, JSON.stringify(profile.fingerprint), new Date().toISOString(), reason);
  }

  /** A new identity and empty browser directory, never a clone of authenticated storage. */
  createIdentityCopy(id: ProfileId, name: string): Profile {
    const source = this.get(id);
    if (!source) throw fingerprintIdentityError("PROFILE_NOT_FOUND");
    if (typeof name !== "string" || !name.trim()) throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
    const fp = source.fingerprint;
    const locale = localeCatalog().find(candidate => candidate.locale === fp.locale);
    if (!locale) throw fingerprintIdentityError("FINGERPRINT_INCOHERENT");
    const fingerprint = reconcileFingerprint(generateFingerprint(), {
      device: fp.device, localeId: locale.id, timezone: fp.timezone, screen: fp.screen,
      hardwareConcurrency: fp.hardwareConcurrency, deviceMemory: fp.deviceMemory,
      timezonePolicy: fp.timezonePolicy ?? "fixed", privacy: fp.privacy,
    });
    const created = this.create({
      name: name.trim(), notes: source.notes, tags: [...source.tags], icon: source.icon, startUrl: source.startUrl,
      proxy: source.network ? undefined : source.proxy, network: source.network, engine: source.engine, fingerprint,
      extensions: source.extensions?.filter(extension => extension.scope === "shared").map(extension => ({ ...extension })),
      searchProvider: isSearchProviderId(source.searchProvider) ? source.searchProvider : undefined,
    }, { inheritedExtensions: source.extensions });
    return source.searchProviderManaged === true && isSearchProviderId(source.searchProvider)
      ? created : this.update(created.id, { searchProvider: null });
  }

  create(input: CreateProfileInput, trusted?: { automation?: ProfileAutomationConfig; inheritedExtensions?: ExtensionConfig[] }): Profile {
    rejectExtensionMetadata(input);
    rejectPrivacyMetadata(input);
    rejectProfileNumber(input);
    rejectAutomationMetadata(input);
    rejectSearchManagementMetadata(input);
    if (input.fingerprint?.identity?.snapshots !== undefined) throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
    const searchProvider = input.searchProvider === undefined ? this.getDefaultSearchProvider() : input.searchProvider;
    assertSearchProviderId(searchProvider);
    const parsedAutomation = parseAutomationConfig(trusted?.automation);
    if (parsedAutomation.diagnostic) throw automationError("AUTOMATION_INVALID_INPUT");
    const network = input.network === undefined ? undefined : this.validNetwork(input.network);
    if (network && input.proxy) throw networkError("NETWORK_LEGACY_CONFLICT");
    const privacy = parseBrowserPrivacyPolicy(input.fingerprint?.privacy);
    const requestedExtensions = this.validateExtensions(input.extensions ?? []);
    // Only the internal identity-copy flow can inherit an already disabled
    // binding from a previously used engine. Ordinary new bindings stay strict.
    this.assertExtensionFamily(requestedExtensions, input.engine, trusted?.inheritedExtensions);
    const id = uuidv4();
    const now = new Date().toISOString();
    const dataDir = join(this.profilesRoot, id);

    let fingerprint: FingerprintConfig = {
      ...generateFingerprintForEngine(input.fingerprint?.seed ?? id, input.engine ?? this.getDefaultEngine()),
      ...input.fingerprint,
    };
    fingerprint.identity = input.fingerprint?.identity ?? createFingerprintIdentity(fingerprint.seed!);
    if (privacy !== undefined) fingerprint.privacy = privacy;
    else {
      const defaults = defaultBrowserPrivacyPolicy(input.engine ?? this.getDefaultEngine(), { platform: process.platform, arch: process.arch });
      if (defaults) fingerprint.privacy = defaults;
      else delete fingerprint.privacy;
    }
    fingerprint = materializeFingerprintIdentity(fingerprint, id);
    assertFingerprintCoherence(fingerprint);
    mkdirSync(dataDir, { recursive: true });

    const profile: Profile = {
      automation: parsedAutomation.config,
      automationRevision: parsedAutomation.config.jevEnabled ? 1 : 0,
      id,
      name: input.name,
      notes: input.notes,
      tags: input.tags ?? [],
      proxy: input.proxy,
      network,
      fingerprint,
      extensions: requestedExtensions,
      extensionsRevision: 0,
      icon: input.icon,
      startUrl: input.startUrl,
      searchProvider,
      searchProviderManaged: true,
      engine: input.engine,
      dataDir,
      createdAt: now,
      updatedAt: now,
    };

    this.db.transaction(() => {
      profile.extensions = this.validateExtensions(profile.extensions ?? []);
      this.assertExtensionFamily(profile.extensions, profile.engine, trusted?.inheritedExtensions);
      profile.profileNumber = this.allocateProfileNumber(profile.id);
      this.db
      .prepare(
        `INSERT INTO profiles
         (id, name, notes, tags, proxy, fingerprint, extensions, icon, start_url, search_provider, engine, data_dir, created_at, updated_at, network_config, automation_config, automation_revision, profile_number, search_provider_managed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        profile.id,
        profile.name,
        profile.notes ?? null,
        JSON.stringify(profile.tags),
        profile.proxy ? JSON.stringify(profile.proxy) : null,
        JSON.stringify(profile.fingerprint),
        JSON.stringify(profile.extensions ?? []),
        profile.icon ?? null,
        profile.startUrl ?? null,
        profile.searchProvider ?? null,
        profile.engine ?? null,
        profile.dataDir,
        profile.createdAt,
        profile.updatedAt,
        network ? JSON.stringify(network) : null,
        JSON.stringify(profile.automation),
        profile.automationRevision,
        profile.profileNumber,
        1,
      );
    }).immediate();

    return this.get(profile.id)!;
  }

  /**
   * Insert an already-fully-formed profile verbatim — id, dataDir, extensions,
   * icon, startUrl, searchProvider, and timestamps all preserved. Used by
   * import, where the id + on-disk dataDir were established by
   * {@link importProfile} and must NOT be regenerated (that was the old bug: the
   * handler called create(), which minted a new id/dataDir and orphaned the
   * restored user-data-dir). Throws on id collision — the caller resolves that
   * before extracting files.
   */
  insertImported(profile: Profile, trusted?: { extensionArtifacts?: ExtensionArtifactV2[] }): Profile {
    this.assertProfileWritable(profile.id);
    const privacy = parseBrowserPrivacyPolicy(profile.fingerprint.privacy);
    profile = { ...profile, fingerprint: materializeFingerprintIdentity({ ...profile.fingerprint, ...(privacy !== undefined ? { privacy } : {}) }, profile.id), privacyDiagnostic: undefined, privacyState: undefined, ...normalizeImportedSearchConfig(profile), profileNumber: undefined, automation: defaultAutomationConfig(), automationRevision: 0, automationDiagnostic: undefined };
    if (profile.network) profile = { ...profile, network: this.validNetwork(profile.network,false) };
    if (this.get(profile.id)) {
      throw new Error(`Profile ${profile.id} already exists`);
    }
    mkdirSync(profile.dataDir, { recursive: true });
    this.db.transaction(() => {
      for (const artifact of trusted?.extensionArtifacts ?? []) this.extensionLibrary.upsert(artifact);
      profile.extensions = this.validateExtensions(profile.extensions ?? []);
      // Imported disabled references can describe a previously used engine.
      this.assertExtensionFamily(profile.extensions, profile.engine, profile.extensions);
      profile.extensionsRevision = 0;
      profile.profileNumber = this.allocateProfileNumber(profile.id);
      this.db
      .prepare(
        `INSERT INTO profiles
         (id, name, notes, tags, proxy, fingerprint, extensions, icon, start_url, search_provider, engine, data_dir, created_at, updated_at, network_config, automation_config, automation_revision, profile_number, search_provider_managed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        profile.id,
        profile.name,
        profile.notes ?? null,
        JSON.stringify(profile.tags),
        profile.proxy ? JSON.stringify(profile.proxy) : null,
        JSON.stringify(profile.fingerprint),
        JSON.stringify(profile.extensions ?? []),
        profile.icon ?? null,
        profile.startUrl ?? null,
        profile.searchProvider ?? null,
        profile.engine ?? null,
        profile.dataDir,
        profile.createdAt,
        profile.updatedAt,
        profile.network ? JSON.stringify(profile.network) : null,
        JSON.stringify(profile.automation),
        0,
        profile.profileNumber,
        profile.searchProviderManaged === true ? 1 : 0,
      );
      if (profile.fingerprint.identity?.migration) {
        // The exact sparse fields are retained in identity.migration. Revision
        // zero restores their explicit completed projection, including the old
        // seed material, rather than guessing again from this device's OS/id.
        this.db.prepare("INSERT OR IGNORE INTO fingerprint_history(profile_id,revision,fingerprint,created_at,reason) VALUES(?,?,?,?,?)")
          .run(profile.id, 0, JSON.stringify(profile.fingerprint), new Date().toISOString(), "legacy-archive");
      }
    }).immediate();
    return this.get(profile.id)!;
  }

  update(id: ProfileId, patch: UpdateProfileInput, options?: { expectedFingerprintRevision: number }): Profile {
    this.assertProfileWritable(id);
    return this.db.transaction(() => {
      const original = this.get(id);
      if (!original) throw fingerprintIdentityError("PROFILE_NOT_FOUND");
      this.assertFingerprintRevision(original, options?.expectedFingerprintRevision);
      return this.updateWithinTransaction(id, patch);
    }).immediate();
  }

  private updateWithinTransaction(id: ProfileId, patch: UpdateProfileInput): Profile {
    rejectExtensionMetadata(patch);
    rejectPrivacyMetadata(patch);
    rejectProfileNumber(patch);
    rejectAutomationMetadata(patch);
    rejectSearchManagementMetadata(patch);
    if (patch.searchProvider !== undefined && patch.searchProvider !== null) assertSearchProviderId(patch.searchProvider);
    const existing = patch.fingerprint === undefined ? this.get(id) : this.ensureFingerprintIdentity(id);
    if (!existing) throw new Error(`Profile ${id} not found`);
    const revision = this.getExtensionRevision(id);
    const extensions = patch.extensions === undefined ? (existing.extensions ?? []) : this.validateExtensions(patch.extensions);
    const targetEngine = patch.engine === null ? undefined : patch.engine ?? existing.engine;
    if (patch.extensions !== undefined || patch.engine !== undefined) this.assertExtensionFamily(extensions, targetEngine, existing.extensions ?? []);
    if (patch.extensions !== undefined && ((existing.extensions ?? []).some(e => e.schemaVersion === 2) || extensions.some(e => e.schemaVersion === 2))) {
      if (patch.expectedExtensionsRevision !== revision) throw extensionError("EXT_CONFIG_CONFLICT");
    }
    if (patch.expectedExtensionsRevision !== undefined && patch.expectedExtensionsRevision !== revision) throw extensionError("EXT_CONFIG_CONFLICT");
    const extensionChanged = JSON.stringify(extensions) !== JSON.stringify(existing.extensions ?? []);
    if (extensionChanged && revision >= Number.MAX_SAFE_INTEGER) throw extensionError("EXT_REVISION_EXHAUSTED");

    const network = patch.network === undefined ? existing.network : this.validNetwork(patch.network,JSON.stringify(patch.network)!==JSON.stringify(existing.network));
    if (network && patch.proxy && JSON.stringify(patch.proxy) !== JSON.stringify(existing.proxy)) throw networkError("NETWORK_LEGACY_CONFLICT");

    const now = new Date().toISOString();
    const proxyChanged =
      (patch.proxy !== undefined && JSON.stringify(patch.proxy ?? null) !== JSON.stringify(existing.proxy ?? null)) ||
      JSON.stringify(network) !== JSON.stringify(existing.network);

    const privacy = mergeBrowserPrivacyPolicy(existing.fingerprint.privacy, patch.fingerprint?.privacy);
    let fingerprint = { ...existing.fingerprint, ...patch.fingerprint };
    if (privacy !== undefined) fingerprint.privacy = privacy;
    else delete fingerprint.privacy;
    if (patch.fingerprint !== undefined) {
      if (patch.fingerprint.identity && patch.fingerprint.seed === existing.fingerprint.seed
        && patch.fingerprint.identity.revision !== existing.fingerprint.identity!.revision) {
        throw fingerprintIdentityError("FINGERPRINT_IDENTITY_CONFLICT");
      }
      fingerprint = reviseFingerprint(existing.fingerprint, fingerprint);
      assertFingerprintCoherence(fingerprint, existing.fingerprint);
      if (fingerprint.identity!.revision !== existing.fingerprint.identity!.revision) this.rememberFingerprint(existing, "edit");
    }
    const merged: Profile = {
      ...existing,
      privacyDiagnostic: undefined,
      privacyState: undefined,
      name: patch.name ?? existing.name,
      notes: patch.notes ?? existing.notes,
      tags: patch.tags ?? existing.tags,
      proxy: patch.proxy === null ? undefined : (patch.proxy ?? existing.proxy),
      network,
      fingerprint,
      extensions,
      extensionsRevision: revision + (extensionChanged ? 1 : 0),
      // null clears a custom icon (revert to the derived default); undefined keeps it.
      icon: patch.icon === null ? undefined : (patch.icon ?? existing.icon),
      // null clears → app default start page; undefined keeps existing.
      startUrl: patch.startUrl === null ? undefined : (patch.startUrl ?? existing.startUrl),
      // null cancels management; omitted leaves even legacy reserved values untouched.
      searchProvider:
        patch.searchProvider === null
          ? undefined
          : (patch.searchProvider ?? existing.searchProvider),
      searchProviderManaged: patch.searchProvider === undefined
        ? existing.searchProviderManaged
        : patch.searchProvider !== null,
      // null clears → revert to the app default engine; undefined keeps existing.
      engine: patch.engine === null ? undefined : (patch.engine ?? existing.engine),
      updatedAt: now,
      // Stale country if proxy changed — next launch / Test re-probes.
      proxyCountry: proxyChanged ? undefined : existing.proxyCountry,
    };

    const written = this.db
      .prepare(
        `UPDATE profiles SET
           name = ?, notes = ?, tags = ?, proxy = ?, fingerprint = ?, extensions = ?,
           icon = ?, start_url = ?, search_provider = ?, engine = ?, updated_at = ?, proxy_country = ?, network_config = ?, search_provider_managed = ?, extensions_revision = ?
         WHERE id = ? AND extensions_revision = ?`,
      )
      .run(
        merged.name,
        merged.notes ?? null,
        JSON.stringify(merged.tags),
        merged.proxy ? JSON.stringify(merged.proxy) : null,
        JSON.stringify(merged.fingerprint),
        JSON.stringify(merged.extensions ?? []),
        merged.icon ?? null,
        merged.startUrl ?? null,
        merged.searchProvider ?? null,
        merged.engine ?? null,
        merged.updatedAt,
        merged.proxyCountry ?? null,
        network ? JSON.stringify(network) : null,
        merged.searchProviderManaged === true ? 1 : 0,
        merged.extensionsRevision,
        id,
        revision,
      );
    if (written.changes !== 1) throw extensionError("EXT_CONFIG_CONFLICT");

    return merged;
  }

  getAutomationPolicy(id: ProfileId): ProfileAutomationState {
    const row = this.db.prepare("SELECT automation_config, automation_revision FROM profiles WHERE id = ?").get(id) as
      Pick<ProfileRow, "automation_config" | "automation_revision"> | undefined;
    if (!row) throw automationError("PROFILE_NOT_FOUND");
    return automationState(row);
  }

  /** Trusted UI only. Ordinary metadata and MCP paths must never call this setter. */
  setAutomationPolicy(id: ProfileId, expectedRevision: number, patch: { jevEnabled: boolean }): ProfileAutomationState {
    this.assertProfileWritable(id);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !patch || typeof patch !== "object"
      || Array.isArray(patch) || typeof patch.jevEnabled !== "boolean" || Object.keys(patch).some(key => key !== "jevEnabled")) {
      throw automationError("AUTOMATION_INVALID_INPUT");
    }
    let changed = false;
    const next = this.db.transaction(() => {
      const current = this.getAutomationPolicy(id);
      if (current.revision !== expectedRevision) throw Object.assign(automationError("AUTOMATION_CONFLICT"), { current });
      if (!current.diagnostic && current.config.jevEnabled === patch.jevEnabled) return current;
      if (current.revision >= Number.MAX_SAFE_INTEGER) throw automationError("AUTOMATION_REVISION_EXHAUSTED");
      const state: ProfileAutomationState = { config: { schemaVersion: 1, jevEnabled: patch.jevEnabled }, revision: current.revision + 1 };
      this.db.prepare("UPDATE profiles SET automation_config = ?, automation_revision = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(state.config), state.revision, new Date().toISOString(), id);
      changed = true;
      return state;
    })();
    if (changed) for (const listener of this.automationListeners) {
      try { listener(id, { ...next, config: { ...next.config } }); } catch { /* state is already persisted */ }
    }
    return next;
  }

  onAutomationPolicyChanged(listener: (profileId: ProfileId, state: ProfileAutomationState) => void): () => void {
    this.automationListeners.add(listener);
    return () => this.automationListeners.delete(listener);
  }

  /** Persist the country code resolved from the proxy's egress IP. */
  private validNetwork(value: unknown,requireReady=true): ProfileNetwork {
    const network = normalizeProfileNetwork(value);
    this.proxies.validateNetwork(network);
    const instanceId=networkInstanceId(network);
    if(instanceId){this.xrayInstances.get(instanceId);if(requireReady)this.validateInstanceReady?.(instanceId);}
    return network;
  }

  /** All-or-nothing adoption: encrypted credential write and reference switch use one DB. */
  adoptLegacyProxy(id: string, name: string): Profile {
    this.assertProfileWritable(id);
    return this.db.transaction(() => {
      const profile = this.get(id);
      if (!profile?.proxy || profile.network) throw networkError("NETWORK_LEGACY_CONFLICT");
      const proxy = this.proxies.create({ ...profile.proxy, name });
      return this.update(id, { proxy: null, network: { version: 1, mode: "profile", proxyId: proxy.id } });
    })();
  }

  /** Archive records are already authenticated by archive GCM before reaching here. */
  insertImportedNetwork(profile: Profile, proxies: ArchivedProxy[],xray?:ArchivedXray, trusted?: { extensionArtifacts?: ExtensionArtifactV2[] }): Profile {
    this.assertProfileWritable(profile.id);
    return this.db.transaction(() => {
      const network = profile.network ? normalizeProfileNetwork(profile.network) : undefined;
      const instanceId=networkInstanceId(network);
      if(instanceId){
        if(!xray||xray.instances.length!==1||xray.nodes.length!==1||xray.instances[0]!.id!==instanceId||xray.instances[0]!.proxyId!==xray.nodes[0]!.id)throw networkError("NETWORK_ARCHIVE_INVALID");
        const n=xray.nodes[0]!;const saved=this.proxies.vless.create({type:"vless",name:n.name,host:n.host,port:n.port,uuid:n.uuid,vless:n.vless});const instance=this.xrayInstances.create(xray.instances[0]!.name,saved.id,true);
        if(network?.mode==="xray")network.instanceId=instance.id;
        if(network?.mode==="chain"&&network.upstream.source==="xray")network.upstream.instanceId=instance.id;
      }else if(xray)throw networkError("NETWORK_ARCHIVE_INVALID");
      const ids = networkProxyIds(network);
      if (proxies.length !== ids.length || new Set(proxies.map(p => p.id)).size !== ids.length || ids.some(id => !proxies.some(p => p.id === id))) throw networkError("NETWORK_ARCHIVE_INVALID");
      const mapped = new Map(proxies.map(p => [p.id, this.proxies.create({ name: p.name, ...p.endpoint }).id]));
      if (network?.mode === "profile") network.proxyId = mapped.get(network.proxyId)!;
      if (network?.mode === "chain") {
        network.exitProxyId = mapped.get(network.exitProxyId)!;
        if (network.upstream.source === "catalog") network.upstream.proxyId = mapped.get(network.upstream.proxyId)!;
      }
      const clean = { ...profile, network, proxy: network ? undefined : profile.proxy };
      delete (clean as Profile & { proxyArchive?: unknown }).proxyArchive;
      delete (clean as Profile & { xrayArchive?: unknown }).xrayArchive;
      return this.insertImported(clean, trusted);
    })();
  }

  setProxyCountry(id: ProfileId, country: string | null): void {
    this.assertProfileWritable(id);
    this.db
      .prepare(`UPDATE profiles SET proxy_country = ? WHERE id = ?`)
      .run(country, id);
  }

  delete(id: ProfileId): void {
    this.assertProfileWritable(id);
    if ((this.dataMutations.get(id) ?? 0) > 0) throw fingerprintIdentityError("FINGERPRINT_PROFILE_BUSY");
    // Remove the on-disk profile directory (cookies, Chromium state, and any
    // installed extensions under dataDir/extensions/) so deleting a profile
    // doesn't orphan its data. Best-effort — a locked dir shouldn't block the
    // DB delete.
    const existing = this.get(id);
    this.db.prepare(`DELETE FROM profiles WHERE id = ?`).run(id);
    if (existing) {
      try {
        rmSync(existing.dataDir, { recursive: true, force: true });
      } catch {
        // ignore — directory may be in use; DB row is already gone.
      }
    }
  }

  markOpened(id: ProfileId): void {
    this.assertProfileWritable(id);
    const now = new Date().toISOString();
    this.db.prepare(`UPDATE profiles SET last_opened_at = ? WHERE id = ?`).run(now, id);
  }

  close(): void {
    this.automationListeners.clear();
    this.db.close();
  }

  /**
   * Every extension reference across all profiles, used by the shared-store GC
   * to decide whether a store entry is still referenced (derived refcount — no
   * separate counter to drift out of sync).
   */
  allExtensionRefs(): Array<{ profileId: string; dataDir: string; ext: ExtensionConfig }> {
    const rows = this.db
      .prepare(`SELECT id, data_dir, extensions FROM profiles`)
      .all() as Array<Pick<ProfileRow, "id" | "data_dir" | "extensions">>;
    const out: Array<{ profileId: string; dataDir: string; ext: ExtensionConfig }> = [];
    for (const r of rows) {
      for (const ext of normalizeExtensions(r.extensions)) {
        out.push({ profileId: r.id, dataDir: r.data_dir, ext });
      }
    }
    return out;
  }

  private rowToProfile(row: ProfileRow): Profile {
    const automation = automationState(row);
    const fingerprint = JSON.parse(row.fingerprint) as FingerprintConfig;
    if (fingerprint.identity !== undefined) fingerprint.identity = parseFingerprintIdentity(fingerprint.identity);
    const diagnostic = privacyDiagnostic(fingerprint.privacy);
    if (!diagnostic && fingerprint.privacy !== undefined) fingerprint.privacy = parseBrowserPrivacyPolicy(fingerprint.privacy);
    return {
      privacyDiagnostic: diagnostic,
      automation: automation.config,
      automationRevision: automation.revision,
      automationDiagnostic: automation.diagnostic,
      id: row.id,
      profileNumber: row.profile_number,
      name: row.name,
      notes: row.notes ?? undefined,
      tags: JSON.parse(row.tags) as string[],
      proxy: row.proxy ? (JSON.parse(row.proxy) as ProxyConfig) : undefined,
      network: row.network_config ? normalizeProfileNetwork(JSON.parse(row.network_config)) : undefined,
      fingerprint,
      extensions: normalizeExtensions(row.extensions),
      extensionsRevision: this.getExtensionRevision(row.id),
      icon: row.icon ?? undefined,
      startUrl: row.start_url ?? undefined,
      searchProvider: row.search_provider ?? undefined,
      searchProviderManaged: row.search_provider_managed === 1,
      engine: (row.engine as BrowserEngine | null) ?? undefined,
      dataDir: row.data_dir,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastOpenedAt: row.last_opened_at ?? undefined,
      proxyCountry: row.proxy_country ?? undefined,
    };
  }
}

function normalizeRevision(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function automationState(row: Pick<ProfileRow, "automation_config" | "automation_revision">): ProfileAutomationState {
  const revision = normalizeRevision(row.automation_revision);
  if (row.automation_revision !== revision) return { config: defaultAutomationConfig(), revision, diagnostic: "AUTOMATION_CONFIG_INVALID" };
  return { ...parseAutomationConfig(row.automation_config), revision };
}

function automationError(code: string): Error & { code: string; errorCode: string } {
  return Object.assign(new Error(code), { code, errorCode: code });
}

function rejectAutomationMetadata(value: object): void {
  const keys = ["automation", "automationRevision", "automationDiagnostic", "automation_config", "automation_revision", "jevEnabled", "jev_enabled"];
  if (keys.some(key => Object.hasOwn(value, key))) throw automationError("AUTOMATION_DEDICATED_SETTER_REQUIRED");
}

function rejectProfileNumber(value: object): void {
  if (Object.hasOwn(value, "profileNumber") || Object.hasOwn(value, "profile_number")) throw automationError("PROFILE_NUMBER_READ_ONLY");
}

function rejectSearchManagementMetadata(value: object): void {
  if (Object.hasOwn(value, "searchProviderManaged") || Object.hasOwn(value, "search_provider_managed")) {
    throw searchConfigError("SEARCH_MANAGEMENT_READ_ONLY");
  }
}

function rejectPrivacyMetadata(value: object): void {
  if (["privacyState", "privacyDiagnostic"].some(key => Object.hasOwn(value, key))) throw privacyError("PRIVACY_METADATA_READ_ONLY");
}

function rejectExtensionMetadata(value: object): void {
  if (["extensionsRevision", "extensions_revision", "extensionArtifacts", "extensionRuntime"].some(key => Object.hasOwn(value, key))) {
    throw extensionError("EXT_METADATA_READ_ONLY");
  }
}

/**
 * Parse + normalize the JSON `extensions` column. Back-compat: rows written
 * before the dedup feature lack `scope`/`version`, so default them (legacy
 * per-profile copies → scope "profile", unknown version → ""). This is why the
 * new fields need no SQL migration — the column is additive JSON.
 */
export function normalizeProfileExtensions(raw: unknown): ExtensionConfig[] {
  if (raw === null || raw === undefined || raw === "") return [];
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); } catch { throw extensionError("EXT_CONFIG_INVALID"); }
  }
  if (!Array.isArray(parsed) || parsed.length > 1000) throw extensionError("EXT_CONFIG_INVALID");
  const identities = new Set<string>(), bindingIds = new Set<string>();
  return parsed.map(rawEntry => {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) throw extensionError("EXT_CONFIG_INVALID");
    const e = rawEntry as Partial<ExtensionConfig>;
    const clean: ExtensionConfig = { id: e.id ?? "", name: e.name ?? "Extension", version: e.version ?? "", scope: e.scope ?? "profile", enabled: e.enabled ?? true, dir: e.dir ?? "", source: e.source ?? "file" };
    if (typeof clean.id !== "string" || !/^[A-Za-z0-9@{}][A-Za-z0-9@._{}+!-]{0,254}$/.test(clean.id)
      || typeof clean.name !== "string" || !clean.name.length || clean.name.length > 512 || /[\x00-\x1f]/.test(clean.name)
      || typeof clean.version !== "string" || clean.version.length > 128 || /[\\/\x00-\x1f]/.test(clean.version)
      || !["profile", "shared"].includes(clean.scope) || typeof clean.enabled !== "boolean" || !["web-store", "file", "folder"].includes(clean.source)) throw extensionError("EXT_CONFIG_INVALID");
    if (typeof clean.dir !== "string" || clean.dir.length > 4096 || /[\x00-\x1f:]/.test(clean.dir) || /^[\\/]/.test(clean.dir)
      || clean.dir.replace(/\\/g, "/").split("/").some(segment => segment === "." || segment === "..")) throw extensionError("EXT_CONFIG_INVALID");
    if (e.schemaVersion !== undefined && e.schemaVersion !== 2) throw extensionError("EXT_CONFIG_INVALID");
    if (e.schemaVersion === 2) {
      if (!e.artifactId || !EXTENSION_ARTIFACT_ID.test(e.artifactId) || !e.bindingId || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/.test(e.bindingId)
        || !["chromium", "firefox"].includes(e.family ?? "") || clean.scope !== "shared" || clean.dir !== "") throw extensionError("EXT_BINDING_INVALID");
      if (e.browserExtensionId !== undefined && (typeof e.browserExtensionId !== "string" || !/^[A-Za-z0-9@{}][A-Za-z0-9@._{}+!-]{0,254}$/.test(e.browserExtensionId))) throw extensionError("EXT_BINDING_INVALID");
      if (e.family === "chromium" && e.browserExtensionId !== undefined && !/^[a-p]{32}$/.test(e.browserExtensionId)) throw extensionError("EXT_BINDING_INVALID");
      Object.assign(clean, { schemaVersion: 2, artifactId: e.artifactId, bindingId: e.bindingId, family: e.family, ...(e.browserExtensionId ? { browserExtensionId: e.browserExtensionId } : {}) });
      if (bindingIds.has(e.bindingId)) throw extensionError("EXT_BINDING_DUPLICATE");
      bindingIds.add(e.bindingId);
    } else if (["artifactId", "bindingId", "family", "browserExtensionId"].some(key => Object.hasOwn(e, key))) throw extensionError("EXT_BINDING_INVALID");
    const identity = `${clean.family ?? "chromium"}\0${clean.browserExtensionId ?? clean.id}`;
    if (identities.has(identity)) throw extensionError("EXT_BINDING_DUPLICATE");
    identities.add(identity);
    return clean;
  });
}
const normalizeExtensions = normalizeProfileExtensions;
