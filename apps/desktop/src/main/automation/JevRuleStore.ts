import { renameSync, watch, type FSWatcher } from "node:fs";
import { lstat, mkdir, open, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  composeJevRules,
  getFactoryRuleDocument,
  getFactoryRules,
  JevRuleError,
  MAX_USER_RULE_BYTES,
  normalizeUserRuleBytes,
  ruleDigest,
  validateFactoryRules,
  type AcceptedUserRules,
  type FactoryRuleSet,
  type JevRuleSnapshot,
} from "@multizen/browser-automation/rules";

const TEMPLATE = "# Jev 个性化规则\n\n这些偏好会追加在出厂保护规则之后，仅在本次任务授权范围内使用，不能覆盖出厂约束。\n请使用 UTF-8 保存。留空表示仅使用出厂规则。\n\n<!-- 在此填写业务术语、控件识别或步骤偏好。 -->\n";
const FILE_NAME = "user-rules.md";
const CACHE_NAME = "accepted-user-rules.json";
const EMPTY_RULES = normalizeUserRuleBytes(new Uint8Array());

export type RuleSourceRead =
  | { readonly kind: "missing" }
  | { readonly kind: "present"; readonly bytes: Uint8Array; readonly version: string };

export interface JevRuleStoreOptions {
  userDataDir: string;
  /** Trusted host/test seams; never sourced from renderer or rule text. */
  factoryRules?: () => FactoryRuleSet | undefined;
  readSource?: (path: string, maxBytes: number) => Promise<RuleSourceRead>;
  stableDelayMs?: number;
  debounceMs?: number;
  watch?: boolean;
}

export interface JevRuleStoreStatus {
  readonly factory_version: string | null;
  readonly source_revision: string | null;
  readonly accepted_user_revision: string | null;
  readonly validation_status: "loading" | "loaded" | "missing" | "invalid" | "unavailable";
  readonly effective_for: "new_jobs";
  readonly using_last_valid: boolean;
  readonly jev_available: boolean;
  readonly user_rules_bytes: number;
  readonly error: Readonly<{ code: string; message: string }> | null;
}

export interface JevRulesReadResult extends JevRuleStoreStatus {
  readonly factory_document: string | null;
  readonly factory_readonly: true;
}

interface AcceptedRecord extends AcceptedUserRules {
  readonly sourceRevision: string;
  readonly acceptedAt: string;
}

function hasCode(error: unknown, code: string): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === code;
}

function sourceRevision(source: RuleSourceRead): string | null {
  return source.kind === "missing" ? null : `source-sha256:${ruleDigest(
    `${source.version}:${ruleDigest(source.bytes)}`,
  )}`;
}

function stamp(info: Awaited<ReturnType<typeof lstat>>): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

class SourceChangedError extends Error {}

/** Bounded read, including an identity check for editor rename/replacement races. */
export async function readUserRuleSource(path: string, maxBytes: number): Promise<RuleSourceRead> {
  let initial: Awaited<ReturnType<typeof lstat>>;
  try { initial = await lstat(path); }
  catch (error) { if (hasCode(error, "ENOENT")) return { kind: "missing" }; throw error; }
  if (!initial.isFile() || initial.isSymbolicLink()) {
    throw new JevRuleError("JEV_USER_RULES_INVALID", "个性化规则必须是普通文件，不能是链接或目录。");
  }
  if (initial.size > maxBytes) {
    throw new JevRuleError("JEV_USER_RULES_INVALID", "个性化规则超过 16KiB，请缩短后重新保存。");
  }
  const handle = await open(path, "r");
  try {
    const before = await handle.stat();
    if (!before.isFile() || stamp(before) !== stamp(initial)) throw new SourceChangedError();
    const bytes = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < bytes.length) {
      const { bytesRead } = await handle.read(bytes, total, bytes.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    const after = await handle.stat();
    const current = await lstat(path).catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) throw new SourceChangedError();
      throw error;
    });
    if (current.isSymbolicLink() || stamp(before) !== stamp(after) || stamp(after) !== stamp(current)) {
      throw new SourceChangedError();
    }
    if (total > maxBytes) {
      throw new JevRuleError("JEV_USER_RULES_INVALID", "个性化规则超过 16KiB，请缩短后重新保存。");
    }
    return { kind: "present", bytes: bytes.subarray(0, total), version: stamp(current) };
  } finally { await handle.close(); }
}

