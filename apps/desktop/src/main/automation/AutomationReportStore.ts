import Database from "better-sqlite3";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { AutomationError, type ActionRecord, type AutomationJournal, type OperationRecord } from "./AutomationJournal";
import {
  REPORT_PHASES, type AutomationListTasksInput, type AutomationTaskInput, type AutomationTraceInput,
  type GetAutomationReportInput, type ReportAvailability, type ReportDecisionInput, type ReportEvent,
  type ReportEventType, type ReportFeedbackInput, type ReportPhase, type ReportRequestInput,
  type ReportSection, type ReportSpanInput, type ReportSpanLinks, type ReportTaskContext,
  type ReportVerificationInput, type StoredReportOperation,
} from "./AutomationReportTypes";

export * from "./AutomationReportTypes";

const DEFAULT_SECTIONS: ReportSection[] = ["summary", "timings", "analysis", "decisions"];
const SECTIONS = new Set([...DEFAULT_SECTIONS, "actions", "feedback", "usage"]);
const EVENT_TYPES = new Set<ReportEventType>(["span", "decision", "request", "action", "verification", "feedback"]);
const ACTIVE = new Set(["running", "cancelling"]);
const RESPONSE_BYTES = 110 * 1024;
type Row = Record<string, any>;
type Snapshot = { header: Row; events: ReportEvent[]; profileId: string; reportId: string; detailsExpired: boolean };
type StoredOperation = StoredReportOperation & { actions: ActionRecord[] };

function fail(code: string): never { throw new AutomationError(code); }
function json<T>(value: unknown): T { return JSON.parse(String(value)) as T; }
function hash(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function finite(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined; }
function token(value: unknown): number | undefined { const n = finite(value); return n !== undefined && Number.isSafeInteger(n) ? n : undefined; }
function code(value: unknown): string | undefined { return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(value) ? value : undefined; }
function id(value: unknown): string | undefined { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/=\-]{0,255}$/.test(value) ? value : undefined; }
function actionOp(value: unknown): string | undefined { return typeof value === "string" && /^[a-z][a-z_]{0,40}$/.test(value) ? value : undefined; }
function limit(value?: number): number { return value === undefined ? 50 : Number.isInteger(value) && value >= 1 && value <= 200 ? value : fail("INVALID_REPORT_INPUT"); }
function cleanObject<T>(value: T): T { return JSON.parse(JSON.stringify(value)); }
function union(intervals: [number, number][]): number {
  let total = 0, end = -Infinity;
  for (const [a, b] of intervals.sort((x, y) => x[0] - y[0])) { total += Math.max(0, b - Math.max(a, end)); end = Math.max(end, b); }
  return total;
}
function safeRecord(r: OperationRecord): OperationRecord {
  return cleanObject({ id: r.id, requestId: r.requestId, scope: { profileId: r.scope.profileId,
    serviceGeneration: r.scope.serviceGeneration, launchGeneration: r.scope.launchGeneration, tabId: r.scope.tabId },
    tool: actionOp(r.tool) ?? "unknown", state: r.state, reason: code(r.reason), sequence: r.sequence,
    createdAt: r.createdAt, updatedAt: r.updatedAt, metrics: r.metrics ? {
      executionMode: r.metrics.executionMode, jevCalls: token(r.metrics.jevCalls) ?? 0,
      elapsedMs: finite(r.metrics.elapsedMs), rulesSnapshotId: id(r.metrics.rulesSnapshotId),
      modelInputTokens: token(r.metrics.modelInputTokens), modelOutputTokens: token(r.metrics.modelOutputTokens),
    } : undefined });
}
function safeActions(actions: ActionRecord[]): ActionRecord[] {
  return actions.map(a => cleanObject({ id: a.id, operationId: a.operationId, sequence: a.sequence,
    op: actionOp(a.op) ?? "unknown", state: a.state, dispatchedAt: a.dispatchedAt, settledAt: a.settledAt,
    code: code(a.code), context: a.context ? { executionMode: a.context.executionMode,
      ref: id(a.context.ref), frameId: id(a.context.frameId), snapshotId: id(a.context.snapshotId),
      decisionId: id((a.context as { decisionId?: string }).decisionId) } : undefined,
    reconciliation: a.reconciliation ? { conclusion: a.reconciliation.conclusion, source: a.reconciliation.source,
      snapshotId: id(a.reconciliation.snapshotId) ?? "unavailable", at: a.reconciliation.at } : undefined }));
}

/** Metadata-only telemetry and immutable read snapshots. Never owns browser locks,
 * credentials or execution. The action journal remains the authority for effects. */
export class AutomationReportStore {
  private readonly db: Database.Database;
  private readonly now: () => number;
  private readonly mono: () => number;
  private readonly journal: AutomationJournal;
  private readonly cursorKey: Buffer;
  private readonly clockDomain: string;
  private closed = false;
  private readonly maxEvents: number;
  private readonly maxDetailedSnapshots: number;

