import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { ProfileManager } from "@multizen/profile-manager";
import { extensionError, extensionFamilyForEngine, type BrowserEngine, type ExtensionArtifactV2, type ExtensionConfig, type ExtensionRuntimeItem, type ExtensionRuntimeReport, type Profile } from "@multizen/types";
import { resolveLoadDir } from "./extensionStore";
import { assertExtensionProfileStopped } from "./ExtensionProfileGuard";
import { assertNoLinks } from "./ExtensionFiles";

export const CHROMIUM_OBSERVER_ID = "hiegalankpplmnkfpnbhihoedgopaold";
export const FIREFOX_OBSERVER_ID = "multizen-extension-observer@local.invalid";
const OBSERVER_KEY = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqY5o15oZshzfLz4TAqD5ELOcNDEbdPEdwDrMFO2VT7BAu0EptPgQ/xhIOqBAtvplWB5ywvwa+ThhCyQiqShyB2qdgRZnYymtfOR2+4bzSxlxKcw1Pt5Iqlk5T0lCUF6Qzbx8VlBlL/4qqyU9gQIriTIHib0C/gonLkjS5rAiatrc75QP2nHqZ4Hv7ZjyiI21NcniCTI6k51rGFOMLUGp7GO6Sa8S7rPwb+Rj5N1jNOTO3+AdFdv3yu6LVsA4ytV51FOtRxCWhtJADJwCVY29S21QK+PgGkKzFLVDdvHEt3YIGhjnxUBgvw/ENhcW53MVyXyHTArhIvs/NghxigU/0QIDAQAB";
const MARKER = "multizen-managed-extensions.json";

export interface ExtensionRuntimeLibrary {
  getArtifact(artifactId: string): ExtensionArtifactV2 | undefined | null;
  artifactPath(artifactId: string): string;
  verifyArtifact(artifactId: string): Promise<void>;
  validateBindingsForEngine?(bindings: ExtensionConfig[], engine: BrowserEngine, requireInstalled?: boolean): Promise<void>;
  assertNativeBindingConflicts?(profile: Profile, engine: BrowserEngine): Promise<void>;
  retainArtifacts(artifactIds: string[], owner: string): (() => void) | Promise<() => void>;
  recordSignature?(artifactId: string, signature: "verified" | "invalid", evidence?: { verifier: string; engineVersion: string; checkedAt: string }): void | Promise<void>;
}

export interface ExtensionRuntimeOptions {
  profileManager: ProfileManager;
  library: ExtensionRuntimeLibrary;
  storeRoot: string;
  getDefaultEngine: () => BrowserEngine;
  onChanged?: (report: ExtensionRuntimeReport) => void;
  verificationTimeoutMs?: number;
}

interface ObservedExtension { id: string; name: string; version: string; enabled: boolean; type?: string }
interface OwnedFirefoxFile { artifactId: string; sha256: string }
interface FirefoxMarker { schemaVersion: 1; entries: Record<string, OwnedFirefoxFile> }
interface FirefoxJournal { schemaVersion: 1; stage: string; previous: FirefoxMarker; next: FirefoxMarker; operations: Array<{ id: string; previousHash?: string; nextHash?: string }> }

export interface PreparedExtensionLaunch {
  profileId: string;
  runSessionId: string;
  chromiumDirectories: string[];
  observerDirectory?: string;
  /** Exact task-owned loopback endpoint; only this port may bypass an environment proxy. */
  observerAddress?: string;
  chromiumObserverUrl?: string;
  firefoxPreferences: Record<string, boolean>;
  /** Wait for a new launch-specific native management inventory, never stale disk state. */
  finish(engineVersion?: string): Promise<ExtensionRuntimeReport>;
  /** Only release runtime retention after the process has exited. */
  close(): Promise<void>;
}

const digest = (value: Buffer): string => createHash("sha256").update(value).digest("hex");
const now = (): string => new Date().toISOString();

