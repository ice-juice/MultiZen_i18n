import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { join, resolve, relative, sep, isAbsolute } from "node:path";
import type { ProfileManager } from "@multizen/profile-manager";
import type {
  BrowserEngine,
  ExtensionApplyInput,
  ExtensionApplyPreview,
  ExtensionApplyPreviewRow,
  ExtensionArtifactV2,
  ExtensionConfig,
  ExtensionDraft,
  ExtensionExportInput,
  ExtensionExtractInput,
  ExtensionImportOptions,
  ExtensionJob,
  ExtensionJobItem,
  ExtensionLease,
  ExtensionLibraryEntry,
  ExtensionLibraryQuery,
  ExtensionRuntimeReport,
  ExtensionScanResult,
  ExtensionSignature,
  Profile,
  ProfileExtensionBindingV2,
} from "@multizen/types";
import { ExtensionArtifactStore, type ArtifactImportOptions } from "./ExtensionArtifactStore";
import {
  InstalledExtensionScanner,
  type InstalledExtensionSource,
} from "./InstalledExtensionScanner";
import { extensionError, extensionErrorCode, extensionNeed as need } from "./extensionErrors";
import { EXTENSION_LIMITS } from "./ExtensionFiles";
import { downloadCrxById, parseExtensionId } from "./webstoreDownload";
import { assertExtensionProfileStopped } from "./ExtensionProfileGuard";

export interface ExtensionsServiceDeps {
  profileManager: ProfileManager;
  extensionStoreRoot: string;
  engineVersion: () => string;
  engineVersionFor?: (engine: BrowserEngine) => string | undefined;
  getEngineVersion?: (engine: BrowserEngine) => string | undefined;
  getEngine?: (profile: Profile) => BrowserEngine;
  isRunning?: (profileId: string) => boolean;
  isBusy?: (profileId: string) => boolean;
  reserveStoppedProfile?: (profileId: string) => () => void;
  onJobChanged?: (job: ExtensionJob) => void;
  trackOperation?: <T>(operation: () => Promise<T>) => Promise<T>;
  runtimeStatus?: (profileId: string) => ExtensionRuntimeReport;
}
interface ScanSnapshot {
  result: ExtensionScanResult;
  sources: Map<string, InstalledExtensionSource>;
  expiresAt: number;
  revision: number;
}
interface ApplySnapshot {
  preview: ExtensionApplyPreview;
  expiresAt: number;
}
const now = () => new Date().toISOString();
const safeOperationId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/.test(value);
const stamp = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const draftTtl = 10 * 60 * 1000;