/** Local-only configuration service. Deliberately has no method for saving user text. */
export class JevRuleStore {
  readonly userDocumentPath: string;
  private readonly directory: string;
  private readonly acceptedPath: string;
  private readonly factoryProvider: () => FactoryRuleSet | undefined;
  private readonly readSource: (path: string, maxBytes: number) => Promise<RuleSourceRead>;
  private readonly stableDelayMs: number;
  private readonly debounceMs: number;
  private readonly shouldWatch: boolean;
  private factory: FactoryRuleSet | undefined;
  private accepted: AcceptedRecord | undefined;
  private acceptedCacheInvalid = false;
  private started: Promise<JevRulesReadResult> | undefined;
  private watcher: FSWatcher | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private sequence = 0;
  private commitQueue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private readonly listeners = new Set<(status: JevRulesReadResult) => void>();
  private state: JevRuleStoreStatus = Object.freeze({
    factory_version: null, source_revision: null, accepted_user_revision: null,
    validation_status: "loading", effective_for: "new_jobs", using_last_valid: false,
    jev_available: false, user_rules_bytes: 0, error: null,
  });

  constructor(options: JevRuleStoreOptions) {
    this.directory = join(options.userDataDir, "automation", "jev");
    this.userDocumentPath = join(this.directory, FILE_NAME);
    this.acceptedPath = join(this.directory, CACHE_NAME);
    this.factoryProvider = options.factoryRules ?? getFactoryRules;
    this.readSource = options.readSource ?? readUserRuleSource;
    this.stableDelayMs = options.stableDelayMs ?? 80;
    this.debounceMs = options.debounceMs ?? 150;
    this.shouldWatch = options.watch ?? true;
  }

  initialize(): Promise<JevRulesReadResult> {
    this.started ??= this.start();
    return this.started;
  }

  private async start(): Promise<JevRulesReadResult> {
    try {
      await mkdir(this.directory, { recursive: true });
      await this.loadAcceptedRecord();
      if (this.shouldWatch && !this.disposed) {
        this.watcher = watch(this.directory, (_event, file) => {
          if (file == null || file.toString() === FILE_NAME) this.scheduleReload();
        });
        // A lost watcher is not fatal: every new task always reads the file again.
        this.watcher.on("error", () => { this.watcher?.close(); this.watcher = undefined; });
        this.watcher.unref();
      }
    } catch {
      // The refresh below supplies a diagnostic while preserving ordinary automation.
    }
    return this.refresh(++this.sequence);
  }

  read(): JevRulesReadResult {
    return Object.freeze({ ...this.state,
      factory_document: this.factory ? getFactoryRuleDocument(this.factory) : null,
      factory_readonly: true,
    });
  }

