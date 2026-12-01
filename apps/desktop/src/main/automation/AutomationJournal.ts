import Database from "better-sqlite3";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type OperationState = "running" | "cancelling" | "succeeded" | "needs_host" | "outcome_unknown" | "cancelled" | "failed" | "interrupted";
export type ActionState = "dispatching" | "completed" | "outcome_unknown";
export interface JournalScope {
  serviceGeneration: string;
  profileId: string;
  launchGeneration: string;
  tabId: string;
}
export interface OperationRecord {
  id: string;
  requestId: string;
  scope: JournalScope;
  tool: string;
  state: OperationState;
  reason?: string;
  sequence: number;
  createdAt: number;
  updatedAt: number;
  metrics?: OperationMetrics;
}
export interface OperationMetrics {
  executionMode: "standard" | "jev";
  jevCalls: number;
  rulesSnapshotId?: string;
  elapsedMs?: number;
  modelInputTokens?: number;
  modelOutputTokens?: number;
}
export interface ActionContext { executionMode: "standard" | "jev"; frameId?: string; snapshotId?: string; ref?: string; decisionId?: string }
export interface ActionRecord {
  id: string;
  operationId: string;
  sequence: number;
  op: string;
  state: ActionState;
  dispatchedAt: number;
  settledAt?: number;
  code?: string;
  context?: ActionContext;
  reconciliation?: {
    conclusion: "confirmed_applied" | "confirmed_not_applied" | "continue_from_current";
    source: "host_attestation" | "executor_assertion";
    snapshotId: string;
    at: number;
  };
}

export class AutomationError extends Error {
  constructor(readonly code: string, message = code) { super(message); this.name = "AutomationError"; }
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const data = value as Record<string, unknown>;
  return `{${Object.keys(data).sort().filter(key => data[key] !== undefined).map(key => `${JSON.stringify(key)}:${canonical(data[key])}`).join(",")}}`;
}

/** Only identifiers and execution outcomes go to disk. Request bodies and model
 * inputs stay in memory; the per-process HMAC key never enters the database. */
export class AutomationJournal {
  private readonly db: Database.Database;
  private readonly hmacKey = randomBytes(32);
  private readonly fingerprints = new Map<string, string>();
  private readonly now: () => number;
  private readonly maxOperations: number;
  private readonly maxActions: number;
  private readonly retentionMs: number;
  private closed = false;