  constructor(readonly serviceGeneration: string, path: string, options: {
    journal: AutomationJournal; now?: () => number; monotonicNow?: () => number; maxEvents?: number; maxDetailedSnapshots?: number;
  }) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.now = options.now ?? Date.now; this.mono = options.monotonicNow ?? (() => performance.now());
    this.journal = options.journal; this.clockDomain = `${serviceGeneration}:node_performance`;
    this.maxEvents = options.maxEvents ?? 100_000;
    this.maxDetailedSnapshots = Math.max(1, options.maxDetailedSnapshots ?? 512);
    this.db = new Database(path); this.db.pragma("journal_mode = WAL"); this.db.pragma("foreign_keys = ON");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS report_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS report_tasks (
        id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, generation TEXT NOT NULL, started_at REAL NOT NULL,
        started_mono REAL NOT NULL, ended_at REAL, duration_ms REAL, state TEXT NOT NULL,
        declared_result TEXT, client_duration_ms REAL
      );
      CREATE TABLE IF NOT EXISTS report_operations (
        id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, task_id TEXT REFERENCES report_tasks(id),
        created_at REAL NOT NULL, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS report_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE NOT NULL,
        operation_id TEXT NOT NULL REFERENCES report_operations(id), kind TEXT NOT NULL,
        at REAL NOT NULL, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS report_snapshots (
        id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, root_key TEXT NOT NULL, created_at REAL NOT NULL,
        header TEXT NOT NULL, details_expired INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS report_snapshot_events (
        snapshot_id TEXT NOT NULL REFERENCES report_snapshots(id), sequence INTEGER NOT NULL,
        kind TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(snapshot_id,sequence)
      );
      CREATE TABLE IF NOT EXISTS report_lifecycle_requests (
        profile_id TEXT NOT NULL, request_hash TEXT NOT NULL, fingerprint TEXT NOT NULL,
        result TEXT NOT NULL, PRIMARY KEY(profile_id,request_hash)
      );
      CREATE INDEX IF NOT EXISTS report_operation_profile ON report_operations(profile_id,created_at,id);
      CREATE INDEX IF NOT EXISTS report_operation_task ON report_operations(task_id);
      CREATE INDEX IF NOT EXISTS report_event_operation ON report_events(operation_id,sequence);
      CREATE INDEX IF NOT EXISTS report_task_profile ON report_tasks(profile_id,started_at,id);
      CREATE INDEX IF NOT EXISTS report_snapshot_profile ON report_snapshots(profile_id,created_at);
    `);
    const key = this.db.prepare("SELECT value FROM report_meta WHERE key='cursor_key'").get() as Row | undefined;
    this.cursorKey = key ? Buffer.from(key.value, "hex") : randomBytes(32);
    if (!key) this.db.prepare("INSERT INTO report_meta(key,value) VALUES('cursor_key',?)").run(this.cursorKey.toString("hex"));
    this.recover();
  }

  private recover(): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE report_tasks SET state='interrupted' WHERE state='running' AND generation<>?").run(this.serviceGeneration);
      const rows = this.db.prepare("SELECT id,payload FROM report_operations").all() as Row[];
      for (const row of rows) {
        const op = json<StoredOperation>(row.payload);
        if (op.record.scope.serviceGeneration === this.serviceGeneration || !ACTIVE.has(op.record.state)) continue;
        const actual = this.journal.get(row.id);
        op.record = actual ? safeRecord(actual) : { ...op.record, state: "interrupted", reason: "PROCESS_INTERRUPTED" };
        op.incompleteReasons = [...new Set([...op.incompleteReasons, "PROCESS_INTERRUPTED"])];
        op.detailState = "incomplete";
        this.saveOperation(op);
        for (const eventRow of this.db.prepare("SELECT event_id,payload FROM report_events WHERE operation_id=?").all(row.id) as Row[]) {
          const e = json<Row>(eventRow.payload);
          if (e.status === "pending" || e.status === "running") {
            e.status = "unknown"; e.code = "PROCESS_INTERRUPTED";
            this.db.prepare("UPDATE report_events SET payload=? WHERE event_id=?").run(JSON.stringify(e), eventRow.event_id);
          }
        }
      }
    })();
  }

  assertTaskContext(profileId: string, context?: ReportTaskContext): void {
    if (!context) return;
    const task = this.taskRow(context.task_id, profileId);
    if (task.state !== "running") fail("TASK_NOT_RUNNING");
  }

  syncOperation(record: OperationRecord, context?: ReportTaskContext): void {
    const current = this.storedOperation(record.id);
    if (current && current.record.scope.profileId !== record.scope.profileId) fail("REPORT_SCOPE_MISMATCH");
    if (context) {
      if (current && current.taskId !== context.task_id) fail("REPORT_SCOPE_MISMATCH");
      if (!current?.taskId) this.assertTaskContext(record.scope.profileId, context);
    }
    const active = ACTIVE.has(record.state);
    // A reconciliation/lookup can be the first time telemetry sees a historical
    // operation. Only observing admission of active work in this generation
    // establishes a measured start; never manufacture a zero-duration span for
    // an already-terminal record, or subtract monotonic clocks across restarts.
    const startingHere = !current && active && record.scope.serviceGeneration === this.serviceGeneration;
    const canEndHere = current?.startedMonoMs !== null && current?.startedMonoMs !== undefined
      && current.clockDomain === this.clockDomain && record.scope.serviceGeneration === this.serviceGeneration;
    const capture: StoredOperation = {
      record: safeRecord(record), captured: current?.captured ?? startingHere, taskId: current?.taskId ?? context?.task_id ?? null,
      detailState: current?.detailState ?? (startingHere ? "available" : "not_captured"), incompleteReasons: current?.incompleteReasons ?? [],
      startedMonoMs: current?.startedMonoMs ?? (startingHere ? this.mono() : null),
      endedMonoMs: current?.endedMonoMs ?? (!active && canEndHere ? this.mono() : null),
      endedAt: current?.endedAt ?? (!active && canEndHere ? record.updatedAt : null),
      clockDomain: current?.clockDomain ?? (startingHere ? this.clockDomain : null),
      actions: safeActions(this.journal.actions(record.id)),
    };
    this.saveOperation(capture);
  }

  reportRef(operationId: string): Row {
    const op = this.loadOperation(operationId);
    return { tool: "automation_get_report", arguments: op.taskId ? { task_id: op.taskId } : { operation_id: operationId } };
  }

  startSpan(operationId: string, phase: ReportPhase, links: ReportSpanLinks = {}) {
    const spanId = randomUUID(), startedAt = this.now(), startedMonoMs = this.mono();
    this.recordSpan(operationId, { id: spanId, phase, startedAt, startedMonoMs, durationMs: null,
      clockDomain: this.clockDomain, status: "running", ...links });
    let ended = false;
    return { spanId, end: (status: ReportSpanInput["status"] = "succeeded") => {
      if (ended) return; ended = true;
      this.recordSpan(operationId, { id: spanId, phase, startedAt, startedMonoMs,
        durationMs: Math.max(0, this.mono() - startedMonoMs), clockDomain: this.clockDomain, status, ...links });
    } };
  }

  recordSpan(operationId: string, input: ReportSpanInput): string {
    if (!REPORT_PHASES.includes(input.phase) || finite(input.startedAt) === undefined || finite(input.startedMonoMs) === undefined
      || (input.durationMs !== null && finite(input.durationMs) === undefined)) fail("INVALID_REPORT_EVENT");
    const eventId = input.id ?? randomUUID();
    this.putEvent(operationId, eventId, "span", input.startedAt, { span_id: eventId, phase: input.phase,
      started_mono_ms: input.startedMonoMs, duration_ms: input.durationMs, clock_domain: id(input.clockDomain) ?? this.clockDomain,
      parent_span_id: id(input.parentSpanId), action_id: id(input.actionId), decision_id: id(input.decisionId),
      status: input.status ?? (input.durationMs === null ? "running" : "succeeded"), source: input.source ?? "host_monotonic",
      navigation: input.navigation ? { dom_content_loaded_ms: finite(input.navigation.domContentLoadedMs) ?? null,
        load_ms: finite(input.navigation.loadMs) ?? null, response_ms: finite(input.navigation.responseMs) ?? null,
        time_origin_ms: finite(input.navigation.timeOriginMs) ?? null, start_time_ms: finite(input.navigation.startTimeMs) ?? null,
        navigation_id: id(input.navigation.navigationId) ?? null,
        availability: ["available", "not_requested", "not_observed", "unsupported", "missing"].includes(input.navigation.availability) ? input.navigation.availability : "missing",
        reason: code(input.navigation.reason) ?? null } : undefined });
    return eventId;
  }

  recordDecision(operationId: string, input: ReportDecisionInput): string {
    if (!["action", "done", "needs_host"].includes(input.kind)) fail("INVALID_REPORT_EVENT");
    const eventId = input.decisionId ?? randomUUID();
    const probability = finite(input.probability);
    this.putEvent(operationId, eventId, "decision", input.at ?? this.now(), {
      decision_id: eventId, kind: input.kind, action_op: actionOp(input.actionOp), ref: id(input.ref),
      snapshot_id: id(input.snapshotId), rules_snapshot_id: id(input.rulesSnapshotId), model: id(input.model),
      probability: probability !== undefined && probability <= 1 ? probability : undefined,
      probability_semantics: ["jev_choice_probability", "jev_noul_probability"].includes(input.probabilitySemantics ?? "") ? input.probabilitySemantics : undefined,
      request_ids: input.requestIds?.slice(0, 100).map(id).filter(Boolean), code: code(input.code),
      evidence: input.evidence?.slice(0, 32).map(e => ({ question: actionOp(e.question),
        probability_type: ["choice_probability", "noul_probability"].includes(e.probabilityType) ? e.probabilityType : undefined,
        probability: finite(e.probability) !== undefined && e.probability <= 1 ? e.probability : undefined,
        runner_up_probability: finite(e.runnerUpProbability) !== undefined && e.runnerUpProbability! <= 1 ? e.runnerUpProbability : undefined,
        candidate_count: token(e.candidateCount), selected_index: token(e.selectedIndex), threshold_passed: e.thresholdPassed === true })),
      input_availability: "not_captured", output_detail: "structured_metadata_only",
    });
    return eventId;
  }

  recordRequest(operationId: string, input: ReportRequestInput): string {
    if (!["pending", "succeeded", "failed", "cancelled", "unknown"].includes(input.status)) fail("INVALID_REPORT_EVENT");
    const existing = this.db.prepare("SELECT payload FROM report_events WHERE event_id=?").get(input.requestId) as Row | undefined;
    const prev = existing ? json<Row>(existing.payload) : {};
    // A late duplicate start must never reopen a settled request.
    if (existing && input.status === "pending" && prev.status !== "pending") return input.requestId;
    this.putEvent(operationId, input.requestId, "request", input.at ?? prev.at ?? this.now(), {
      request_id: input.requestId, decision_id: id(input.decisionId) ?? prev.decision_id,
      attempt_index: token(input.attemptIndex) ?? prev.attempt_index ?? 0, status: input.status,
      duration_ms: finite(input.durationMs) ?? prev.duration_ms ?? null,
      started_mono_ms: finite(input.startedMonoMs) ?? prev.started_mono_ms ?? null,
      clock_domain: id(input.clockDomain) ?? prev.clock_domain ?? this.clockDomain,
      input_tokens: token(input.inputTokens) ?? prev.input_tokens ?? null,
      output_tokens: token(input.outputTokens) ?? prev.output_tokens ?? null,
      model: id(input.model) ?? prev.model, code: code(input.code),
      requested_model: id(input.requestedModel) ?? prev.requested_model ?? id(input.model) ?? null,
      actual_model: id(input.actualModel) ?? prev.actual_model ?? null,
      model_identity_source: input.actualModel || prev.actual_model ? "response" : "requested_only",
      http_status: Number.isInteger(input.httpStatus) && input.httpStatus! >= 100 && input.httpStatus! <= 599 ? input.httpStatus : prev.http_status ?? null,
    });
    return input.requestId;
  }

  recordVerification(operationId: string, input: ReportVerificationInput): string {
    if (!["passed", "failed", "unknown"].includes(input.status) || input.source !== "executor_assertion") fail("INVALID_REPORT_EVENT");
    const eventId = input.verificationId ?? randomUUID();
    this.putEvent(operationId, eventId, "verification", input.at ?? this.now(), { verification_id: eventId,
      status: input.status, source: input.source, action_id: id(input.actionId), decision_id: id(input.decisionId), code: code(input.code),
      recorded_mono_ms: this.mono(), clock_domain: this.clockDomain });
    return eventId;
  }

  recordFeedback(operationId: string, input: ReportFeedbackInput): string {
    if (!["positive", "negative", "neutral"].includes(input.verdict) || !["unverified", "verified", "disputed"].includes(input.verification)) fail("INVALID_REPORT_EVENT");
    const eventId = input.feedbackId ?? randomUUID();
    this.putEvent(operationId, eventId, "feedback", input.at ?? this.now(), { feedback_id: eventId,
      decision_id: id(input.decisionId), action_id: id(input.actionId), verdict: input.verdict, verification: input.verification });
    return eventId;
  }

  markIncomplete(operationId: string, reason: string): void {
    const op = this.storedOperation(operationId); if (!op) return;
    op.detailState = "incomplete"; op.incompleteReasons = [...new Set([...op.incompleteReasons, code(reason) ?? "CAPTURE_FAILED"])].slice(0, 32);
    this.saveOperation(op);
  }

  private putEvent(operationId: string, eventId: string, kind: ReportEventType, at: number, data: Row): void {
    if (!id(eventId) || finite(at) === undefined) fail("INVALID_REPORT_EVENT");
    const op = this.storedOperation(operationId); if (!op) fail("REPORT_OPERATION_NOT_FOUND");
    const previous = this.db.prepare("SELECT operation_id,kind,payload FROM report_events WHERE event_id=?").get(eventId) as Row | undefined;
    if (previous && (previous.operation_id !== operationId || previous.kind !== kind)) fail("REPORT_EVENT_CONFLICT");
    const safe = JSON.stringify(cleanObject({ ...data, at }));
    if (Buffer.byteLength(safe) > 8192) fail("REPORT_EVENT_TOO_LARGE");
    if (previous) {
      if (previous.payload === safe) return;
      const before = json<Row>(previous.payload);
      const mutable = kind === "span" && before.status === "running" || kind === "request" && before.status === "pending";
      if (!mutable) { this.markIncomplete(operationId, "CONFLICTING_EVENT_UPDATE"); return; }
      this.db.prepare("UPDATE report_events SET at=?,payload=? WHERE event_id=?").run(at, safe, eventId);
      return;
    }
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM report_events").get() as Row).n;
    if (count >= this.maxEvents) { this.markIncomplete(operationId, "REPORT_EVENT_CAPACITY"); return; }
    this.db.prepare("INSERT INTO report_events(event_id,operation_id,kind,at,payload) VALUES(?,?,?,?,?)").run(eventId, operationId, kind, at, safe);
  }

  task(input: AutomationTaskInput): Row {
    if (!input.profile_id || !input.request_id || input.request_id.length > 128 || !["begin", "finish", "abort"].includes(input.action)) fail("INVALID_REPORT_INPUT");
    if (input.action === "begin" && input.task_id || input.action !== "begin" && !input.task_id) fail("INVALID_REPORT_INPUT");
    if (input.action !== "finish" && (input.client_timing || input.declared_result)) fail("INVALID_REPORT_INPUT");
    if (input.client_timing && (input.client_timing.scope !== "client_end_to_end" || finite(input.client_timing.duration_ms) === undefined)) fail("INVALID_REPORT_INPUT");
    const fingerprint = hash({ action: input.action, task_id: input.task_id, client_timing: input.client_timing, declared_result: input.declared_result });
    const requestHash = hash(input.request_id);
    return this.db.transaction(() => {
      const old = this.db.prepare("SELECT fingerprint,result FROM report_lifecycle_requests WHERE profile_id=? AND request_hash=?").get(input.profile_id, requestHash) as Row | undefined;
      if (old) { if (old.fingerprint !== fingerprint) fail("REQUEST_ID_CONFLICT"); return json<Row>(old.result); }
      let task: Row;
      if (input.action === "begin") {
        const taskId = randomUUID();
        this.db.prepare("INSERT INTO report_tasks(id,profile_id,generation,started_at,started_mono,state) VALUES(?,?,?,?,?,'running')")
          .run(taskId, input.profile_id, this.serviceGeneration, this.now(), this.mono());
        task = this.taskRow(taskId, input.profile_id);
      } else {
        task = this.taskRow(input.task_id!, input.profile_id);
        if (task.state !== "running") fail("TASK_NOT_RUNNING");
        this.db.prepare("UPDATE report_tasks SET ended_at=?,duration_ms=?,state=?,declared_result=?,client_duration_ms=? WHERE id=?")
          .run(this.now(), task.generation === this.serviceGeneration ? Math.max(0, this.mono() - task.started_mono) : null,
            input.action === "abort" ? "aborted" : "finished", input.declared_result ?? null, input.client_timing?.duration_ms ?? null, task.id);
        task = this.taskRow(task.id, input.profile_id);
      }
      const result = { task_id: task.id, profile_id: task.profile_id, state: task.state,
        declared_result: task.declared_result ?? null,
        report_ref: { tool: "automation_get_report", arguments: { task_id: task.id } } };
      this.db.prepare("INSERT INTO report_lifecycle_requests(profile_id,request_hash,fingerprint,result) VALUES(?,?,?,?)")
        .run(input.profile_id, requestHash, fingerprint, JSON.stringify(result));
      return result;
    })();
  }

  private taskRow(taskId: string, profileId?: string): Row {
    const task = this.db.prepare("SELECT * FROM report_tasks WHERE id=?").get(taskId) as Row | undefined;
    if (!task || profileId && task.profile_id !== profileId) fail("REPORT_NOT_FOUND");
    return task;
  }
  private saveOperation(op: StoredOperation): void {
    this.db.prepare(`INSERT INTO report_operations(id,profile_id,task_id,created_at,payload) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id,payload=excluded.payload`)
      .run(op.record.id, op.record.scope.profileId, op.taskId, op.record.createdAt, JSON.stringify(op));
  }
  private storedOperation(operationId: string): StoredOperation | undefined {
    const row = this.db.prepare("SELECT payload FROM report_operations WHERE id=?").get(operationId) as Row | undefined;
    return row ? json<StoredOperation>(row.payload) : undefined;
  }
  private loadOperation(operationId: string): StoredOperation {
    const stored = this.storedOperation(operationId), actual = this.journal.get(operationId);
    if (!stored && !actual) fail("REPORT_NOT_FOUND");
    if (stored) return { ...stored, record: actual ? safeRecord(actual) : stored.record,
      actions: actual ? safeActions(this.journal.actions(operationId)) : stored.actions };
    return { record: safeRecord(actual!), actions: safeActions(this.journal.actions(operationId)), captured: false,
      taskId: null, detailState: "not_captured", incompleteReasons: [], startedMonoMs: null, endedMonoMs: null, clockDomain: null };
  }

  getReport(input: GetAutomationReportInput): Row {
    const keys = ["task_id", "operation_id", "job_id", "report_id"] as const;
    this.exactTarget(input, keys);
    const sections = input.include ?? DEFAULT_SECTIONS;
    if (!sections.length || sections.some(s => !SECTIONS.has(s))) fail("INVALID_REPORT_INPUT");
    const n = limit(input.detail_limit);
    const snapshot = input.report_id ? this.readSnapshot(input.report_id, input.profile_id) : this.snapshotFor(input);
    const output: Row = { ...snapshot.header.metadata,
      data_quality: { ...snapshot.header.metadata.data_quality,
        details_expired: snapshot.detailsExpired || snapshot.header.metadata.data_quality.details_expired },
      summary: snapshot.header.summary };
    if (snapshot.detailsExpired) output.data_quality = { ...output.data_quality, details_expired: true };
    for (const section of sections) {
      if (section === "summary") continue;
      if (section === "decisions" || section === "actions" || section === "feedback") {
        const kind = section === "decisions" ? "decision" : section === "actions" ? "action" : "feedback";
        output[section] = this.collection(snapshot, kind, n);
      } else output[section] = snapshot.header[section];
    }
    this.boundReport(output, snapshot);
    return output;
  }

  trace(input: AutomationTraceInput): Row {
    this.exactTarget(input, ["task_id", "operation_id", "report_id", "snapshot_id"]);
    const n = limit(input.limit);
    const types = input.event_types ?? [...EVENT_TYPES];
    if (!types.length || types.some(t => !EVENT_TYPES.has(t))) fail("INVALID_REPORT_INPUT");
    if (input.cursor && !input.snapshot_id && !input.report_id) fail("REPORT_SNAPSHOT_REQUIRED");
    const snapshot = input.snapshot_id || input.report_id
      ? this.readSnapshot((input.snapshot_id ?? input.report_id)!, input.profile_id) : this.snapshotFor(input);
    const filter = { kinds: [...new Set(types)].sort(), decision_id: input.decision_id ?? null };
    const offset = input.cursor ? this.decodeCursor(input.cursor, snapshot.reportId, filter) : 0;
    const events = snapshot.events.filter(e => types.includes(e.event_type) && (!input.decision_id || e.decision_id === input.decision_id));
    if (input.decision_id && !snapshot.detailsExpired && !snapshot.events.some(e => e.event_type === "decision" && e.decision_id === input.decision_id)) fail("REPORT_DECISION_NOT_FOUND");
    const items = events.slice(offset, offset + n);
    const result: Row = { report_id: snapshot.reportId, snapshot_id: snapshot.reportId, as_of: snapshot.header.metadata.as_of,
      availability: snapshot.detailsExpired ? "expired" : "available", total_count: snapshot.detailsExpired ? null : events.length,
      returned_count: items.length, items, next_cursor: null, truncated: offset + items.length < events.length };
    while (Buffer.byteLength(JSON.stringify(result)) > RESPONSE_BYTES && items.length > 0) items.pop();
    result.returned_count = items.length; result.truncated = offset + items.length < events.length;
    if (result.truncated) result.next_cursor = this.encodeCursor(snapshot.reportId, filter, offset + items.length);
    return result;
  }

  listTasks(input: AutomationListTasksInput = {}): Row {
    const n = limit(input.limit);
    const from = input.from ? Date.parse(input.from) : this.now() - 24 * 60 * 60_000;
    const to = input.to ? Date.parse(input.to) : this.now();
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) fail("INVALID_REPORT_INPUT");
    const filter = { profile_id: input.profile_id ?? null, from, to, state: input.state ?? null, mode: input.mode ?? null };
    let entries: Row[];
    let snapshotId: string;
    let offset = 0;
    if (input.cursor) {
      const cursor = this.readCursor(input.cursor);
      if (cursor.kind !== "list" || cursor.profile_id !== (input.profile_id ?? null)
        || cursor.state !== (input.state ?? null) || cursor.mode !== (input.mode ?? null)
        || input.from && Date.parse(input.from) !== cursor.from || input.to && Date.parse(input.to) !== cursor.to) fail("INVALID_REPORT_CURSOR");
      const row = this.db.prepare("SELECT profile_id,header FROM report_snapshots WHERE id=?").get(cursor.snapshot) as Row | undefined;
      if (!row) fail("REPORT_NOT_FOUND");
      const header = json<Row>(row.header); entries = header.list; snapshotId = cursor.snapshot; offset = cursor.offset;
      if (!Array.isArray(entries) || !Number.isSafeInteger(offset) || offset < 0) fail("INVALID_REPORT_CURSOR");
    } else {
      entries = [];
      const taskRows = (input.profile_id
        ? this.db.prepare("SELECT * FROM report_tasks WHERE profile_id=? AND started_at>=? AND started_at<=?").all(input.profile_id, from, to)
        : this.db.prepare("SELECT * FROM report_tasks WHERE started_at>=? AND started_at<=?").all(from, to)) as Row[];
      for (const task of taskRows) {
        const ops = this.operationsForTask(task.id);
        entries.push(this.taskListEntry(task, ops));
      }
      const rows = (input.profile_id
        ? this.db.prepare("SELECT id FROM report_operations WHERE task_id IS NULL AND profile_id=? AND created_at>=? AND created_at<=?").all(input.profile_id, from, to)
        : this.db.prepare("SELECT id FROM report_operations WHERE task_id IS NULL AND created_at>=? AND created_at<=?").all(from, to)) as Row[];
      const seen = new Set<string>();
      for (const { id: operationId } of rows) { const op = this.loadOperation(operationId); entries.push(this.operationListEntry(op)); seen.add(operationId); }
      // Legacy journal deliberately exposes at most 100 rows. Disclose this
      // coverage limit rather than inventing a full historical scan.
      const legacy = this.journal.list(input.profile_id);
      for (const record of legacy) if (!seen.has(record.id) && !this.storedOperation(record.id)
        && record.createdAt >= from && record.createdAt <= to) entries.push(this.operationListEntry(this.loadOperation(record.id)));
      entries = entries.filter(e => (!input.state || e.state === input.state) && (!input.mode || e.actual_mode === input.mode))
        .sort((a, b) => b.started_at - a.started_at || a.id.localeCompare(b.id));
      if (entries.length > 20_000) fail("REPORT_QUERY_TOO_LARGE");
      snapshotId = `list_${hash({ filter: { ...filter, from: input.from ?? "rolling_24h", to: input.to ?? "now" }, entries })}`;
      this.db.prepare("INSERT OR IGNORE INTO report_snapshots(id,profile_id,root_key,created_at,header) VALUES(?,?,?,?,?)")
        .run(snapshotId, input.profile_id ?? "*", "list", this.now(), JSON.stringify({ list: entries, filter, legacy_limit: legacy.length === 100 }));
      this.db.prepare("DELETE FROM report_snapshots WHERE root_key='list' AND id<>? AND id NOT IN (SELECT id FROM report_snapshots WHERE root_key='list' AND id<>? ORDER BY created_at DESC,id DESC LIMIT 63)").run(snapshotId, snapshotId);
    }
    const items = entries.slice(offset, offset + n);
    const row = this.db.prepare("SELECT header,created_at FROM report_snapshots WHERE id=?").get(snapshotId) as Row;
    const stored = json<Row>(row.header);
    const result: Row = { snapshot_id: snapshotId, as_of: row.created_at, total_count: entries.length, returned_count: items.length,
      tasks: items, next_cursor: null, truncated: offset + items.length < entries.length,
      data_quality: { legacy_history_may_be_truncated: stored.legacy_limit ?? false } };
    while (Buffer.byteLength(JSON.stringify(result)) > RESPONSE_BYTES && items.length > 0) items.pop();
    result.returned_count = items.length; result.truncated = offset + items.length < entries.length;
    if (result.truncated) result.next_cursor = this.signCursor({ kind: "list", snapshot: snapshotId, ...stored.filter, offset: offset + items.length });
    return result;
  }

  private exactTarget(input: object, keys: readonly string[]): void {
    const target = input as Row;
    if (keys.filter(k => target[k] !== undefined).length !== 1 || keys.some(k => target[k] !== undefined && (typeof target[k] !== "string" || !target[k] || target[k].length > 128))) fail("INVALID_REPORT_INPUT");
  }
  private operationsForTask(taskId: string): StoredOperation[] {
    return (this.db.prepare("SELECT id FROM report_operations WHERE task_id=? ORDER BY created_at,id").all(taskId) as Row[]).map(row => this.loadOperation(row.id));
  }
  private snapshotFor(input: { profile_id?: string; task_id?: string; operation_id?: string; job_id?: string }): Snapshot {
    let task: Row | undefined, ops: StoredOperation[];
    if (input.task_id) { task = this.taskRow(input.task_id, input.profile_id); ops = this.operationsForTask(task.id); }
    else {
      const op = this.loadOperation((input.operation_id ?? input.job_id)!);
      // Existing browser_action/batch responses also exposed operation IDs as
      // job_id. Resolve that exact historical alias, never guess a nearby run.
      if (input.profile_id && op.record.scope.profileId !== input.profile_id) fail("REPORT_NOT_FOUND");
      if (op.taskId) { task = this.taskRow(op.taskId, input.profile_id); ops = this.operationsForTask(task.id); } else ops = [op];
    }
    const profileId = task?.profile_id ?? ops[0]!.record.scope.profileId;
    const events: ReportEvent[] = [];
    for (const op of ops) {
      const rows = this.db.prepare("SELECT * FROM report_events WHERE operation_id=? ORDER BY sequence").all(op.record.id) as Row[];
      for (const row of rows) events.push({ ...json<Row>(row.payload), event_id: row.event_id, event_type: row.kind,
        operation_id: op.record.id, at: row.at, sequence: row.sequence } as ReportEvent);
      for (const a of op.actions) events.push(cleanObject({ event_id: a.id, event_type: "action", operation_id: op.record.id,
        action_id: a.id, at: a.dispatchedAt, sequence: a.sequence, action_op: a.op, state: a.state,
        decision_id: id((a.context as { decisionId?: string } | undefined)?.decisionId),
        settled_at: a.settledAt ?? null, code: a.code, context: a.context,
        reconciliation: a.reconciliation ?? null }) as ReportEvent);
    }
    events.sort((a, b) => a.at - b.at || a.sequence - b.sequence || a.event_id.localeCompare(b.event_id));
    const rootKey = task ? `task:${task.id}` : `operation:${ops[0]!.record.id}`;
    const reportId = `report_${hash({ version: 1, task, ops, events })}`;
    const exists = this.db.prepare("SELECT id FROM report_snapshots WHERE id=?").get(reportId);
    if (!exists) {
      const header = this.buildHeader(reportId, profileId, task, ops, events);
      this.db.transaction(() => {
        this.db.prepare("INSERT INTO report_snapshots(id,profile_id,root_key,created_at,header) VALUES(?,?,?,?,?)")
          .run(reportId, profileId, rootKey, this.now(), JSON.stringify(header));
        const insert = this.db.prepare("INSERT INTO report_snapshot_events(snapshot_id,sequence,kind,payload) VALUES(?,?,?,?)");
        events.forEach((event, index) => insert.run(reportId, index, event.event_type, JSON.stringify({ ...event, sequence: index })));
      })();
      this.trimSnapshotDetails(reportId);
    }
    return this.readSnapshot(reportId, profileId);
  }

  private readSnapshot(reportId: string, profileId?: string): Snapshot {
    const row = this.db.prepare("SELECT * FROM report_snapshots WHERE id=? AND root_key<>'list'").get(reportId) as Row | undefined;
    if (!row || profileId && profileId !== row.profile_id) fail("REPORT_NOT_FOUND");
    const header = json<Row>(row.header);
    const events = (this.db.prepare("SELECT payload FROM report_snapshot_events WHERE snapshot_id=? ORDER BY sequence").all(reportId) as Row[]).map(r => json<ReportEvent>(r.payload));
    return { header, events, profileId: row.profile_id, reportId, detailsExpired: !!row.details_expired };
  }

  private actualMode(ops: StoredOperation[], events: ReportEvent[] = []): "standard" | "jev" | "mixed" {
    const modes = new Set(ops.map(op => events.some(e => e.operation_id === op.record.id && (e.event_type === "request" || e.event_type === "decision"))
      || this.db.prepare("SELECT 1 FROM report_events WHERE operation_id=? AND kind IN ('request','decision') LIMIT 1").get(op.record.id)
      || op.actions.some(a => a.context?.executionMode === "jev") ? "jev" : op.record.metrics?.executionMode ?? "standard"));
    return modes.size > 1 ? "mixed" : modes.has("jev") ? "jev" : "standard";
  }
  private combinedState(task: Row | undefined, ops: StoredOperation[]): string {
    if (task?.state === "aborted") return "aborted";
    if (task?.state === "interrupted") return "interrupted";
    if (ops.some(op => op.record.state === "outcome_unknown")) return "outcome_unknown";
    if (task?.state === "running") return "running";
    for (const state of ["running", "cancelling", "failed", "interrupted", "cancelled", "needs_host"]) if (ops.some(op => op.record.state === state)) return state;
    return ops.length ? "succeeded" : "needs_host";
  }
  private operationListEntry(op: StoredOperation): Row {
    return { id: op.record.id, task_id: null, operation_id: op.record.id,
      job_id: op.record.tool === "browser_run" ? op.record.id : null, profile_id: op.record.scope.profileId,
      title: op.record.tool, started_at: op.record.createdAt, state: op.record.state, actual_mode: this.actualMode([op]),
      report_ref: { tool: "automation_get_report", arguments: { operation_id: op.record.id } } };
  }
  private taskListEntry(task: Row, ops: StoredOperation[]): Row {
    return { id: task.id, task_id: task.id, operation_id: null, job_id: null, profile_id: task.profile_id,
      title: "automation_task", started_at: task.started_at, state: this.combinedState(task, ops), actual_mode: this.actualMode(ops),
      operation_count: ops.length, report_ref: { tool: "automation_get_report", arguments: { task_id: task.id } } };
  }

  private buildHeader(reportId: string, profileId: string, task: Row | undefined, ops: StoredOperation[], events: ReportEvent[]): Row {
    const mode = this.actualMode(ops, events), legacy = ops.some(op => !op.captured);
    const partial = task?.state === "running" || ops.some(op => ACTIVE.has(op.record.state));
    const incomplete = ops.some(op => op.detailState === "incomplete" || op.record.state === "interrupted");
    const expired = ops.some(op => op.detailState === "expired");
    const durations = ops.map(op => op.startedMonoMs !== null && op.endedMonoMs !== null && op.clockDomain
      ? { start: op.startedMonoMs, end: op.endedMonoMs, domain: op.clockDomain } : null);
    const domains = new Set(durations.filter(Boolean).map(d => d!.domain));
    let totalMs: number | null = null, totalSource: string = "not_captured";
    if (task) { totalMs = task.duration_ms ?? null; totalSource = totalMs === null ? "not_completed" : "host_monotonic"; }
    else if (durations[0]) { totalMs = durations[0].end - durations[0].start; totalSource = "host_monotonic"; }
    else if (!partial && ops[0] && finite(ops[0].record.metrics?.elapsedMs) !== undefined) { totalMs = ops[0].record.metrics!.elapsedMs!; totalSource = "legacy_wall_clock"; }
    const phaseMetrics: Row[] = [];
    const measured: { start: number; end: number; domain: string }[] = [];
    for (const phase of REPORT_PHASES) {
      const phaseEvents = events.filter(e => e.event_type === "span" && e.phase === phase);
      if (phase === "model_request") phaseEvents.push(...events.filter(e => e.event_type === "request"));
      const settled = phaseEvents.filter(e => finite(e.duration_ms) !== undefined);
      const phaseDomains = new Set(settled.map(e => e.clock_domain).filter(Boolean));
      const aligned = settled.length > 0 && phaseDomains.size === 1 && settled.every(e => finite(e.started_mono_ms) !== undefined);
      const ranges = settled.map(e => [Number(e.started_mono_ms), Number(e.started_mono_ms) + Number(e.duration_ms)] as [number, number]);
      let availability: ReportAvailability = phaseEvents.length ? (settled.length < phaseEvents.length ? "incomplete" : "available") : "not_captured";
      if (phase === "model_request" && mode === "standard" && !phaseEvents.length) availability = "not_applicable";
      phaseMetrics.push({ phase, availability, count: phaseEvents.length,
        sum_ms: settled.length ? settled.reduce((sum, e) => sum + Number(e.duration_ms), 0) : availability === "not_applicable" ? 0 : null,
        wall_union_ms: aligned ? union(ranges) : availability === "not_applicable" ? 0 : null,
        clock_domain: aligned ? [...phaseDomains][0] : null,
        source: phase === "page_load" ? "browser_performance" : "host_monotonic",
        reason: availability === "not_captured" ? "NO_RECORDED_MEASUREMENT" : aligned ? null : "CLOCK_ALIGNMENT_OR_COMPLETION_MISSING" });
      if (aligned && phase !== "page_load") for (const e of settled) measured.push({ start: Number(e.started_mono_ms), end: Number(e.started_mono_ms) + Number(e.duration_ms), domain: String(e.clock_domain) });
    }
    const requests = events.filter(e => e.event_type === "request");
    const decisions = events.filter(e => e.event_type === "decision");
    const actions = events.filter(e => e.event_type === "action");
    const verifications = events.filter(e => e.event_type === "verification");
    const lastVerifications = new Map<string, ReportEvent>();
    for (const verification of [...verifications].sort((a, b) => a.sequence - b.sequence)) lastVerifications.set(verification.operation_id, verification);
    const finalVerification = [...verifications].sort((a, b) => b.sequence - a.sequence)[0];
    const recordedCount = requests.length;
    const legacyCount = ops.filter(op => !op.captured).reduce((n, op) => n + (op.record.metrics?.jevCalls ?? 0), 0);
    const requestCount = ops.reduce((sum, op) => sum + Math.max(requests.filter(r => r.operation_id === op.record.id).length, op.record.metrics?.jevCalls ?? 0), 0);
    const availability = (kind: ReportEventType): ReportAvailability => {
      if (expired) return "expired";
      if (incomplete) return "incomplete";
      if (kind === "decision" && mode === "standard") return "not_applicable";
      if (kind === "feedback" && !events.some(e => e.event_type === "feedback")) return "not_captured";
      if (legacy && kind !== "action") return events.some(e => e.event_type === kind) ? "incomplete" : "not_captured";
      return "available";
    };
    const usageSum = (field: "input_tokens" | "output_tokens", metric: "modelInputTokens" | "modelOutputTokens") => {
      let total = 0, known = false, missing = false;
      for (const op of ops) {
        const reqs = requests.filter(r => r.operation_id === op.record.id);
        if (reqs.length) { for (const r of reqs) { if (token(r[field]) !== undefined) { total += Number(r[field]); known = true; } else missing = true; } }
        else if (token(op.record.metrics?.[metric]) !== undefined) { total += op.record.metrics![metric]!; known = true; }
        else if (op.record.metrics?.executionMode === "jev") missing = true;
      }
      return { value: known ? total : mode === "standard" ? 0 : null, complete: !missing && (known || mode === "standard") };
    };
    const inputUsage = usageSum("input_tokens", "modelInputTokens"), outputUsage = usageSum("output_tokens", "modelOutputTokens");
    const alignedCoverage = measured.length && new Set(measured.map(e => e.domain)).size === 1 && domains.size <= 1
      ? union(measured.map(e => [e.start, e.end])) : null;
    const allActualSucceeded = ops.length > 0 && ops.every(op => op.record.state === "succeeded");
    const effectSpans = events.filter(e => e.event_type === "span" && ["browser_execute", "legacy_execute"].includes(String(e.phase)));
    const finalTaskAssertion = !!task && task.state === "finished" && allActualSucceeded && !!finalVerification
      && finite(finalVerification.recorded_mono_ms) !== undefined
      && ops.filter(op => op.actions.length > 0).every(op => effectSpans.filter(s => s.operation_id === op.record.id).length >= op.actions.length)
      && effectSpans.every(s => s.clock_domain === finalVerification.clock_domain && finite(s.started_mono_ms) !== undefined
        && finite(s.duration_ms) !== undefined && Number(s.started_mono_ms) + Number(s.duration_ms) <= Number(finalVerification.recorded_mono_ms));
    const verificationResult = task ? finalTaskAssertion ? finalVerification!.status === "passed" ? "passed" : finalVerification!.status === "failed" ? "failed" : "not_verified" : "not_verified"
      : [...lastVerifications.values()].some(v => v.status === "failed") ? "failed" : allActualSucceeded
        && ops.every(op => lastVerifications.get(op.record.id)?.status === "passed") ? "passed" : "not_verified";
    const analysis = phaseMetrics.filter(p => p.wall_union_ms !== null && p.wall_union_ms > 0)
      .sort((a, b) => b.wall_union_ms - a.wall_union_ms).map(p => ({ phase: p.phase,
        observed_wall_union_ms: p.wall_union_ms, interpretation: "observed_occupancy_not_causal_root_cause",
        evidence_refs: events.filter(e => e.phase === p.phase || p.phase === "model_request" && e.event_type === "request").slice(0, 20).map(e => e.event_id) }));
    return {
      metadata: { schema_version: 1, metric_definition_version: 1, analysis_version: 1,
        report_id: reportId, snapshot_id: reportId, as_of: this.now(), partial: !!partial,
        data_quality: { legacy_records: legacy, incomplete, details_expired: expired,
          reasons: [...new Set(ops.flatMap(op => op.incompleteReasons))], phase_values_are_not_additive: true,
          client_trace_available: task?.client_duration_ms != null }, evidence_refs: { operation_ids: ops.slice(0, 200).map(op => op.record.id),
            total_operation_count: ops.length, truncated: ops.length > 200 } },
      summary: { profile_id: profileId, task_id: task?.id ?? null, scope: task ? "mcp_task_window" : "operation",
        operation_id: task ? null : ops[0]?.record.id ?? null, job_id: !task && ops[0]?.record.tool === "browser_run" ? ops[0].record.id : null,
        operation_count: ops.length, started_at: task?.started_at ?? ops[0]?.record.createdAt ?? null,
        ended_at: partial ? null : task?.ended_at ?? (ops.length && ops.every(op => op.endedAt != null) ? Math.max(...ops.map(op => op.endedAt!)) : null),
        last_updated_at: ops.length ? Math.max(...ops.map(op => op.record.updatedAt)) : task?.ended_at ?? task?.started_at ?? null,
        state: this.combinedState(task, ops), task_lifecycle_state: task?.state ?? null,
        declared_result: task?.declared_result ?? null, actual_mode: mode,
        requested_models: [...new Set(requests.map(r => r.requested_model).filter(Boolean))].slice(0, 32),
        actual_models: [...new Set(requests.map(r => r.actual_model).filter(Boolean))].slice(0, 32),
        actual_model_identity_complete: mode === "standard" || requests.length > 0 && requests.length === requestCount && requests.every(r => typeof r.actual_model === "string"),
        operation_results: ops.slice(0, 200).map(op => ({ operation_id: op.record.id, tool: op.record.tool, state: op.record.state, reason: op.record.reason ?? null })),
        operation_results_truncated: ops.length > 200,
        business_verification: verificationResult,
        business_verification_source: task ? finalTaskAssertion ? "last_recorded_assertion_after_actions" : "no_final_task_assertion" : "latest_operation_assertion",
        business_verification_evidence: verificationResult !== "not_verified" ? finalVerification?.event_id ?? null : null,
        verification_scope: "supplied_assertions_only",
        decision_count: availability("decision") === "not_captured" || expired ? null : decisions.length,
        action_count: actions.length, request_count: requestCount },
      timings: { unit: "ms", task_total: { value: totalMs, scope: task ? "mcp_task_window" : "operation", source: totalSource },
        client_end_to_end: { value: task?.client_duration_ms ?? null, source: task?.client_duration_ms != null ? "client_reported" : "not_captured" },
        phases: phaseMetrics, observed_union_ms: alignedCoverage,
        unattributed_ms: totalMs !== null && alignedCoverage !== null ? Math.max(0, totalMs - alignedCoverage) : null,
        additive: false, note: "Parent/child, page-load and parallel intervals overlap; do not add phase totals." },
      analysis: { method: "deterministic_recorded_evidence", observed_phase_ranking: analysis,
        request_retry_count: requests.filter(r => Number(r.attempt_index) > 0).length,
        unresolved_action_count: actions.filter(a => a.state === "outcome_unknown" && !a.reconciliation).length,
        findings: [ ...(requests.some(r => r.status !== "succeeded") ? [{ code: "MODEL_REQUEST_FAILURE_OR_PENDING", evidence_refs: requests.filter(r => r.status !== "succeeded").slice(0, 20).map(r => r.event_id) }] : []),
          ...(actions.some(a => a.state === "outcome_unknown" && !a.reconciliation) ? [{ code: "OBSERVE_AND_RECONCILE_BEFORE_CONTINUING", evidence_refs: actions.filter(a => a.state === "outcome_unknown" && !a.reconciliation).slice(0, 20).map(a => a.event_id) }] : []) ],
        limitations: ["Occupancy is not proof of causal bottleneck", "No matched baseline: acceleration is not estimated",
          ...(task?.client_duration_ms == null ? ["Client end-to-end timing was not supplied"] : ["Client timing is reported, not host-measured"]),
          ...(legacy || incomplete || expired ? ["Some measurements or decision records are unavailable"] : [])] },
      usage: { request_count: requestCount, recorded_request_count: recordedCount,
        legacy_request_count: legacyCount, input_tokens: inputUsage.value, output_tokens: outputUsage.value,
        complete: inputUsage.complete && outputUsage.complete && !incomplete && !legacy && recordedCount === requestCount,
        source: requests.length ? "reported_request_usage" : legacy ? "legacy_operation_metrics" : "not_applicable",
        cost: null, cost_source: "not_captured", main_agent_tokens: null },
      collections: { decision: { availability: availability("decision"), total_count: availability("decision") === "not_captured" || expired ? null : decisions.length },
        action: { availability: availability("action"), total_count: actions.length },
        feedback: { availability: availability("feedback"), total_count: events.filter(e => e.event_type === "feedback").length } },
    };
  }

  private collection(snapshot: Snapshot, kind: "decision" | "action" | "feedback", n: number): Row {
    const state = snapshot.header.collections[kind];
    const items = snapshot.events.filter(e => e.event_type === kind).slice(0, n);
    const total = state.total_count;
    const truncated = total !== null && total > items.length && !snapshot.detailsExpired;
    return { availability: snapshot.detailsExpired ? "expired" : state.availability, total_count: total,
      returned_count: items.length, items, truncated,
      continuation: truncated ? this.continuation(snapshot.reportId, kind, items.length) : null };
  }
  private continuation(snapshotId: string, kind: ReportEventType, offset: number): Row {
    return { tool: "automation_trace", arguments: { snapshot_id: snapshotId, event_types: [kind],
      cursor: this.encodeCursor(snapshotId, { kinds: [kind], decision_id: null }, offset), limit: 50 } };
  }
  private boundReport(report: Row, snapshot: Snapshot): void {
    const entries: [string, ReportEventType][] = [["decisions", "decision"], ["actions", "action"], ["feedback", "feedback"]];
    while (Buffer.byteLength(JSON.stringify(report)) > RESPONSE_BYTES) {
      const candidates = entries.filter(([section]) => report[section]?.items.length).sort((a, b) => report[b[0]].items.length - report[a[0]].items.length);
      if (!candidates.length) fail("REPORT_RESPONSE_TOO_LARGE");
      const [section, kind] = candidates[0]!; report[section].items.pop();
      report[section].returned_count = report[section].items.length; report[section].truncated = true;
      report[section].continuation = this.continuation(snapshot.reportId, kind, report[section].items.length);
    }
  }
  private signCursor(payload: Row): string {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${body}.${createHmac("sha256", this.cursorKey).update(body).digest("base64url")}`;
  }
  private readCursor(cursor: string): Row {
    if (cursor.length > 4096) fail("INVALID_REPORT_CURSOR");
    const [body, signature, extra] = cursor.split(".");
    if (!body || !signature || extra) fail("INVALID_REPORT_CURSOR");
    const expected = createHmac("sha256", this.cursorKey).update(body).digest();
    const actual = Buffer.from(signature, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(expected, actual)) fail("INVALID_REPORT_CURSOR");
    try { return JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { return fail("INVALID_REPORT_CURSOR"); }
  }
  private encodeCursor(snapshot: string, filter: Row, offset: number): string { return this.signCursor({ kind: "trace", snapshot, filter, offset }); }
  private decodeCursor(cursor: string, snapshot: string, filter: Row): number {
    const payload = this.readCursor(cursor);
    if (payload.kind !== "trace" || payload.snapshot !== snapshot || JSON.stringify(payload.filter) !== JSON.stringify(filter)
      || !Number.isSafeInteger(payload.offset) || payload.offset < 0) fail("INVALID_REPORT_CURSOR");
    return payload.offset;
  }

  private trimSnapshotDetails(keepId: string): void {
    // Freeze aggregates, but bound duplicated detail bodies across revisions.
    // A busy running job keeps at most eight full-detail historical versions.
    const root = (this.db.prepare("SELECT root_key FROM report_snapshots WHERE id=?").get(keepId) as Row).root_key;
    const rootExcess = this.db.prepare("SELECT id FROM report_snapshots WHERE root_key=? AND details_expired=0 AND id<>? ORDER BY created_at DESC,id DESC LIMIT -1 OFFSET 7").all(root, keepId) as Row[];
    const globalExcess = this.db.prepare("SELECT id FROM report_snapshots WHERE root_key<>'list' AND details_expired=0 AND id<>? ORDER BY created_at DESC,id DESC LIMIT -1 OFFSET ?")
      .all(keepId, this.maxDetailedSnapshots - 1) as Row[];
    this.db.transaction(() => { for (const snapshotId of new Set([...rootExcess, ...globalExcess].map(row => row.id as string))) {
      this.db.prepare("DELETE FROM report_snapshot_events WHERE snapshot_id=?").run(snapshotId);
      this.db.prepare("UPDATE report_snapshots SET details_expired=1 WHERE id=?").run(snapshotId);
    } })();
  }

  /** Explicit maintenance, never called by a query. Preserve aggregate headers
   * and unknown-action journal rows while removing optional detail payloads. */
  expireDetails(before: number): number {
    if (finite(before) === undefined) fail("INVALID_REPORT_INPUT");
    return this.db.transaction(() => {
      const rows = this.db.prepare("SELECT id FROM report_snapshots WHERE root_key<>'list' AND created_at<? AND details_expired=0").all(before) as Row[];
      for (const row of rows) {
        this.db.prepare("DELETE FROM report_snapshot_events WHERE snapshot_id=?").run(row.id);
        this.db.prepare("UPDATE report_snapshots SET details_expired=1 WHERE id=?").run(row.id);
      }
      return rows.length;
    })();
  }
  close(): void { if (this.closed) return; this.closed = true; this.cursorKey.fill(0); this.db.close(); }
}