/** Read-only inventories from a first-party extension; no browser-control endpoint. */
export class ExtensionRuntime {
  private readonly active = new Map<string, { prepared: PreparedExtensionLaunch; profile: Profile; report: ExtensionRuntimeReport }>();
  private readonly last = new Map<string, ExtensionRuntimeReport>();
  constructor(private readonly options: ExtensionRuntimeOptions) {}

  async closeProfile(profileId: string): Promise<void> { await this.active.get(profileId)?.prepared.close(); }

  /** Also covers failed startup whose native process exit could not be proved. */
  activeEngine(profileId: string): BrowserEngine | undefined { return this.active.get(profileId)?.report.engine; }
  activeProfileIds(): string[] { return [...this.active.keys()]; }
  isEngineInUse(engine: BrowserEngine): boolean { return [...this.active.values()].some(run => run.report.engine === engine); }

  status(profileId: string): ExtensionRuntimeReport {
    const profile = this.options.profileManager.get(profileId);
    if (!profile) throw extensionError("PROFILE_NOT_FOUND");
    const engine = profile.engine ?? this.options.getDefaultEngine();
    const running = this.active.get(profileId);
    if (!running) {
      const previous = this.last.get(profileId);
      return { profileId, engine, checkedAt: now(), state: "pending", items: (profile.extensions ?? []).map(ext => ({ ...this.item(ext), state: ext.enabled ? "pending" : "disabled", ...(previous?.items.find(i => i.bindingId && i.bindingId === ext.bindingId)?.state === "failed" ? { reasonCode: "EXT_PREVIOUS_LAUNCH_FAILED" } : {}) })) };
    }
    if (JSON.stringify(profile.extensions ?? []) !== JSON.stringify(running.profile.extensions ?? [])) {
      return { ...running.report, state: "pending-restart", items: (profile.extensions ?? []).map(ext => {
        const observed = running.report.items.find(item => ext.bindingId ? item.bindingId === ext.bindingId : item.id === ext.id);
        const prior = running.profile.extensions?.find(item => ext.bindingId ? item.bindingId === ext.bindingId : item.id === ext.id);
        return observed && JSON.stringify(prior) === JSON.stringify(ext) ? observed : { ...this.item(ext), actualVersion: observed?.actualVersion, state: "pending-restart" };
      }) };
    }
    return structuredClone(running.report);
  }

  private item(ext: ExtensionConfig): ExtensionRuntimeItem {
    return { id: ext.id, bindingId: ext.bindingId, artifactId: ext.artifactId, browserExtensionId: ext.browserExtensionId, name: ext.name, expectedVersion: ext.version, state: ext.enabled ? "pending" : "disabled" };
  }