  subscribe(listener: (status: JevRulesReadResult) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async reload(): Promise<JevRulesReadResult> {
    await this.initialize();
    if (this.disposed) return this.read();
    return this.refresh(++this.sequence);
  }

  /** Always re-read; an fs.watch event is not sufficient evidence at task admission. */
  async snapshotForNewJob(): Promise<JevRuleSnapshot> {
    await this.initialize();
    for (let attempt = 0; attempt < 3 && !this.disposed; attempt++) {
      const sequence = ++this.sequence;
      const state = await this.refresh(sequence);
      if (!this.valid(sequence)) continue;
      if (!state.jev_available || !this.factory) {
        throw new JevRuleError(this.factory ? "JEV_USER_RULES_INVALID" : "JEV_RULES_UNAVAILABLE",
          state.error?.message ?? "Jev 规则暂不可用，仍可使用普通浏览器自动化。");
      }
      return composeJevRules(this.accepted ?? EMPTY_RULES, this.factory);
    }
    throw new JevRuleError("JEV_USER_RULES_INVALID", "规则持续更改或服务已停止，请稍后重试；普通自动化仍可使用。");
  }

  /** Creates only on explicit open/reveal; wx cannot overwrite externally edited content. */
  async ensureUserDocument(): Promise<string> {
    await this.initialize();
    if (this.disposed) throw new Error("Jev rule store is disposed");
    await mkdir(this.directory, { recursive: true });
    try {
      await writeFile(this.userDocumentPath, this.accepted?.text ?? TEMPLATE,
        { encoding: "utf8", flag: "wx", mode: 0o600 });
    } catch (error) { if (!hasCode(error, "EEXIST")) throw error; }
    const info = await lstat(this.userDocumentPath);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new JevRuleError("JEV_USER_RULES_INVALID", "个性化规则必须是普通文件，不能是链接或目录。");
    }
    await this.reload();
    return this.userDocumentPath;
  }

  dispose(): void {
    this.disposed = true;
    this.sequence++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.watcher?.close();
    this.watcher = undefined;
    this.listeners.clear();
  }