/** Program artifacts and per-environment bindings are separate from all browser state. */
export class ExtensionsService {
  private readonly pm: ProfileManager;
  private readonly store: ExtensionArtifactStore;
  private readonly scanner: InstalledExtensionScanner;
  private readonly scans = new Map<string, ScanSnapshot>();
  private readonly previews = new Map<string, ApplySnapshot>();
  private readonly tasks = new Map<string, Promise<void>>();
  private readonly profileQueues = new Map<string, Promise<unknown>>();
  private readonly sessionId = randomUUID();
  private initializing?: Promise<void>;
  private storeCommit: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: ExtensionsServiceDeps) {
    this.pm = deps.profileManager;
    this.store = new ExtensionArtifactStore(deps.extensionStoreRoot);
    this.scanner = new InstalledExtensionScanner({
      storeRoot: deps.extensionStoreRoot,
      getArtifact: (id) => this.getArtifact(id),
      artifactPath: (artifact) => this.store.path(artifact),
      builtinIds: ["hiegalankpplmnkfpnbhihoedgopaold", "multizen-extension-observer@local.invalid"],
    });
  }

  initialize(): Promise<void> {
    return (this.initializing ??= this.initializeOnce());
  }
  private async initializeOnce(): Promise<void> {
    for (const job of this.pm.extensionLibrary.recoverInterruptedJobs()) {
      if (job.kind === "export" && typeof job.checkpoint?.exportDestination === "string") {
        try {
          await this.store.recoverExport(job.checkpoint.exportDestination, job.jobId);
        } catch (error) {
          // A linked/locked destination remains visible as a failed recovery;
          // no unsafe path is followed and the original output is untouched.
          job.reasonCode = extensionErrorCode(error);
        }
      }
      const committed = job.checkpoint?.commits as
        | Record<string, { revision: number; bindingsHash?: string }>
        | undefined;
      for (const item of job.items) {
        if (!["running", "queued"].includes(item.state)) continue;
        const target = item.profileId && committed?.[item.profileId];
        const profile = item.profileId ? this.pm.get(item.profileId) : null;
        if (
          target &&
          profile &&
          target.bindingsHash &&
          this.pm.getExtensionRevision(profile.id) === target.revision &&
          stamp(profile.extensions ?? []) === target.bindingsHash
        ) {
          item.state = "pending";
          item.reasonCode = undefined;
        } else {
          item.state = "failed";
          item.reasonCode = "EXT_JOB_INTERRUPTED";
        }
      }
      job.state = job.items.some((item) => item.state === "failed") ? "failed" : "completed";
      this.saveJob(job);
    }
    for (const lease of this.pm.extensionLibrary.listLeases()) {
      if (
        lease.kind === "job" &&
        !this.pm.extensionLibrary.getJob(lease.ownerId)?.state.match(/^(queued|running)$/)
      )
        this.pm.extensionLibrary.releaseLease(lease.leaseId);
      if (lease.kind === "runtime") {
        const owner = /^runtime:([a-f0-9-]{36}):(?:(cloakbrowser|camoufox):)?([a-f0-9-]{36})$/.exec(
          lease.ownerId,
        );
        const profile = owner ? this.pm.get(owner[1]!) : null;
        if (profile && !this.running(profile.id) && !this.deps.isBusy?.(profile.id)) {
          try {
            const engines = owner![2]
              ? [owner![2] as BrowserEngine]
              : (["cloakbrowser", "camoufox"] as const);
            for (const engine of engines)
              await assertExtensionProfileStopped(join(profile.dataDir, "engines", engine));
            this.pm.extensionLibrary.releaseLease(lease.leaseId);
          } catch {
            /* Unknown/active external ownership retains the artifact conservatively. */
          }
        }
      }
    }
    await this.migrateLegacy();
  }

  getArtifact(id: string): ExtensionArtifactV2 | null {
    return this.pm.extensionLibrary.get(id);
  }
  artifactPath(id: string): string {
    return this.store.path(this.requireArtifact(id));
  }
  verifyArtifact(id: string): Promise<void> {
    return this.store.verify(this.requireArtifact(id));
  }
  async validateBindingsForEngine(
    bindings: ExtensionConfig[],
    engine: BrowserEngine,
    requireInstalled = false,
  ): Promise<void> {
    need(engine === "cloakbrowser" || engine === "camoufox", "EXT_FAMILY_MISMATCH");
    need(
      Array.isArray(bindings) && bindings.length <= EXTENSION_LIMITS.artifacts,
      "EXT_INPUT_INVALID",
    );
    for (const binding of bindings) {
      if (!binding.enabled) continue;
      need(
        (binding.family ?? "chromium") === (engine === "camoufox" ? "firefox" : "chromium"),
        "EXT_FAMILY_MISMATCH",
      );
      if (!binding.artifactId) continue;
      const artifact = this.requireArtifact(binding.artifactId);
      await this.store.verify(artifact);
      need(artifact.signature !== "invalid", "EXT_SIGNATURE_INVALID");
      if (requireInstalled) need(this.targetEngineVersion(engine), "EXT_ENGINE_NOT_READY");
      const reason = this.compatibilityReason(artifact, engine);
      need(!reason, reason ?? "EXT_ENGINE_INCOMPATIBLE");
    }
  }
  async assertNativeBindingConflicts(profile: Profile, engine: BrowserEngine): Promise<void> {
    if (engine !== "cloakbrowser") return; // Firefox ownership is enforced by its transactional deployment marker.
    const native = await this.scanner.scanNative(profile, engine);
    for (const binding of profile.extensions ?? []) {
      if (!binding.enabled || !binding.artifactId || binding.family !== "chromium") continue;
      const artifact = this.requireArtifact(binding.artifactId);
      for (const source of native.filter(
        (item) => item.candidate.browserExtensionId === artifact.browserExtensionId,
      )) {
        need(
          source.candidate.source !== "builtin" &&
            source.candidate.reasonCode !== "EXT_POLICY_MANAGED",
          "EXT_NATIVE_INSTALL_CONFLICT",
        );
        need(source.sourcePath, "EXT_NATIVE_INSTALL_CONFLICT");
        const current = resolve(source.sourcePath),
          desired = resolve(this.artifactPath(artifact.artifactId));
        if (current.toLowerCase() === desired.toLowerCase()) {
          await this.verifyArtifact(artifact.artifactId);
          continue;
        }
        const storeV2 = resolve(this.deps.extensionStoreRoot, "v2"),
          rel = relative(storeV2, current);
        const parts = rel.split(sep),
          old =
            !isAbsolute(rel) &&
            !rel.startsWith("..") &&
            parts.length === 2 &&
            parts[1] === "payload"
              ? this.getArtifact(parts[0]!)
              : null;
        if (
          old &&
          old.family === "chromium" &&
          old.browserExtensionId === artifact.browserExtensionId
        ) {
          await this.store.verify(old);
          continue;
        }
        // A legacy path is only accepted with a matching ext reference that proves application ownership.
        const legacy = this.pm
          .allExtensionRefs()
          .find(
            ({ ext, dataDir }) =>
              !ext.artifactId &&
              (ext.browserExtensionId ?? ext.id) === artifact.browserExtensionId &&
              resolve(
                ext.scope === "shared"
                  ? join(this.deps.extensionStoreRoot, ext.id, ext.version || "0")
                  : join(dataDir, ext.dir),
              ).toLowerCase() === current.toLowerCase(),
          );
        if (legacy && source.candidate.extractable && source.sourcePublicKey) {
          await this.scanner.verifySource(source);
          continue;
        }
        throw extensionError("EXT_NATIVE_INSTALL_CONFLICT");
      }
    }
  }
  /** Archive restore publishes files and binds them in SQLite before collection can interleave. */
  withStoreCommit<T>(operation: () => Promise<T>): Promise<T> {
    return this.commitStore(operation);
  }
  recordSignature(
    id: string,
    signature: ExtensionSignature,
    evidence?: ExtensionArtifactV2["signatureEvidence"],
  ): void {
    const artifact = this.requireArtifact(id);
    this.pm.extensionLibrary.upsert({
      ...artifact,
      signature,
      ...(evidence ? { signatureEvidence: evidence } : {}),
    });
  }
  retainArtifacts(
    ids: string[],
    ownerId: string,
    kind: ExtensionLease["kind"] = "runtime",
  ): () => void {
    const unique = this.ids(ids);
    if (!unique.length) return () => {};
    const leaseId = randomUUID();
    this.pm.extensionLibrary.putLease({
      leaseId,
      kind,
      ownerId,
      artifactIds: unique,
      createdAt: now(),
    });
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.pm.extensionLibrary.releaseLease(leaseId);
      }
    };
  }
  list(profileId: string): ExtensionConfig[] {
    return this.pm.get(profileId)?.extensions ?? [];
  }
  storeEntries(): ExtensionConfig[] {
    return this.pm.extensionLibrary
      .list({ family: "chromium" })
      .map((artifact) => this.binding(artifact));
  }
  async libraryList(query: ExtensionLibraryQuery = {}): Promise<ExtensionLibraryEntry[]> {
    const rows = this.pm.extensionLibrary.list(query);
    return Promise.all(
      rows.map(async (row) => {
        try {
          await this.store.verify(row);
          return { ...row, integrity: "valid" as const };
        } catch (error) {
          return {
            ...row,
            integrity: existsSync(this.store.path(row))
              ? ("invalid" as const)
              : ("missing" as const),
            reasonCode: extensionErrorCode(error),
          };
        }
      }),
    );
  }

  async importFile(
    sourcePath: string,
    options: ExtensionImportOptions = {},
  ): Promise<ExtensionArtifactV2[]> {
    options = this.importOptions(options);
    const job = this.newJob("import", randomUUID(), { options }, [
      { itemId: randomUUID(), state: "queued" },
    ]);
    job.state = "running";
    job.items[0]!.state = "running";
    this.saveJob(job);
    try {
      const artifacts = await this.importPrograms(
        sourcePath,
        { ...options, pin: true },
        () => !this.cancelled(job),
      );
      if (this.cancelled(job) && artifacts.length === 0) {
        job.state = "cancelled";
        job.items[0]!.state = "cancelled";
        this.saveJob(job);
        return [];
      }
      job.artifactIds = artifacts.map((a) => a.artifactId);
      job.items = artifacts.map((a) => ({
        itemId: randomUUID(),
        artifactId: a.artifactId,
        name: a.name,
        state: "pending",
      }));
      job.state = "completed";
      this.saveJob(job);
      return artifacts;
    } catch (error) {
      job.state = "failed";
      job.items[0]!.state = "failed";
      job.reasonCode = job.items[0]!.reasonCode = extensionErrorCode(error);
      this.saveJob(job);
      throw error;
    }
  }
  importFolder(
    sourcePath: string,
    options: ExtensionImportOptions = {},
  ): Promise<ExtensionArtifactV2[]> {
    return this.importFile(sourcePath, options);
  }
  async prepareFromFile(sourcePath: string): Promise<ExtensionConfig> {
    const artifacts = await this.importFile(sourcePath, { family: "chromium" });
    need(artifacts.length === 1, "EXT_EXPORT_FORMAT_INVALID");
    return this.binding(artifacts[0]!);
  }
  async prepareFromWebStore(urlOrId: string): Promise<ExtensionConfig> {
    const id = parseExtensionId(urlOrId),
      source = await downloadCrxById(id, this.deps.engineVersion());
    try {
      const artifacts = await this.importPrograms(source, {
        family: "chromium",
        sourceKind: "web-store",
        expectedBrowserId: id,
        pin: true,
      });
      return this.binding(artifacts[0]!);
    } finally {
      await rm(source, { force: true }).catch(() => {});
    }
  }
  async installFromFile(profileId: string, sourcePath: string): Promise<ExtensionConfig> {
    const release = this.pm.beginProfileDataMutation(profileId);
    try {
      this.assertMutable(profileId);
      const cfg = await this.prepareFromFile(sourcePath);
      await this.legacyAttach(profileId, cfg);
      return cfg;
    } finally {
      release();
    }
  }
  async installFromWebStore(profileId: string, urlOrId: string): Promise<ExtensionConfig> {
    const release = this.pm.beginProfileDataMutation(profileId);
    try {
      this.assertMutable(profileId);
      const cfg = await this.prepareFromWebStore(urlOrId);
      await this.legacyAttach(profileId, cfg);
      return cfg;
    } finally {
      release();
    }
  }
  async remove(profileId: string, extId: string): Promise<void> {
    await this.serial(profileId, async () => {
      this.assertMutable(profileId);
      const p = this.requireProfile(profileId),
        revision = this.pm.getExtensionRevision(profileId);
      const bindings = p.extensions ?? [];
      const match = bindings.find((e) => (e.bindingId ?? e.id) === extId || e.id === extId);
      if (match)
        this.pm.replaceExtensions(
          profileId,
          revision,
          bindings.filter((e) => e !== match),
        );
    });
  }
  setEnabled(profileId: string, extId: string, enabled: boolean): void {
    need(typeof enabled === "boolean", "EXT_INPUT_INVALID");
    this.assertMutable(profileId);
    const p = this.requireProfile(profileId),
      revision = this.pm.getExtensionRevision(profileId);
    this.pm.replaceExtensions(
      profileId,
      revision,
      (p.extensions ?? []).map((e) =>
        (e.bindingId ?? e.id) === extId || e.id === extId ? { ...e, enabled } : e,
      ),
    );
  }
  async scanInstalled(profileId: string): Promise<ExtensionScanResult> {
    const profile = this.requireProfile(profileId),
      engine = this.engine(profile);
    this.expireTokens();
    const sources = await this.scanner.scan(profile, engine);
    const result: ExtensionScanResult = {
      scanId: randomUUID(),
      profileId,
      engine,
      profileRunning: this.running(profileId),
      scannedAt: now(),
      items: sources.map((s) => s.candidate),
    };
    this.scans.set(result.scanId, {
      result,
      sources: new Map(sources.map((s) => [s.candidate.itemId, s])),
      expiresAt: Date.now() + 15 * 60 * 1000,
      revision: this.pm.getExtensionRevision(profileId),
    });
    return result;
  }
  extract(input: ExtensionExtractInput): ExtensionJob {
    const prior = this.repeated(input.operationId, "extract", input);
    if (prior) return prior;
    const scan = this.requireScan(input.scanId),
      sources = this.selected(scan, input.itemIds);
    const job = this.newJob(
      "extract",
      input.operationId,
      input,
      sources.map((source) => ({
        itemId: source.candidate.itemId,
        profileId: scan.result.profileId,
        name: source.candidate.name,
        state: "queued",
      })),
    );
    job.artifactIds = sources.flatMap((source) =>
      source.candidate.artifactId ? [source.candidate.artifactId] : [],
    );
    this.saveJob(job);
    this.schedule(job, async (job) => {
      await this.withSourceReservation(scan, sources, async () => {
        for (const [index, source] of sources.entries()) {
          if (this.cancelled(job)) break;
          const item = job.items[index]!;
          item.state = "running";
          this.saveJob(job);
          try {
            const artifact = await this.extractOne(
              scan,
              source,
              input.allowNewIdentity === true,
              input.pin !== false,
            );
            item.artifactId = artifact.artifactId;
            item.state = "pending";
            job.artifactIds.push(artifact.artifactId);
          } catch (error) {
            item.state = "failed";
            item.reasonCode = extensionErrorCode(error);
          }
          this.saveJob(job);
        }
      });
    });
    return job;
  }
  exportItems(input: ExtensionExportInput, destination: string): ExtensionJob {
    const prior = this.repeated(input.operationId, "export", { input, destination });
    if (prior) return prior;
    need(typeof destination === "string" && destination.length > 0, "EXT_INPUT_INVALID");
    const selectedIds = input.artifactIds ? this.ids(input.artifactIds) : [];
    const scan = input.scanId ? this.requireScan(input.scanId) : undefined,
      sources = scan ? this.selected(scan, input.itemIds ?? []) : [];
    need(selectedIds.length > 0 !== sources.length > 0, "EXT_INPUT_INVALID");
    const job = this.newJob("export", input.operationId, { input, destination }, [
      { itemId: randomUUID(), state: "queued" },
    ]);
    job.artifactIds = selectedIds;
    job.checkpoint = { ...job.checkpoint, exportDestination: destination };
    this.saveJob(job);
    this.schedule(job, async (job) => {
      const artifacts = selectedIds.map((id) => this.requireArtifact(id));
      if (scan)
        await this.withSourceReservation(scan, sources, async () => {
          for (const source of sources) {
            if (this.cancelled(job)) return;
            const artifact = await this.extractOne(
              scan,
              source,
              input.allowNewIdentity === true,
              false,
            );
            artifacts.push(artifact);
            job.artifactIds.push(artifact.artifactId);
            this.saveJob(job);
          }
        });
      if (this.cancelled(job)) return;
      const release = this.retainArtifacts(
        artifacts.map((a) => a.artifactId),
        job.jobId,
        "job",
      );
      try {
        job.items[0]!.state = "running";
        this.saveJob(job);
        await this.store.export(artifacts, destination, input.format, () => !this.cancelled(job), job.jobId);
        job.items[0]!.state = "pending";
        job.outputPath = destination;
      } finally {
        release();
      }
    });
    return job;
  }
  async previewApply(artifactIds: string[], profileIds: string[]): Promise<ExtensionApplyPreview> {
    const artifacts = this.ids(artifactIds).map((id) => this.requireArtifact(id));
    const identities = new Map<string, number>();
    for (const artifact of artifacts) {
      const id = `${artifact.family}:${artifact.browserExtensionId ?? artifact.artifactId}`;
      identities.set(id, (identities.get(id) ?? 0) + 1);
    }
    need(
      artifacts.length > 0 &&
        Array.isArray(profileIds) &&
        profileIds.length > 0 &&
        profileIds.length <= 100,
      "EXT_INPUT_INVALID",
    );
    const rows: ExtensionApplyPreviewRow[] = [];
    for (const id of [...new Set(profileIds)]) {
      const profile = this.requireProfile(id),
        engine = this.engine(profile),
        revision = this.pm.getExtensionRevision(id);
      let native: InstalledExtensionSource[] = [],
        scanError: string | undefined;
      try {
        native = await this.scanner.scan(profile, engine);
      } catch (error) {
        scanError = extensionErrorCode(error);
      }
      for (const artifact of artifacts) {
        const existing = (profile.extensions ?? []).find(
          (e) =>
            (e.family ?? "chromium") === artifact.family &&
            ((e.browserExtensionId ?? e.id) === artifact.browserExtensionId ||
              e.artifactId === artifact.artifactId),
        );
        const row: ExtensionApplyPreviewRow = {
          profileId: id,
          profileName: profile.name,
          artifactId: artifact.artifactId,
          artifactName: artifact.name,
          targetEngine: engine,
          expectedRevision: revision,
          running: this.running(id),
          status: "ready",
          requestedVersion: artifact.version,
          ...(existing
            ? {
                currentVersion: existing.version,
                existingBindingId: existing.bindingId ?? existing.id,
                existingEnabled: existing.enabled,
              }
            : {}),
          allowedActions: ["add", "skip"],
        };
        try {
          await this.store.verify(artifact);
        } catch (error) {
          row.status = "incompatible";
          row.reasonCode = extensionErrorCode(error);
        }
        if (
          (identities.get(
            `${artifact.family}:${artifact.browserExtensionId ?? artifact.artifactId}`,
          ) ?? 0) > 1
        ) {
          row.status = "conflict";
          row.reasonCode = "EXT_MULTIPLE_VERSIONS_SELECTED";
          row.allowedActions = ["skip"];
          rows.push(row);
          continue;
        }
        if (row.status === "incompatible") {
          /* Integrity failures take precedence. */
        } else if (this.deps.isBusy?.(id)) {
          row.status = "busy";
          row.reasonCode = "EXT_SOURCE_BUSY";
        } else if ((engine === "camoufox" ? "firefox" : "chromium") !== artifact.family) {
          row.status = "incompatible";
          row.reasonCode = "EXT_FAMILY_MISMATCH";
        } else if (scanError) {
          row.status = "busy";
          row.reasonCode = scanError;
        } else if (artifact.signature === "invalid") {
          row.status = "incompatible";
          row.reasonCode = "EXT_SIGNATURE_INVALID";
        } else if (this.compatibilityReason(artifact, engine)) {
          row.status = "incompatible";
          row.reasonCode = this.compatibilityReason(artifact, engine);
        } else if (
          native.some(
            (n) =>
              n.candidate.source !== "managed" &&
              n.candidate.browserExtensionId === artifact.browserExtensionId,
          )
        ) {
          row.status = "native-conflict";
          row.reasonCode = "EXT_NATIVE_INSTALL_CONFLICT";
        } else if (existing?.artifactId === artifact.artifactId) {
          row.status = "already-installed";
          row.allowedActions = existing.enabled ? ["skip"] : ["enable", "skip"];
        } else if (existing) {
          row.status = "conflict";
          row.reasonCode =
            existing.version === artifact.version ? "EXT_CONTENT_CONFLICT" : "EXT_VERSION_CONFLICT";
          row.allowedActions = ["replace", "skip"];
        }
        if (["busy", "incompatible", "native-conflict"].includes(row.status))
          row.allowedActions = ["skip"];
        if (row.status === "ready" && !this.targetEngineVersion(engine)) {
          row.status = "pending-verification";
          row.reasonCode = "EXT_ENGINE_NOT_READY";
        } else if (row.status === "ready" && artifact.requirements.nativeMessaging)
          row.reasonCode = "EXT_NATIVE_HOST_REQUIRED";
        rows.push(row);
      }
    }
    const preview = { previewId: randomUUID(), createdAt: now(), rows };
    this.previews.set(preview.previewId, { preview, expiresAt: Date.now() + 15 * 60 * 1000 });
    return preview;
  }
  apply(input: ExtensionApplyInput): ExtensionJob {
    const prior = this.repeated(input.operationId, "apply", input);
    if (prior) return prior;
    const snapshot = this.previews.get(input.previewId);
    need(snapshot && snapshot.expiresAt > Date.now(), "EXT_PREVIEW_EXPIRED");
    need(
      Array.isArray(input.decisions) &&
        input.decisions.length > 0 &&
        input.decisions.length <= 10000,
      "EXT_INPUT_INVALID",
    );
    const decisions = new Map<string, ExtensionApplyInput["decisions"][number]>();
    const selectedIdentities = new Set<string>();
    for (const decision of input.decisions) {
      const key = `${decision.profileId}\0${decision.artifactId}`;
      need(!decisions.has(key), "EXT_INPUT_INVALID");
      const row = snapshot.preview.rows.find(
        (r) => r.profileId === decision.profileId && r.artifactId === decision.artifactId,
      );
      need(row && row.allowedActions?.includes(decision.action), "EXT_APPLY_DECISION_INVALID");
      decisions.set(key, decision);
      if (decision.action !== "skip") {
        const artifact = this.requireArtifact(decision.artifactId),
          identity = `${decision.profileId}:${artifact.family}:${artifact.browserExtensionId ?? artifact.artifactId}`;
        need(!selectedIdentities.has(identity), "EXT_MULTIPLE_VERSIONS_SELECTED");
        selectedIdentities.add(identity);
      }
    }
    const rows = snapshot.preview.rows.filter((row) =>
      decisions.has(`${row.profileId}\0${row.artifactId}`),
    );
    const job = this.newJob(
      "apply",
      input.operationId,
      input,
      rows.map((row) => ({
        itemId: randomUUID(),
        profileId: row.profileId,
        artifactId: row.artifactId,
        name: row.artifactName,
        state: "queued",
      })),
    );
    job.artifactIds = [...new Set(rows.map((row) => row.artifactId))];
    this.saveJob(job);
    this.schedule(job, async (job) => {
      const release = this.retainArtifacts(job.artifactIds, job.jobId, "job");
      try {
        for (const profileId of [...new Set(rows.map((row) => row.profileId))]) {
          if (this.cancelled(job)) break;
          const targetRows = rows.filter((row) => row.profileId === profileId),
            items = job.items.filter((item) => item.profileId === profileId);
          await this.serial(profileId, async () => {
            let releaseData: (() => void) | undefined;
            try {
              releaseData = this.pm.beginProfileDataMutation(profileId);
              this.assertMutable(profileId);
              const profile = this.requireProfile(profileId),
                expected = targetRows[0]!.expectedRevision;
              need(
                this.pm.getExtensionRevision(profileId) === expected &&
                  this.engine(profile) === targetRows[0]!.targetEngine,
                "EXT_CONFIG_CONFLICT",
              );
              const native = await this.scanner.scan(profile, this.engine(profile));
              let bindings = [...(profile.extensions ?? [])];
              for (const [index, row] of targetRows.entries()) {
                const item = items[index]!,
                  action = decisions.get(`${profileId}\0${row.artifactId}`)!.action;
                if (action === "skip") {
                  item.state = "skipped";
                  continue;
                }
                item.state = "running";
                this.saveJob(job);
                const artifact = this.requireArtifact(row.artifactId);
                await this.store.verify(artifact);
                need(
                  (this.engine(profile) === "camoufox" ? "firefox" : "chromium") ===
                    artifact.family,
                  "EXT_FAMILY_MISMATCH",
                );
                need(
                  !this.compatibilityReason(artifact, this.engine(profile)),
                  "EXT_ENGINE_INCOMPATIBLE",
                );
                need(artifact.signature !== "invalid", "EXT_SIGNATURE_INVALID");
                need(
                  !native.some(
                    (n) =>
                      n.candidate.source !== "managed" &&
                      n.candidate.browserExtensionId === artifact.browserExtensionId,
                  ),
                  "EXT_NATIVE_INSTALL_CONFLICT",
                );
                const existing = bindings.find(
                  (e) =>
                    (e.family ?? "chromium") === artifact.family &&
                    (e.browserExtensionId ?? e.id) === artifact.browserExtensionId,
                );
                if (action === "add") need(!existing, "EXT_CONTENT_CONFLICT");
                if (action === "replace")
                  need(
                    existing && (existing.bindingId ?? existing.id) === row.existingBindingId,
                    "EXT_CONFIG_CONFLICT",
                  );
                if (action === "enable") {
                  need(existing?.artifactId === artifact.artifactId, "EXT_CONFIG_CONFLICT");
                  bindings = bindings.map((e) => (e === existing ? { ...e, enabled: true } : e));
                } else {
                  const binding = this.binding(artifact);
                  if (existing?.bindingId) binding.bindingId = existing.bindingId;
                  bindings = [...bindings.filter((e) => e !== existing), binding];
                }
              }
              if (items.every((item) => item.state === "skipped")) return;
              const commits = (job.checkpoint?.commits ?? {}) as Record<string, unknown>;
              commits[profileId] = { revision: expected + 1, bindingsHash: stamp(bindings) };
              job.checkpoint = { ...job.checkpoint, commits };
              for (const item of items)
                if (item.state !== "skipped")
                  item.state = this.running(profileId) ? "pending-restart" : "pending";
              this.assertMutable(profileId);
              this.pm.replaceExtensionsWithJob(profileId, expected, bindings, job);
            } catch (error) {
              for (const item of items)
                if (item.state !== "skipped") {
                  item.state = "failed";
                  item.reasonCode = extensionErrorCode(error);
                }
            } finally {
              try {
                this.saveJob(job);
              } finally {
                releaseData?.();
              }
            }
          });
        }
      } finally {
        release();
      }
    });
    return job;
  }
  jobStatus(id: string): ExtensionJob | null {
    return this.pm.extensionLibrary.getJob(id);
  }
  listJobs(query: { profileId?: string } = {}): ExtensionJob[] {
    return this.pm.extensionLibrary.listJobs(query);
  }
  cancelJob(id: string): ExtensionJob | null {
    const job = this.jobStatus(id);
    if (!job || !["queued", "running"].includes(job.state)) return job;
    job.cancelRequested = true;
    return this.saveJob(job);
  }
  runtimeStatus(profileId: string): ExtensionRuntimeReport {
    if (this.deps.runtimeStatus) return this.deps.runtimeStatus(profileId);
    const profile = this.requireProfile(profileId);
    return {
      profileId,
      engine: this.engine(profile),
      checkedAt: now(),
      state: "unverified",
      items: (profile.extensions ?? []).map((e) => ({
        id: e.id,
        bindingId: e.bindingId,
        artifactId: e.artifactId,
        name: e.name,
        expectedVersion: e.version,
        browserExtensionId: e.browserExtensionId,
        state: e.enabled ? "unverified" : "disabled",
      })),
    };
  }
  unpinLibraryEntry(id: string): ExtensionLibraryEntry | null {
    return this.pm.extensionLibrary.setPinned(id, false);
  }
  async prepareBindings(artifactIds: string[], leaseId?: string): Promise<ExtensionDraft> {
    const ids = this.ids(artifactIds);
    for (const id of ids) await this.verifyArtifact(id);
    const previous = leaseId
      ? this.pm.extensionLibrary
          .listLeases()
          .find((lease) => lease.leaseId === leaseId && lease.kind === "draft")
      : undefined;
    if (leaseId) need(previous, "EXT_DRAFT_EXPIRED");
    const lease: ExtensionLease = {
      leaseId: previous?.leaseId ?? randomUUID(),
      kind: "draft",
      ownerId: previous?.ownerId ?? this.sessionId,
      artifactIds: ids,
      createdAt: previous?.createdAt ?? now(),
      expiresAt: new Date(Date.now() + draftTtl).toISOString(),
    };
    this.pm.extensionLibrary.putLease(lease);
    return {
      leaseId: lease.leaseId,
      expiresAt: lease.expiresAt!,
      extensions: ids.map((id) => this.binding(this.requireArtifact(id))),
    };
  }
  renewDraft(leaseId: string): Promise<ExtensionDraft> {
    const lease = this.pm.extensionLibrary
      .listLeases()
      .find((l) => l.leaseId === leaseId && l.kind === "draft");
    need(lease, "EXT_DRAFT_EXPIRED");
    return this.prepareBindings(lease.artifactIds, leaseId);
  }
  releaseDraft(leaseId: string): void {
    const lease = this.pm.extensionLibrary.listLeases().find((l) => l.leaseId === leaseId);
    need(!lease || lease.kind === "draft", "EXT_LEASE_INVALID");
    this.pm.extensionLibrary.releaseLease(leaseId);
  }
  async drain(): Promise<void> {
    await Promise.allSettled([...this.tasks.values()]);
  }
  async collectGarbage(graceMs = 24 * 60 * 60 * 1000): Promise<number> {
    let count = await this.store.collectAbandonedStages(graceMs);
    const root = join(this.deps.extensionStoreRoot, "v2");
    if (!existsSync(root)) return count;
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
      const path = join(root, entry.name);
      await this.commitStore(async () => {
        if (
          !existsSync(path) ||
          Date.now() - (await lstat(path)).mtimeMs < graceMs ||
          this.pm.extensionLibrary.isRetained(entry.name)
        )
          return;
        if (
          this.pm.extensionLibrary.get(entry.name) &&
          !this.pm.extensionLibrary.remove(entry.name)
        )
          return;
        await rm(path, { recursive: true, force: true });
        count++;
      });
    }
    return count;
  }
  async validateArtifactDirectory(artifact: ExtensionArtifactV2, directory: string): Promise<void> {
    const source = join(directory, artifact.family === "firefox" ? "package.xpi" : "payload");
    const prepared = await this.store.prepare(source, {
      family: artifact.family,
      expectedBrowserId: artifact.browserExtensionId,
      pin: false,
    });
    try {
      const actual = prepared.artifacts[0]?.artifact;
      need(
        actual &&
          actual.artifactId === artifact.artifactId &&
          actual.digest === artifact.digest &&
          actual.family === artifact.family &&
          actual.version === artifact.version &&
          actual.name === artifact.name &&
          actual.manifestVersion === artifact.manifestVersion &&
          actual.normalizationVersion === artifact.normalizationVersion &&
          actual.unpackedBytes === artifact.unpackedBytes &&
          actual.requirements.nativeMessaging === artifact.requirements.nativeMessaging &&
          actual.requirements.minEngineVersion === artifact.requirements.minEngineVersion &&
          actual.requirements.maxEngineVersion === artifact.requirements.maxEngineVersion,
        "EXT_ARTIFACT_INVALID",
      );
    } finally {
      await prepared.cleanup();
    }
  }
  private async importPrograms(
    source: string,
    options: ArtifactImportOptions,
    mayPublish: () => boolean = () => true,
  ): Promise<ExtensionArtifactV2[]> {
    const prepared = await this.store.prepare(source, options);
    try {
      return await this.commitStore(async () => {
        if (!mayPublish()) return [];
        for (const item of prepared.artifacts) await this.store.publish(item);
        if (!mayPublish()) return [];
        return this.pm.extensionLibrary.upsertMany(prepared.artifacts.map((item) => item.artifact));
      });
    } finally {
      await prepared.cleanup();
    }
  }
  private binding(artifact: ExtensionArtifactV2): ProfileExtensionBindingV2 {
    return {
      schemaVersion: 2,
      artifactId: artifact.artifactId,
      bindingId: randomUUID(),
      family: artifact.family,
      browserExtensionId: artifact.browserExtensionId,
      id: artifact.browserExtensionId ?? artifact.artifactId,
      name: artifact.name,
      version: artifact.version,
      enabled: true,
      scope: "shared",
      dir: "",
      source:
        artifact.source.kind === "web-store"
          ? "web-store"
          : artifact.source.kind === "folder"
            ? "folder"
            : "file",
    };
  }
  private engine(profile: Profile): BrowserEngine {
    return this.deps.getEngine?.(profile) ?? profile.engine ?? "cloakbrowser";
  }
  private running(id: string): boolean {
    return this.deps.isRunning?.(id) ?? false;
  }
  private requireProfile(id: string): Profile {
    need(typeof id === "string", "EXT_INPUT_INVALID");
    const p = this.pm.get(id);
    need(p, "PROFILE_NOT_FOUND");
    return p;
  }
  private requireArtifact(id: string): ExtensionArtifactV2 {
    const artifact = this.getArtifact(id);
    need(artifact, "EXT_ARTIFACT_NOT_FOUND");
    return artifact;
  }
  private ids(ids: string[]): string[] {
    need(
      Array.isArray(ids) &&
        ids.length <= EXTENSION_LIMITS.artifacts &&
        ids.every((id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id)),
      "EXT_INPUT_INVALID",
    );
    return [...new Set(ids)];
  }
  private importOptions(value: ExtensionImportOptions): ExtensionImportOptions {
    need(value && typeof value === "object" && !Array.isArray(value), "EXT_INPUT_INVALID");
    need(
      value.family === undefined || value.family === "chromium" || value.family === "firefox",
      "EXT_FAMILY_MISMATCH",
    );
    need(
      value.allowNewIdentity === undefined || typeof value.allowNewIdentity === "boolean",
      "EXT_INPUT_INVALID",
    );
    return {
      ...(value.family ? { family: value.family } : {}),
      ...(value.allowNewIdentity !== undefined ? { allowNewIdentity: value.allowNewIdentity } : {}),
    };
  }
  private assertMutable(id: string): void {
    this.requireProfile(id);
    need(!this.deps.isBusy?.(id), "EXT_SOURCE_BUSY");
    this.pm.assertProfileWritable(id);
  }
  private compatibilityReason(a: ExtensionArtifactV2, engine: BrowserEngine): string | undefined {
    const version = this.targetEngineVersion(engine);
    if (!version) return undefined;
    if (
      a.requirements.minEngineVersion &&
      compareVersions(version, a.requirements.minEngineVersion) < 0
    )
      return "EXT_ENGINE_INCOMPATIBLE";
    if (
      a.requirements.maxEngineVersion &&
      compareVersions(version, a.requirements.maxEngineVersion) > 0
    )
      return "EXT_ENGINE_INCOMPATIBLE";
    return undefined;
  }
  private targetEngineVersion(engine: BrowserEngine): string | undefined {
    if (this.deps.getEngineVersion) return this.deps.getEngineVersion(engine);
    if (this.deps.engineVersionFor) return this.deps.engineVersionFor(engine);
    return engine === "cloakbrowser" ? this.deps.engineVersion() : undefined;
  }
  private requireScan(id: string): ScanSnapshot {
    const scan = this.scans.get(id);
    need(scan && scan.expiresAt > Date.now(), "EXT_SCAN_EXPIRED");
    const profile = this.requireProfile(scan.result.profileId);
    need(
      this.engine(profile) === scan.result.engine &&
        this.pm.getExtensionRevision(profile.id) === scan.revision,
      "EXT_SOURCE_CHANGED",
    );
    return scan;
  }
  private selected(scan: ScanSnapshot, itemIds: string[]): InstalledExtensionSource[] {
    need(
      Array.isArray(itemIds) && itemIds.length > 0 && itemIds.length <= EXTENSION_LIMITS.artifacts,
      "EXT_INPUT_INVALID",
    );
    return [...new Set(itemIds)].map((id) => {
      const source = scan.sources.get(id);
      need(source?.candidate.extractable, source?.candidate.reasonCode ?? "EXT_SOURCE_CHANGED");
      return source;
    });
  }
  private expireTokens(): void {
    for (const [id, scan] of this.scans) if (scan.expiresAt < Date.now()) this.scans.delete(id);
    for (const [id, preview] of this.previews)
      if (preview.expiresAt < Date.now()) this.previews.delete(id);
  }
  private async withSourceReservation<T>(
    scan: ScanSnapshot,
    sources: InstalledExtensionSource[],
    action: () => Promise<T>,
  ): Promise<T> {
    this.requireScan(scan.result.scanId);
    const releaseShared = this.retainArtifacts(
      sources.flatMap((s) => (s.candidate.artifactId ? [s.candidate.artifactId] : [])),
      scan.result.scanId,
      "job",
    );
    let releaseBrowser: (() => void) | undefined, releaseData: (() => void) | undefined;
    try {
      if (sources.some((s) => s.candidate.requiresStoppedProfile)) {
        need(
          !this.running(scan.result.profileId) && !this.deps.isBusy?.(scan.result.profileId),
          "EXT_SOURCE_BUSY",
        );
        releaseBrowser = this.deps.reserveStoppedProfile?.(scan.result.profileId);
        releaseData = this.pm.reserveProfileData(scan.result.profileId);
        await assertExtensionProfileStopped(
          join(this.requireProfile(scan.result.profileId).dataDir, "engines", scan.result.engine),
        );
      }
      return await action();
    } finally {
      releaseData?.();
      releaseBrowser?.();
      releaseShared();
    }
  }
  private async extractOne(
    scan: ScanSnapshot,
    source: InstalledExtensionSource,
    allowNewIdentity: boolean,
    pin: boolean,
  ): Promise<ExtensionArtifactV2> {
    this.requireScan(scan.result.scanId);
    await this.scanner.verifySource(source);
    if (source.candidate.artifactId) {
      const artifact = this.requireArtifact(source.candidate.artifactId);
      await this.store.verify(artifact);
      if (pin) this.pm.extensionLibrary.setPinned(artifact.artifactId, true);
      return this.requireArtifact(artifact.artifactId);
    }
    const prepared = await this.store.prepare(source.sourcePath!, {
      family: source.candidate.family,
      sourceKind: "profile",
      pin,
      allowNewIdentity,
      expectedBrowserId: source.candidate.browserExtensionId,
      publicKey: source.sourcePublicKey,
    });
    try {
      await this.scanner.verifySource(source);
      need(prepared.artifacts.length === 1, "EXT_SOURCE_CHANGED");
      return await this.commitStore(async () => {
        const item = prepared.artifacts[0]!;
        await this.store.publish(item);
        return this.pm.extensionLibrary.upsert(item.artifact);
      });
    } finally {
      await prepared.cleanup();
    }
  }
  private async legacyAttach(id: string, cfg: ExtensionConfig): Promise<void> {
    await this.serial(id, async () => {
      this.assertMutable(id);
      const p = this.requireProfile(id);
      need(this.engine(p) === "cloakbrowser", "EXT_FAMILY_MISMATCH");
      const existing = (p.extensions ?? []).find(
        (e) => (e.browserExtensionId ?? e.id) === (cfg.browserExtensionId ?? cfg.id),
      );
      if (existing && existing.artifactId !== cfg.artifactId)
        throw extensionError("EXT_VERSION_CONFLICT");
      const native = await this.scanner.scan(p, this.engine(p));
      need(
        !native.some(
          (s) =>
            s.candidate.source !== "managed" &&
            s.candidate.browserExtensionId === cfg.browserExtensionId,
        ),
        "EXT_NATIVE_INSTALL_CONFLICT",
      );
      if (!existing)
        this.pm.replaceExtensions(id, this.pm.getExtensionRevision(id), [
          ...(p.extensions ?? []),
          cfg,
        ]);
    });
  }
  private async migrateLegacy(): Promise<void> {
    for (const summary of this.pm.list()) {
      if (this.running(summary.id) || this.deps.isBusy?.(summary.id)) continue;
      const profile = this.pm.get(summary.id)!;
      if (!(profile.extensions ?? []).some((e) => !e.artifactId)) continue;
      let releaseBrowser: (() => void) | undefined, releaseData: (() => void) | undefined;
      try {
        releaseBrowser = this.deps.reserveStoppedProfile?.(profile.id);
        releaseData = this.pm.reserveProfileData(profile.id);
        await assertExtensionProfileStopped(join(profile.dataDir, "engines", this.engine(profile)));
        const sources = await this.scanner.scan(profile, this.engine(profile)).catch(() => []);
        const revision = this.pm.getExtensionRevision(profile.id),
          next = [...(profile.extensions ?? [])];
        let changed = false;
        for (let i = 0; i < next.length; i++) {
          const old = next[i]!;
          if (old.artifactId || (old.family ?? "chromium") !== "chromium") continue;
          const oldPath =
            old.scope === "shared"
              ? join(this.deps.extensionStoreRoot, old.id, old.version || "0")
              : join(profile.dataDir, old.dir);
          const source = sources.find(
            (s) =>
              s.candidate.source === "managed" && s.sourcePath === oldPath && s.sourcePublicKey,
          );
          if (!source?.candidate.extractable || !source.sourcePublicKey) continue;
          try {
            const [artifact] = await this.importPrograms(source.sourcePath!, {
              family: "chromium",
              sourceKind: "profile",
              pin: false,
              publicKey: source.sourcePublicKey,
            });
            await this.scanner.verifySource(source);
            next[i] = { ...this.binding(artifact!), enabled: old.enabled };
            changed = true;
          } catch {
            /* Preserve the legacy binding and path; repair remains visible in scans. */
          }
        }
        // Release only the synchronous data reservation immediately before the CAS; browser startup remains excluded.
        releaseData();
        releaseData = undefined;
        if (changed) this.pm.replaceExtensions(profile.id, revision, next);
      } catch {
        /* Leave running, missing or concurrently changed legacy profiles untouched. */
      } finally {
        releaseData?.();
        releaseBrowser?.();
      }
    }
  }
  private repeated(
    operationId: string,
    kind: ExtensionJob["kind"],
    input: unknown,
  ): ExtensionJob | null {
    need(safeOperationId(operationId), "EXT_INPUT_INVALID");
    const prior = this.pm.extensionLibrary.getJob(operationId);
    if (!prior) return null;
    need(
      prior.kind === kind && prior.checkpoint?.requestHash === stamp(input),
      "EXT_OPERATION_CONFLICT",
    );
    return prior;
  }
  private newJob(
    kind: ExtensionJob["kind"],
    operationId: string,
    input: unknown,
    items: ExtensionJobItem[],
  ): ExtensionJob {
    need(safeOperationId(operationId), "EXT_INPUT_INVALID");
    const time = now();
    const job: ExtensionJob = {
      jobId: randomUUID(),
      operationId,
      kind,
      state: "queued",
      createdAt: time,
      updatedAt: time,
      items,
      artifactIds: [],
      cancelRequested: false,
      checkpoint: { requestHash: stamp(input) },
    };
    return this.saveJob(job);
  }
  private saveJob(job: ExtensionJob): ExtensionJob {
    job.updatedAt = now();
    if (this.pm.extensionLibrary.getJob(job.jobId)?.cancelRequested) job.cancelRequested = true;
    const saved = this.pm.extensionLibrary.putJob(job);
    try {
      this.deps.onJobChanged?.(saved);
    } catch {
      /* Rendering cannot abort a durable commit. */
    }
    return saved;
  }
  private cancelled(job: ExtensionJob): boolean {
    const latest = this.jobStatus(job.jobId);
    if (!latest?.cancelRequested) return false;
    job.cancelRequested = true;
    for (const item of job.items) if (item.state === "queued") item.state = "cancelled";
    return true;
  }
  private schedule(job: ExtensionJob, work: (job: ExtensionJob) => Promise<void>): void {
    const run = async () => {
      try {
        if (this.cancelled(job)) {
          job.state = "cancelled";
          this.saveJob(job);
          return;
        }
        job.state = "running";
        this.saveJob(job);
        await work(job);
        this.cancelled(job);
        job.state = job.cancelRequested
          ? "cancelled"
          : job.items.some((i) => i.state === "failed")
            ? "failed"
            : "completed";
      } catch (error) {
        job.state = this.cancelled(job) ? "cancelled" : "failed";
        job.reasonCode = job.state === "cancelled" ? undefined : extensionErrorCode(error);
        for (const item of job.items)
          if (["queued", "running"].includes(item.state)) {
            item.state = job.state === "cancelled" ? "cancelled" : "failed";
            item.reasonCode = job.reasonCode;
          }
      } finally {
        this.saveJob(job);
        this.tasks.delete(job.jobId);
      }
    };
    const task = Promise.resolve().then(() =>
      this.deps.trackOperation ? this.deps.trackOperation(run) : run(),
    );
    this.tasks.set(job.jobId, task);
    void task.catch(() => {});
  }
  private serial<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.profileQueues.get(id) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(operation);
    this.profileQueues.set(id, task);
    void task
      .finally(() => {
        if (this.profileQueues.get(id) === task) this.profileQueues.delete(id);
      })
      .catch(() => {});
    return task;
  }
  private commitStore<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.storeCommit.catch(() => {}).then(operation);
    this.storeCommit = task;
    return task;
  }
}

function compareVersions(a: string, b: string): number {
  const parts = (s: string) =>
    s
      .split(/[.-]/)
      .map((v) => (v === "*" ? Number.POSITIVE_INFINITY : Number.parseInt(v, 10) || 0));
  const one = parts(a),
    two = parts(b);
  for (let i = 0; i < Math.max(one.length, two.length); i++) {
    const left = one[i] ?? 0,
      right = two[i] ?? 0;
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
}