  async prepare(input: Profile, engine: BrowserEngine, userDataDir: string): Promise<PreparedExtensionLaunch> {
    if (this.active.has(input.id)) throw extensionError("EXT_SOURCE_BUSY");
    if (engine === "cloakbrowser" && (input.extensions ?? []).length) await assertExtensionProfileStopped(userDataDir);
    await this.options.library.validateBindingsForEngine?.(input.extensions ?? [], engine, true);
    await this.options.library.assertNativeBindingConflicts?.(input, engine);
    const profile = structuredClone(input), runSessionId = randomUUID();
    const artifactIds = [...new Set((profile.extensions ?? []).flatMap(e => e.artifactId ? [e.artifactId] : []))];
    const release = await this.options.library.retainArtifacts(artifactIds, `runtime:${profile.id}:${engine}:${runSessionId}`);
    let server: Server | undefined, observerDirectory: string | undefined, closed = false, closing: Promise<void> | undefined;
    let resolveFirst!: (list: ObservedExtension[]) => void;
    const first = new Promise<ObservedExtension[]>(resolveFirstValue => { resolveFirst = resolveFirstValue; });
    let lastObserved: ObservedExtension[] | undefined;
    const directories: string[] = [], artifacts = new Map<string, ExtensionArtifactV2>();
    const report: ExtensionRuntimeReport = { profileId: profile.id, engine, runSessionId, checkedAt: now(), state: "pending", items: (profile.extensions ?? []).map(ext => this.item(ext)) };
    const update = async (observed: ObservedExtension[], engineVersion?: string): Promise<ExtensionRuntimeReport> => {
      const stillCurrent = (): boolean => !closed && this.active.get(profile.id)?.prepared.runSessionId === runSessionId;
      const current = this.active.get(profile.id);
      if (!current || !stillCurrent()) return report;
      const byId = new Map(observed.map(e => [e.id, e]));
      let firefoxRecords: Array<Record<string, unknown>> = [];
      if (engine === "camoufox") {
        try { const json = JSON.parse(await readFile(join(userDataDir, "extensions.json"), "utf8")); firefoxRecords = Array.isArray(json.addons) ? json.addons : []; } catch { /* runtime inventory remains authoritative for activity */ }
      }
      if (!stillCurrent()) return report;
      const items: ExtensionRuntimeItem[] = [];
      for (const ext of profile.extensions ?? []) {
        const item = this.item(ext), artifact = ext.artifactId ? artifacts.get(ext.artifactId) : undefined;
        const id = artifact?.browserExtensionId ?? ext.browserExtensionId ?? ext.id;
        const actual = byId.get(id);
        if (!ext.enabled) { items.push({ ...item, actualId: actual?.id, actualVersion: actual?.version, state: actual?.enabled ? "failed" : "disabled", ...(actual?.enabled ? { reasonCode: "EXT_DISABLE_NOT_APPLIED" } : {}) }); continue; }
        if ((ext.family ?? "chromium") !== extensionFamilyForEngine(engine)) { items.push({ ...item, state: "failed", reasonCode: "EXT_FAMILY_MISMATCH" }); continue; }
        if (!actual) { items.push({ ...item, state: !ext.artifactId && !ext.browserExtensionId ? "unverified" : "failed", reasonCode: !ext.artifactId && !ext.browserExtensionId ? "EXT_LEGACY_ID_UNVERIFIED" : "EXT_RUNTIME_LOAD_FAILED" }); continue; }
        if (!actual.enabled || (ext.version && actual.version !== ext.version)) { items.push({ ...item, actualId: actual.id, actualVersion: actual.version, state: "failed", reasonCode: !actual.enabled ? "EXT_RUNTIME_DISABLED" : "EXT_RUNTIME_VERSION_CHANGED" }); continue; }
        if (engine === "camoufox" && artifact) {
          const native = firefoxRecords.find(e => e.id === actual.id && e.version === actual.version);
          if (!native || typeof native.signedState !== "number" || native.signedState <= 0) {
            items.push({ ...item, actualId: actual.id, actualVersion: actual.version, state: "unverified", reasonCode: "EXT_SIGNATURE_UNVERIFIED" }); continue;
          }
          await this.options.library.recordSignature?.(artifact.artifactId, "verified", { verifier: "firefox-native-signedState", engineVersion: engineVersion ?? report.engineVersion ?? "unknown", checkedAt: now() });
          if (!stillCurrent()) return report;
        }
        items.push({ ...item, actualId: actual.id, actualVersion: actual.version, state: "loaded" });
      }
      if (!stillCurrent()) return report;
      report.items = items; report.checkedAt = now(); if (engineVersion) report.engineVersion = engineVersion;
      report.state = items.some(i => i.state === "failed") ? "failed" : items.some(i => i.state === "unverified") ? "unverified" : items.some(i => i.state === "loaded") ? "loaded" : "disabled";
      this.options.onChanged?.(structuredClone(report));
      return structuredClone(report);
    };
    const prepared: PreparedExtensionLaunch = {
      profileId: profile.id, runSessionId, chromiumDirectories: directories,
      firefoxPreferences: {},
      finish: async engineVersion => {
        if (!(profile.extensions ?? []).length) { report.state = "disabled"; return report; }
        let timer: NodeJS.Timeout | undefined;
        const result = lastObserved ?? await Promise.race([first, new Promise<undefined>(done => { timer = setTimeout(() => done(undefined), this.options.verificationTimeoutMs ?? 15000); })]);
        if (timer) clearTimeout(timer);
        if (closed) return report;
        if (!result) {
          report.state = "unverified"; report.engineVersion = engineVersion; report.checkedAt = now();
          report.items = report.items.map(item => ({ ...item, state: "unverified", reasonCode: "EXT_RUNTIME_UNVERIFIED" }));
          this.options.onChanged?.(structuredClone(report)); return structuredClone(report);
        }
        return update(result, engineVersion);
      },
      close: () => closing ??= (async () => {
        closed = true; resolveFirst([]);
        if (server) { server.closeAllConnections(); await new Promise<void>(done => server!.close(() => done())); }
        if (this.active.get(profile.id)?.prepared.runSessionId === runSessionId) {
          this.active.delete(profile.id);
          this.last.set(profile.id, structuredClone(report));
        }
        release();
        // Keep the observer at one profile-owned path. Deleting an unpacked MV3
        // install between launches can leave Chromium's registered ID disabled.
        // Its expired per-launch callback token grants no access after this server closes.
      })(),
    };
    try {
      for (const ext of profile.extensions ?? []) {
        if (ext.artifactId) {
          const artifact = this.options.library.getArtifact(ext.artifactId);
          if (!artifact || artifact.digest !== ext.artifactId) throw extensionError("EXT_ARTIFACT_MISSING");
          artifacts.set(ext.artifactId, artifact);
          if (ext.enabled) await this.options.library.verifyArtifact(ext.artifactId);
          if (ext.enabled && artifact.signature === "invalid") throw extensionError("EXT_SIGNATURE_INVALID");
          if (artifact.family !== (ext.family ?? "chromium")) throw extensionError("EXT_FAMILY_MISMATCH");
        }
        if (engine === "cloakbrowser" && ext.enabled && (ext.family ?? "chromium") === "chromium") {
          const path = ext.artifactId ? this.options.library.artifactPath(ext.artifactId) : resolveLoadDir(ext, profile.dataDir, this.options.storeRoot);
          if (!(await lstat(path)).isDirectory() || !existsSync(join(path, "manifest.json"))) throw extensionError("EXT_ARTIFACT_MISSING");
          if (path.includes(",")) throw extensionError("EXT_PATH_UNSUPPORTED");
          if (!directories.includes(path)) directories.push(path);
        }
      }
      if (engine === "camoufox") {
        const hasManaged = (profile.extensions ?? []).some(e => e.family === "firefox") || existsSync(join(userDataDir, MARKER)) || existsSync(join(userDataDir, "multizen-extension-journal.json"));
        if (hasManaged) {
          await this.deployFirefox(profile, userDataDir, artifacts);
          Object.assign(prepared.firefoxPreferences, {
            "xpinstall.signatures.required": true,
            "extensions.update.enabled": false,
            "extensions.update.autoUpdateDefault": false,
            "extensions.webextensions.keepStorageOnUninstall": true,
            "extensions.webextensions.keepUuidOnUninstall": true,
          });
        }
      }
      this.active.set(profile.id, { prepared, profile, report });
      if ((profile.extensions ?? []).length) {
        const token = randomBytes(32).toString("hex");
        server = createServer((request, response) => {
          if (request.method !== "POST" || request.url !== `/${token}`) { response.writeHead(404).end(); return; }
          let bytes = 0; const chunks: Buffer[] = [];
          request.on("data", chunk => { bytes += chunk.length; if (bytes > 1024 * 1024) request.destroy(); else chunks.push(chunk); });
          request.on("end", () => {
            try {
              const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              if (!Array.isArray(data) || data.length > 2048 || data.some(e => !e || typeof e.id !== "string" || typeof e.version !== "string" || typeof e.name !== "string" || typeof e.enabled !== "boolean" || e.id.length > 256 || e.name.length > 1024)) throw new Error("invalid inventory");
              lastObserved = data as ObservedExtension[]; resolveFirst(lastObserved);
              response.writeHead(204).end(); void update(lastObserved).catch(() => {});
            } catch { response.writeHead(400).end(); }
          });
        });
        await new Promise<void>((done, fail) => { server!.once("error", fail); server!.listen(0, "127.0.0.1", done); });
        const port = (server.address() as { port: number }).port;
        prepared.observerAddress = `127.0.0.1:${port}`;
        observerDirectory = join(this.options.storeRoot, ".runtime", profile.id, "observer");
        await mkdir(observerDirectory, { recursive: true });
        const family = extensionFamilyForEngine(engine);
        // A fixed MV3 version may reuse a cached worker whose callback URL belongs to a previous launch.
        const seconds = Math.floor(Date.now() / 1000), observerVersion = `1.${Math.floor(seconds / 65536)}.${seconds % 65536}.${randomBytes(2).readUInt16BE()}`;
        const manifest = family === "chromium" ? { manifest_version: 3, key: OBSERVER_KEY, name: "MultiZen extension observer", version: observerVersion, permissions: ["management"], host_permissions: ["http://127.0.0.1/*"], background: { service_worker: "observer.js" } }
          : { manifest_version: 2, name: "MultiZen extension observer", version: "1.0.0", permissions: ["management", "http://127.0.0.1/*"], background: { scripts: ["observer.js"] }, browser_specific_settings: { gecko: { id: FIREFOX_OBSERVER_ID } } };
        const script = `const api=typeof browser==='undefined'?chrome:browser;const endpoint=${JSON.stringify(`http://127.0.0.1:${port}/${token}`)};async function report(){try{const all=await api.management.getAll();await fetch(endpoint,{method:'POST',headers:{'Content-Type':'text/plain'},body:JSON.stringify(all.map(e=>({id:e.id,name:e.name,version:e.version,enabled:e.enabled,type:e.type})))})}catch{}};api.runtime.onStartup.addListener(report);api.runtime.onInstalled.addListener(report);for(const event of ['onInstalled','onUninstalled','onEnabled','onDisabled'])api.management[event]?.addListener(()=>{void report()});void report();setTimeout(report,1000);setTimeout(report,3000);setInterval(report,30000);`;
        await Promise.all([writeFile(join(observerDirectory, "manifest.json"), JSON.stringify(manifest)), writeFile(join(observerDirectory, "observer.js"), script)]);
        prepared.observerDirectory = observerDirectory;
        await writeFile(join(observerDirectory, "observer.html"), '<!doctype html><meta charset="utf-8"><title>MultiZen extension verification</title><script src="observer.js"></script>');
        if (engine === "cloakbrowser") prepared.chromiumObserverUrl = `chrome-extension://${CHROMIUM_OBSERVER_ID}/observer.html`;
        if (engine === "cloakbrowser") directories.push(observerDirectory);
      }
      return prepared;
    } catch (error) { await prepared.close(); throw error; }
  }