  private scheduleReload(): void {
    if (this.disposed) return;
    // Revoke a pending read as soon as the save is observed, before debounce elapses.
    this.sequence++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; void this.reload(); }, this.debounceMs);
    this.timer.unref?.();
  }

  private valid(sequence: number): boolean { return !this.disposed && sequence === this.sequence; }
  private async pause(): Promise<void> {
    if (this.stableDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.stableDelayMs));
  }

  private publish(sequence: number, patch: Partial<JevRuleStoreStatus>): JevRulesReadResult {
    if (!this.valid(sequence)) return this.read();
    this.state = Object.freeze({ ...this.state, ...patch, effective_for: "new_jobs" });
    const result = this.read();
    for (const listener of this.listeners) { try { listener(result); } catch { /* UI listeners cannot break loading. */ } }
    return result;
  }

  private failure(sequence: number, code: string, message: string, source: string | null = null): JevRulesReadResult {
    return this.publish(sequence, {
      factory_version: this.factory?.version ?? null,
      source_revision: source,
      accepted_user_revision: this.accepted?.revision ?? null,
      validation_status: this.factory ? "invalid" : "unavailable",
      using_last_valid: !!this.accepted,
      jev_available: !!this.factory && !!this.accepted,
      user_rules_bytes: Buffer.byteLength(this.accepted?.text ?? "", "utf8"),
      error: Object.freeze({ code, message }),
    });
  }

  private async refresh(sequence: number): Promise<JevRulesReadResult> {
    let observedRevision: string | null = null;
    try {
      const suppliedFactory = this.factoryProvider();
      validateFactoryRules(suppliedFactory);
      const factory = getFactoryRules();
      if (!this.valid(sequence)) return this.read();
      this.factory = factory;
      let source: RuleSourceRead | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const first = await this.readSource(this.userDocumentPath, MAX_USER_RULE_BYTES);
          if (!this.valid(sequence)) return this.read();
          observedRevision = sourceRevision(first);
          await this.pause();
          const second = await this.readSource(this.userDocumentPath, MAX_USER_RULE_BYTES);
          if (!this.valid(sequence)) return this.read();
          if (sourceRevision(second) === observedRevision) { source = second; break; }
        } catch (error) {
          if (!(error instanceof SourceChangedError)) throw error;
        }
      }
      if (!source) throw new SourceChangedError();
      if (source.kind === "missing") {
        if (this.acceptedCacheInvalid && !this.accepted) {
          return this.failure(sequence, "JEV_USER_RULES_INVALID", "用户文档缺失，已接纳规则副本也无法读取；请恢复文档后重新加载。");
        }
        return this.publish(sequence, {
          factory_version: factory.version, source_revision: null,
          accepted_user_revision: this.accepted?.revision ?? EMPTY_RULES.revision,
          validation_status: "missing", using_last_valid: !!this.accepted, jev_available: true,
          user_rules_bytes: Buffer.byteLength(this.accepted?.text ?? "", "utf8"),
          error: this.accepted ? Object.freeze({ code: "USER_RULES_MISSING", message: "用户文档暂时缺失，继续使用最后有效版本。" }) : null,
        });
      }
      const normalized = normalizeUserRuleBytes(source.bytes);
      const candidate: AcceptedRecord = Object.freeze({ ...normalized,
        sourceRevision: observedRevision!, acceptedAt: new Date().toISOString() });
      const operation = this.commitQueue.then(async () => {
        if (!this.valid(sequence)) return this.read();
        const changed = this.accepted?.revision !== candidate.revision ||
          this.accepted.sourceRevision !== candidate.sourceRevision;
        const temporary = changed ? join(this.directory, `.accepted-${randomUUID()}.tmp`) : undefined;
        try {
          if (temporary) await writeFile(temporary, JSON.stringify({ schemaVersion: 1, ...candidate }),
            { encoding: "utf8", flag: "wx", mode: 0o600 });
          const latest = await this.readSource(this.userDocumentPath, MAX_USER_RULE_BYTES);
          if (!this.valid(sequence)) return this.read();
          if (sourceRevision(latest) !== candidate.sourceRevision) throw new SourceChangedError();
          // A single short main-process commit point: no reload can interleave a newer
          // revision between atomic rename and publishing the matching accepted record.
          if (temporary) renameSync(temporary, this.acceptedPath);
          this.accepted = candidate;
          this.acceptedCacheInvalid = false;
          return this.publish(sequence, {
            factory_version: factory.version, source_revision: candidate.sourceRevision,
            accepted_user_revision: candidate.revision, validation_status: "loaded",
            using_last_valid: false, jev_available: true,
            user_rules_bytes: Buffer.byteLength(candidate.text, "utf8"), error: null,
          });
        } finally { if (temporary) await unlink(temporary).catch(() => undefined); }
      });
      this.commitQueue = operation.catch(() => undefined);
      return await operation;
    } catch (error) {
      if (error instanceof JevRuleError && error.code === "JEV_RULES_UNAVAILABLE") {
        if (this.valid(sequence)) this.factory = undefined;
        return this.failure(sequence, error.code, error.message, observedRevision);
      }
      if (error instanceof SourceChangedError) {
        return this.failure(sequence, "USER_RULES_CHANGING", "个性化规则正在保存，暂时继续使用最后有效版本。", observedRevision);
      }
      return this.failure(sequence, "JEV_USER_RULES_INVALID",
        error instanceof JevRuleError ? error.message : "个性化规则读取或保存已接纳版本失败，请检查文件后重新加载。",
        observedRevision);
    }
  }

  private async loadAcceptedRecord(): Promise<void> {
    try {
      const source = await readUserRuleSource(this.acceptedPath, 100_000);
      if (source.kind === "missing") return;
      const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(source.bytes));
      if (!raw || typeof raw !== "object") throw new Error("Invalid rule cache");
      const record = raw as Record<string, unknown>;
      if (record.schemaVersion !== 1 || typeof record.text !== "string" || typeof record.revision !== "string" ||
          typeof record.sourceRevision !== "string" || typeof record.acceptedAt !== "string") throw new Error("Invalid rule cache");
      const normalized = normalizeUserRuleBytes(Buffer.from(record.text, "utf8"));
      if (normalized.text !== record.text || normalized.revision !== record.revision) throw new Error("Invalid rule cache");
      this.accepted = Object.freeze({ ...normalized, sourceRevision: record.sourceRevision, acceptedAt: record.acceptedAt });
    } catch (error) { if (!hasCode(error, "ENOENT")) this.acceptedCacheInvalid = true; }
  }
}