  constructor(readonly serviceGeneration: string, path: string, options: {
    now?: () => number; maxOperations?: number; maxActions?: number; retentionMs?: number;
  } = {}) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.now = options.now ?? Date.now;
    this.maxOperations = options.maxOperations ?? 10_000;
    this.maxActions = options.maxActions ?? 200_000;
    this.retentionMs = options.retentionMs ?? 7 * 24 * 60 * 60_000;
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS automation_operations (
        id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, request_id TEXT NOT NULL,
        service_generation TEXT NOT NULL, launch_generation TEXT NOT NULL, tab_id TEXT NOT NULL,
        tool TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, sequence INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(profile_id, request_id)
      );
      CREATE TABLE IF NOT EXISTS automation_actions (
        id TEXT PRIMARY KEY, operation_id TEXT NOT NULL REFERENCES automation_operations(id),
        sequence INTEGER NOT NULL, op TEXT NOT NULL, state TEXT NOT NULL,
        dispatched_at INTEGER NOT NULL, settled_at INTEGER, code TEXT,
        reconciliation TEXT, UNIQUE(operation_id, sequence)
      );
      CREATE INDEX IF NOT EXISTS automation_pending ON automation_actions(state, reconciliation);
    `);
    const operationColumns = this.db.prepare("PRAGMA table_info(automation_operations)").all() as { name: string }[];
    if (!operationColumns.some(c => c.name === "metrics")) this.db.exec("ALTER TABLE automation_operations ADD COLUMN metrics TEXT");
    const actionColumns = this.db.prepare("PRAGMA table_info(automation_actions)").all() as { name: string }[];
    if (!actionColumns.some(c => c.name === "context")) this.db.exec("ALTER TABLE automation_actions ADD COLUMN context TEXT");
    this.recover();
    this.prune();
  }

  private recover(): void {
    this.db.transaction(() => {
      this.db.prepare(`UPDATE automation_actions SET state='outcome_unknown', code='PROCESS_INTERRUPTED', settled_at=?
        WHERE state='dispatching'`).run(this.now());
      this.db.prepare(`UPDATE automation_operations SET state='interrupted', reason='PROCESS_INTERRUPTED', updated_at=?
        WHERE state IN ('running','cancelling')`).run(this.now());
      this.db.prepare(`UPDATE automation_operations SET state='outcome_unknown', reason='ACTION_OUTCOME_UNKNOWN'
        WHERE id IN (SELECT operation_id FROM automation_actions WHERE state='outcome_unknown' AND reconciliation IS NULL)`).run();
    })();
  }

  accept(scope: JournalScope, requestId: string, tool: string, body: unknown): { record: OperationRecord; created: boolean } {
    if (!requestId || requestId.length > 128) throw new AutomationError("INVALID_REQUEST_ID");
    const existing = this.find(scope.profileId, requestId);
    const fingerprint = createHmac("sha256", this.hmacKey).update(canonical({ tool, scope, body })).digest("hex");
    if (existing) {
      // A restart can look up a previous request, but never revive it or compare
      // sensitive payloads against a persisted hash.
      if (existing.scope.serviceGeneration === this.serviceGeneration && this.fingerprints.get(existing.id) !== fingerprint)
        throw new AutomationError("REQUEST_ID_CONFLICT");
      return { record: existing, created: false };
    }
    if (scope.serviceGeneration !== this.serviceGeneration) throw new AutomationError("ENVIRONMENT_CHANGED");
    this.prune();
    const count = this.db.prepare("SELECT count(*) AS n FROM automation_operations").get() as { n: number };
    if (count.n >= this.maxOperations) throw new AutomationError("JOURNAL_CAPACITY");
    const now = this.now();
    const id = randomUUID();
    this.db.prepare(`INSERT INTO automation_operations
      (id,profile_id,request_id,service_generation,launch_generation,tab_id,tool,state,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,'running',?,?)`).run(id, scope.profileId, requestId, scope.serviceGeneration,
      scope.launchGeneration, scope.tabId, tool, now, now);
    this.fingerprints.set(id, fingerprint);
    return { record: this.get(id)!, created: true };
  }

  find(profileId: string, requestId: string): OperationRecord | undefined {
    return this.decode(this.db.prepare("SELECT * FROM automation_operations WHERE profile_id=? AND request_id=?").get(profileId, requestId));
  }
  get(id: string): OperationRecord | undefined { return this.decode(this.db.prepare("SELECT * FROM automation_operations WHERE id=?").get(id)); }
  list(profileId?: string): OperationRecord[] {
    const rows = profileId
      ? this.db.prepare("SELECT * FROM automation_operations WHERE profile_id=? ORDER BY created_at DESC LIMIT 100").all(profileId)
      : this.db.prepare("SELECT * FROM automation_operations ORDER BY created_at DESC LIMIT 100").all();
    return rows.map((row: unknown) => this.decode(row)!);
  }
  private decode(value: unknown): OperationRecord | undefined {
    if (!value) return undefined;
    const r = value as Record<string, any>;
    return { id: r.id, requestId: r.request_id, scope: { profileId: r.profile_id, serviceGeneration: r.service_generation,
      launchGeneration: r.launch_generation, tabId: r.tab_id }, tool: r.tool, state: r.state,
      reason: r.reason ?? undefined, sequence: r.sequence, createdAt: r.created_at, updatedAt: r.updated_at,
      metrics: r.metrics ? JSON.parse(r.metrics) as OperationMetrics : undefined };
  }

  dispatch(operationId: string, op: string, context?: ActionContext): ActionRecord {
    if (!/^[a-z][a-z_]{0,40}$/.test(op)) throw new AutomationError("INVALID_ACTION");
    return this.db.transaction(() => {
      const record = this.get(operationId);
      if (!record || record.state !== "running") throw new AutomationError("OPERATION_STOPPED");
      if (this.unresolved(record.scope.profileId).length) throw new AutomationError("ACTION_OUTCOME_UNKNOWN");
      if (this.actions(operationId).some(a => a.state === "dispatching")) throw new AutomationError("ACTION_IN_FLIGHT");
      const count = this.db.prepare("SELECT count(*) AS n FROM automation_actions").get() as { n: number };
      if (count.n >= this.maxActions) throw new AutomationError("JOURNAL_CAPACITY");
      const sequence = record.sequence + 1;
      const result: ActionRecord = { id: randomUUID(), operationId, sequence, op, state: "dispatching", dispatchedAt: this.now() };
      this.db.prepare(`INSERT INTO automation_actions(id,operation_id,sequence,op,state,dispatched_at) VALUES(?,?,?,?,'dispatching',?)`)
        .run(result.id, operationId, sequence, op, result.dispatchedAt);
      this.db.prepare("UPDATE automation_operations SET sequence=?,updated_at=? WHERE id=?").run(sequence, this.now(), operationId);
      if (context) {
        const safe = { executionMode: context.executionMode, frameId: context.frameId, snapshotId: context.snapshotId, ref: context.ref,
          decisionId: context.decisionId };
        this.db.prepare("UPDATE automation_actions SET context=? WHERE id=?").run(JSON.stringify(safe), result.id);
        result.context = safe;
      }
      return result;
    })();
  }

  settle(actionId: string, state: "completed" | "outcome_unknown", code?: string): void {
    if (code && !/^[A-Z][A-Z0-9_]{0,79}$/.test(code)) code = "ACTION_FAILED";
    const updated = this.db.prepare("UPDATE automation_actions SET state=?,settled_at=?,code=? WHERE id=? AND state='dispatching'")
      .run(state, this.now(), code ?? null, actionId);
    if (!updated.changes) throw new AutomationError("ACTION_ALREADY_SETTLED");
  }

  finish(operationId: string, state: Exclude<OperationState, "running" | "cancelling">, reason?: string): OperationRecord {
    if (reason && !/^[A-Z][A-Z0-9_]{0,79}$/.test(reason)) reason = "INTERNAL_ERROR";
    const record = this.get(operationId);
    if (!record) throw new AutomationError("JOB_NOT_FOUND");
    if (!["running", "cancelling"].includes(record.state)) return record;
    const actions = this.actions(operationId);
    if (actions.some(a => a.state === "dispatching")) throw new AutomationError("ACTION_IN_FLIGHT");
    if (actions.some(a => a.state === "outcome_unknown" && !a.reconciliation)) {
      state = "outcome_unknown"; reason = "ACTION_OUTCOME_UNKNOWN";
    }
    this.db.prepare("UPDATE automation_operations SET state=?,reason=?,updated_at=? WHERE id=?")
      .run(state, reason ?? null, this.now(), operationId);
    return this.get(operationId)!;
  }
  cancelling(id: string, reason: string): void {
    if (!/^[A-Z][A-Z0-9_]{0,79}$/.test(reason)) reason = "CANCELLED";
    this.db.prepare("UPDATE automation_operations SET state='cancelling',reason=?,updated_at=? WHERE id=? AND state='running'")
      .run(reason, this.now(), id);
  }
  actions(operationId: string): ActionRecord[] {
    return (this.db.prepare("SELECT * FROM automation_actions WHERE operation_id=? ORDER BY sequence").all(operationId) as Record<string, any>[])
      .map(r => ({ id: r.id, operationId: r.operation_id, sequence: r.sequence, op: r.op, state: r.state,
        dispatchedAt: r.dispatched_at, settledAt: r.settled_at ?? undefined, code: r.code ?? undefined,
        reconciliation: r.reconciliation ? JSON.parse(r.reconciliation) : undefined,
        context: r.context ? JSON.parse(r.context) as ActionContext : undefined }));
  }
  metrics(id: string, metrics: OperationMetrics): void {
    const safe: OperationMetrics = { executionMode: metrics.executionMode, jevCalls: metrics.jevCalls,
      rulesSnapshotId: metrics.rulesSnapshotId, elapsedMs: metrics.elapsedMs,
      modelInputTokens: metrics.modelInputTokens, modelOutputTokens: metrics.modelOutputTokens };
    this.db.prepare("UPDATE automation_operations SET metrics=? WHERE id=?").run(JSON.stringify(safe), id);
  }
  unresolved(profileId: string): ActionRecord[] {
    const rows = this.db.prepare(`SELECT DISTINCT operation_id FROM automation_actions a JOIN automation_operations o ON o.id=a.operation_id
      WHERE o.profile_id=? AND a.state='outcome_unknown' AND a.reconciliation IS NULL`).all(profileId) as { operation_id: string }[];
    return rows.flatMap(r => this.actions(r.operation_id).filter(a => a.state === "outcome_unknown" && !a.reconciliation));
  }
  reconcile(profileId: string, actionId: string, evidence: NonNullable<ActionRecord["reconciliation"]>): void {
    const action = this.unresolved(profileId).find(a => a.id === actionId);
    if (!action) throw new AutomationError("UNKNOWN_ACTION_NOT_FOUND");
    if (!evidence.snapshotId || !["confirmed_applied", "confirmed_not_applied", "continue_from_current"].includes(evidence.conclusion)
      || !["host_attestation", "executor_assertion"].includes(evidence.source)) throw new AutomationError("RECONCILIATION_REQUIRED");
    this.db.prepare("UPDATE automation_actions SET reconciliation=? WHERE id=?").run(JSON.stringify({
      conclusion: evidence.conclusion, source: evidence.source, snapshotId: evidence.snapshotId, at: this.now(),
    }), actionId);
    this.db.prepare("UPDATE automation_operations SET updated_at=? WHERE id=?").run(this.now(), action.operationId);
  }
  /** Keep current-process tombstones and all unresolved actions. Expired old
   * generations cannot execute with their old scope, so completed history may
   * be removed without making a stale request runnable again. */
  prune(): number {
    return this.db.transaction(() => {
      const ids = this.db.prepare(`SELECT id FROM automation_operations o
        WHERE service_generation<>? AND updated_at<? AND state NOT IN ('running','cancelling')
        AND NOT EXISTS (SELECT 1 FROM automation_actions a WHERE a.operation_id=o.id
          AND (a.state='dispatching' OR (a.state='outcome_unknown' AND a.reconciliation IS NULL)))`)
        .all(this.serviceGeneration, this.now() - this.retentionMs) as { id: string }[];
      for (const { id } of ids) {
        this.db.prepare("DELETE FROM automation_actions WHERE operation_id=?").run(id);
        this.db.prepare("DELETE FROM automation_operations WHERE id=?").run(id);
      }
      return ids.length;
    })();
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.fingerprints.clear();
    this.hmacKey.fill(0);
    this.db.close();
  }
}