  /** Only files named in our marker may be replaced/removed. Native installs remain native. */
  private async deployFirefox(profile: Profile, userDataDir: string, artifacts: Map<string, ExtensionArtifactV2>): Promise<void> {
    await assertExtensionProfileStopped(userDataDir);
    await mkdir(userDataDir, { recursive: true });
    const base = join(userDataDir, "extensions"), markerPath = join(userDataDir, MARKER);
    await mkdir(base, { recursive: true });
    if ((await lstat(base)).isSymbolicLink()) throw extensionError("EXT_ARCHIVE_UNSAFE");
    const pathFor = (id: string): string => {
      if (!/^[a-zA-Z0-9@._{}-]{1,200}$/.test(id) || [".", ".."].includes(id)) throw extensionError("EXT_ID_MISMATCH");
      const path = resolve(base, `${id}.xpi`); if (!path.startsWith(resolve(base) + sep)) throw extensionError("EXT_ARCHIVE_UNSAFE"); return path;
    };
    const journalPath = join(userDataDir, "multizen-extension-journal.json");
    const invalidateStartupCache = async (): Promise<void> => {
      // Offline XPI replacement must invalidate derived registration caches.
      // Keep prefs, extensions.json, UUID mappings and all extension storage intact.
      for (const name of ["addonStartup.json.lz4", "startupCache"]) {
        const path = resolve(userDataDir, name);
        if (!path.startsWith(resolve(userDataDir) + sep)) throw extensionError("EXT_ARCHIVE_UNSAFE");
        if (!existsSync(path)) continue;
        await assertNoLinks(path);
        await rm(path, { recursive: name === "startupCache", force: true });
      }
    };
    const readMarker = async (): Promise<FirefoxMarker> => {
      if (!existsSync(markerPath)) return { schemaVersion: 1, entries: {} };
      if ((await lstat(markerPath)).isSymbolicLink()) throw extensionError("EXT_ARCHIVE_UNSAFE");
      const value = JSON.parse(await readFile(markerPath, "utf8"));
      if (value.schemaVersion !== 1 || !value.entries || Array.isArray(value.entries)) throw extensionError("EXT_RUNTIME_METADATA_INVALID");
      return value;
    };
    const recover = async (): Promise<void> => {
      if (!existsSync(journalPath)) return;
      if ((await lstat(journalPath)).isSymbolicLink() || (await lstat(journalPath)).size > 1024 * 1024) throw extensionError("EXT_RUNTIME_METADATA_INVALID");
      const journal: FirefoxJournal = JSON.parse(await readFile(journalPath, "utf8"));
      if (journal.schemaVersion !== 1 || !/^\.multizen-extension-stage-[a-f0-9-]{36}$/.test(journal.stage) || !Array.isArray(journal.operations) || journal.operations.length > 1000) throw extensionError("EXT_RUNTIME_METADATA_INVALID");
      const transaction = join(userDataDir, journal.stage);
      if (!existsSync(transaction) || (await lstat(transaction)).isSymbolicLink()) throw extensionError("EXT_RUNTIME_METADATA_INVALID");
      const current = await readMarker();
      const committed = JSON.stringify(current) === JSON.stringify(journal.next);
      if (!committed && JSON.stringify(current) !== JSON.stringify(journal.previous)) throw extensionError("EXT_NATIVE_INSTALL_CONFLICT");
      for (const item of journal.operations) {
        const path = pathFor(item.id), backup = join(transaction, `${item.id}.old`);
        if (item.previousHash && !/^[a-f0-9]{64}$/.test(item.previousHash) || item.nextHash && !/^[a-f0-9]{64}$/.test(item.nextHash)) throw extensionError("EXT_RUNTIME_METADATA_INVALID");
        const actual = existsSync(path) ? digest(await readFile(path)) : undefined;
        if (actual && actual !== item.previousHash && actual !== item.nextHash) throw extensionError("EXT_NATIVE_INSTALL_CONFLICT");
        if (committed) { if (actual !== item.nextHash) throw extensionError("EXT_ARTIFACT_CORRUPT"); continue; }
        if (item.previousHash) {
          if (!existsSync(backup) || (await lstat(backup)).isSymbolicLink() || digest(await readFile(backup)) !== item.previousHash) throw extensionError("EXT_ARTIFACT_CORRUPT");
          await cp(backup, path);
        } else await rm(path, { force: true });
      }
      if (journal.operations.length) await invalidateStartupCache();
      await rm(journalPath, { force: true });
      await rm(transaction, { recursive: true, force: true });
    };
    await recover();
    const previous = await readMarker(), next: FirefoxMarker = { schemaVersion: 1, entries: {} };
    for (const [id, entry] of Object.entries(previous.entries)) {
      const path = pathFor(id);
      if (typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw extensionError("EXT_RUNTIME_METADATA_INVALID");
      if (existsSync(path) && ((await lstat(path)).isSymbolicLink() || digest(await readFile(path)) !== entry.sha256)) throw extensionError("EXT_NATIVE_INSTALL_CONFLICT");
    }
    const desired = (profile.extensions ?? []).filter(e => e.family === "firefox" && e.enabled);
    for (const ext of desired) {
      const artifact = ext.artifactId ? artifacts.get(ext.artifactId) : undefined;
      if (!artifact || !artifact.browserExtensionId) throw extensionError("EXT_ID_UNPRESERVABLE");
      const id = artifact.browserExtensionId, destination = pathFor(id), source = this.options.library.artifactPath(artifact.artifactId);
      if (next.entries[id]) throw extensionError("EXT_CONTENT_CONFLICT");
      if (existsSync(destination) && !previous.entries[id]) throw extensionError("EXT_NATIVE_INSTALL_CONFLICT");
      if (!(await lstat(source)).isFile() || (await lstat(source)).isSymbolicLink()) throw extensionError("EXT_ARTIFACT_MISSING");
      const sha256 = digest(await readFile(source)); if (sha256 !== artifact.digest) throw extensionError("EXT_ARTIFACT_CORRUPT");
      next.entries[id] = { artifactId: artifact.artifactId, sha256 };
    }
    const stageName = `.multizen-extension-stage-${randomUUID()}`, transaction = join(userDataDir, stageName);
    await mkdir(transaction, { recursive: true });
    const journal: FirefoxJournal = { schemaVersion: 1, stage: stageName, previous, next, operations: [] };
    let journalPublished = false;
    try {
      for (const [id, entry] of Object.entries(next.entries)) {
        const path = pathFor(id);
        if (previous.entries[id]?.sha256 === entry.sha256 && existsSync(path)) continue;
        const stage = join(transaction, `${id}.new`); await cp(this.options.library.artifactPath(entry.artifactId), stage);
        const previousHash = existsSync(path) ? digest(await readFile(path)) : undefined;
        if (previousHash) await cp(path, join(transaction, `${id}.old`));
        journal.operations.push({ id, previousHash, nextHash: entry.sha256 });
      }
      for (const id of Object.keys(previous.entries)) {
        if (next.entries[id] || !existsSync(pathFor(id))) continue;
        const path = pathFor(id); await cp(path, join(transaction, `${id}.old`)); journal.operations.push({ id, previousHash: previous.entries[id]!.sha256 });
      }
      const pendingJournal = join(transaction, "journal.json"); await writeFile(pendingJournal, JSON.stringify(journal)); await rename(pendingJournal, journalPath); journalPublished = true;
      for (const item of journal.operations) {
        const path = pathFor(item.id);
        if (item.nextHash) await rename(join(transaction, `${item.id}.new`), path);
        else await rm(path, { force: true });
      }
      const markerStage = join(transaction, "marker.json"); await writeFile(markerStage, JSON.stringify(next)); await rename(markerStage, markerPath);
      if (journal.operations.length) await invalidateStartupCache();
      await rm(journalPath, { force: true }); journalPublished = false;
    } catch (error) {
      if (journalPublished) await recover();
      throw error;
    } finally { if (!existsSync(journalPath)) await rm(transaction, { recursive: true, force: true }).catch(() => {}); }
  }
}

/** Adds only the observer path to the already-prepared native config; fingerprints are not regenerated. */
export function withFirefoxObserverEnvironment(env: Record<string, string | undefined>, directory?: string): Record<string, string> {
  const result = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  if (!directory) return result;
  const keys = Object.keys(result).filter(key => /^CAMOU_CONFIG_\d+$/.test(key)).sort((a, b) => Number(a.slice(13)) - Number(b.slice(13)));
  if (!keys.length) throw extensionError("EXT_RUNTIME_CONFIG_INVALID");
  const config = JSON.parse(keys.map(key => result[key]).join(""));
  if (!config || typeof config !== "object" || Array.isArray(config)) throw extensionError("EXT_RUNTIME_CONFIG_INVALID");
  config.addons = [...new Set([...(Array.isArray(config.addons) ? config.addons : []), directory])];
  for (const key of keys) delete result[key];
  const text = JSON.stringify(config);
  for (let index = 0; index < text.length; index += 2047) result[`CAMOU_CONFIG_${index / 2047 + 1}`] = text.slice(index, index + 2047);
  return result;
}
