import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AutomationJournal, type OperationRecord } from "../src/main/automation/AutomationJournal";
import { AutomationReportStore, type ReportSection } from "../src/main/automation/AutomationReportStore";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const full: ReportSection[] = ["summary", "timings", "analysis", "decisions", "actions", "feedback", "usage"];
const scope = { serviceGeneration: "generation-a", profileId: "profile-a", launchGeneration: "launch", tabId: "tab" };
function fixture(options: { path?: string; maxEvents?: number } = {}) {
  let now = 1_800_000_000_000, mono = 100;
  const journal = new AutomationJournal(scope.serviceGeneration, ":memory:", { now: () => now });
  const reports = new AutomationReportStore(scope.serviceGeneration, options.path ?? ":memory:", {
    journal, now: () => now, monotonicNow: () => mono, maxEvents: options.maxEvents,
  });
  cleanups.push(() => journal.close(), () => reports.close());
  let sequence = 0;
  const begin = (tool = "browser_batch", profileId = scope.profileId, taskId?: string) => {
    const op = journal.accept({ ...scope, profileId }, `request-${sequence++}`, tool, {}).record;
    reports.syncOperation(op, taskId ? { task_id: taskId } : undefined); return op;
  };
  const finish = (op: OperationRecord, mode: "standard" | "jev" = "standard") => {
    const record = journal.finish(op.id, "succeeded");
    journal.metrics(op.id, { executionMode: mode, jevCalls: mode === "jev" ? 1 : 0, elapsedMs: now - record.createdAt });
    reports.syncOperation(journal.get(op.id)!); return record;
  };
  return { journal, reports, begin, finish, now: () => now, mono: () => mono,
    advance: (ms: number) => { now += ms; mono += ms; }, jumpWall: (ms: number) => { now += ms; } };
}

describe("automation report metadata store", () => {
  it("reports ordinary actions without Jev and uses monotonic elapsed time", () => {
    const f = fixture(), op = f.begin();
    const span = f.reports.startSpan(op.id, "browser_execute");
    const action = f.journal.dispatch(op.id, "click");
    f.advance(125); f.jumpWall(60_000); f.journal.settle(action.id, "completed"); span.end(); f.finish(op);
    const report = f.reports.getReport({ operation_id: op.id, include: full });
    expect(report.timings.task_total).toMatchObject({ value: 125, scope: "operation", source: "host_monotonic" });
    expect(report.timings.client_end_to_end.value).toBeNull();
    expect(report.decisions).toMatchObject({ availability: "not_applicable", total_count: 0 });
    expect(report.usage).toMatchObject({ request_count: 0, input_tokens: 0, output_tokens: 0 });
    expect(report.actions.items[0]).toMatchObject({ action_op: "click", state: "completed" });
    expect(report.summary.business_verification).toBe("not_verified");
  });

  it("does not add nested or parallel intervals to wall time", () => {
    const f = fixture(), op = f.begin("browser_run");
    f.reports.recordSpan(op.id, { phase: "browser_execute", id: "execute", startedAt: f.now(), startedMonoMs: 100, durationMs: 2000 });
    f.reports.recordSpan(op.id, { phase: "page_load", id: "load", parentSpanId: "execute", startedAt: f.now(), startedMonoMs: 200, durationMs: 1500 });
    f.reports.recordRequest(op.id, { requestId: "http-a", at: f.now() + 2000, startedMonoMs: 2100, durationMs: 400, status: "succeeded", inputTokens: 10, outputTokens: 2 });
    f.reports.recordRequest(op.id, { requestId: "http-b", at: f.now() + 2100, startedMonoMs: 2200, durationMs: 200, status: "succeeded", inputTokens: 5, outputTokens: 1 });
    f.advance(2400); f.finish(op, "jev");
    const report = f.reports.getReport({ job_id: op.id, include: full });
    expect(report.timings.task_total.value).toBe(2400);
    expect(report.timings.observed_union_ms).toBe(2400);
    expect(report.timings.phases.find((p: any) => p.phase === "model_request")).toMatchObject({ sum_ms: 600, wall_union_ms: 400 });
    expect(report.timings.additive).toBe(false);
    expect(report.usage).toMatchObject({ request_count: 2, input_tokens: 15, output_tokens: 3 });
  });

  it("upserts pending requests exactly once and keeps missing usage unknown", () => {
    const f = fixture(), op = f.begin("browser_run");
    f.reports.recordRequest(op.id, { requestId: "request-one", status: "pending", startedMonoMs: 100, at: f.now() });
    f.advance(20);
    f.reports.recordRequest(op.id, { requestId: "request-one", status: "failed", durationMs: 20, at: f.now() - 20, code: "JEV_TIMEOUT" });
    f.reports.recordRequest(op.id, { requestId: "request-one", status: "pending", at: f.now() });
    f.finish(op, "jev");
    const r = f.reports.getReport({ operation_id: op.id, include: full });
    expect(r.summary.actual_mode).toBe("jev");
    expect(r.usage).toMatchObject({ request_count: 1, input_tokens: null, output_tokens: null, complete: false });
    const events = f.reports.trace({ report_id: r.report_id, event_types: ["request"] });
    expect(events.items).toHaveLength(1); expect(events.items[0].status).toBe("failed");
  });

  it("uses the latest verification while preserving precondition failures", () => {
    const f = fixture(), op = f.begin("browser_run");
    f.reports.recordVerification(op.id, { status: "failed", source: "executor_assertion" });
    f.advance(5); f.reports.recordVerification(op.id, { status: "passed", source: "executor_assertion" });
    f.finish(op, "jev");
    const r = f.reports.getReport({ operation_id: op.id });
    expect(r.summary.business_verification).toBe("passed");
    expect(f.reports.trace({ report_id: r.report_id, event_types: ["verification"] }).items.map((x: any) => x.status)).toEqual(["failed", "passed"]);
  });

  it("freezes running snapshots, shows later completion separately and never renews jobs", () => {
    const f = fixture(), op = f.begin();
    const first = f.reports.getReport({ operation_id: op.id, include: full });
    expect(first.partial).toBe(true); expect(first.timings.task_total.value).toBeNull();
    f.advance(100); f.finish(op);
    const second = f.reports.getReport({ operation_id: op.id, include: full });
    expect(second.report_id).not.toBe(first.report_id); expect(second.partial).toBe(false);
    expect(f.reports.getReport({ report_id: first.report_id, include: full })).toEqual(first);
    expect(f.journal.get(op.id)?.state).toBe("succeeded");
  });

  it("provides complete counts and stable decision continuations after new events", () => {
    const f = fixture(), op = f.begin("browser_run");
    for (let i = 0; i < 9; i++) { f.reports.recordDecision(op.id, { decisionId: `d${i}`, kind: "action", actionOp: "click" }); f.advance(1); }
    const first = f.reports.getReport({ job_id: op.id, detail_limit: 2 });
    expect(first.summary.decision_count).toBe(9); expect(first.decisions.total_count).toBe(9);
    expect(first.decisions.items.map((e: any) => e.decision_id)).toEqual(["d0", "d1"]);
    f.reports.recordDecision(op.id, { decisionId: "new-after-snapshot", kind: "done" });
    const tail = f.reports.trace(first.decisions.continuation.arguments);
    expect(tail.items.map((e: any) => e.decision_id)).toEqual(["d2", "d3", "d4", "d5", "d6", "d7", "d8"]);
    expect(tail.total_count).toBe(9);
    expect(f.reports.getReport({ job_id: op.id }).summary.decision_count).toBe(10);
    expect(() => f.reports.trace({ ...first.decisions.continuation.arguments, event_types: ["action"] })).toThrow("INVALID_REPORT_CURSOR");
  });

  it("validates profile and ID boundaries for report snapshots and pagination", () => {
    const f = fixture(), a = f.begin("browser_run"), b = f.begin("browser_run", "profile-b");
    f.reports.recordDecision(a.id, { decisionId: "private-a", kind: "done" });
    f.reports.recordDecision(b.id, { decisionId: "private-b", kind: "done" });
    const report = f.reports.getReport({ job_id: a.id });
    expect(() => f.reports.getReport({ report_id: report.report_id, profile_id: "profile-b" })).toThrow("REPORT_NOT_FOUND");
    expect(() => f.reports.getReport({ operation_id: a.id, profile_id: "profile-b" })).toThrow("REPORT_NOT_FOUND");
    expect(() => f.reports.getReport({ operation_id: a.id, task_id: "extra" })).toThrow("INVALID_REPORT_INPUT");
    expect(() => f.reports.trace({ report_id: report.report_id, decision_id: "private-b" })).toThrow("REPORT_DECISION_NOT_FOUND");
    expect(() => f.reports.getReport({ job_id: "does-not-exist" })).toThrow("REPORT_NOT_FOUND");
    const ordinary = f.begin(); expect(f.reports.getReport({ job_id: ordinary.id }).summary.operation_id).toBe(ordinary.id);
  });

  it("groups only explicitly linked operations and separates client timing provenance", () => {
    const f = fixture();
    const task = f.reports.task({ action: "begin", profile_id: "profile-a", request_id: "begin-task" });
    const a = f.begin("browser_batch", "profile-a", task.task_id); f.advance(20); f.finish(a);
    const unrelated = f.begin(); f.advance(5); f.finish(unrelated);
    const b = f.begin("browser_run", "profile-a", task.task_id); f.advance(15); f.finish(b);
    f.reports.task({ action: "finish", profile_id: "profile-a", request_id: "finish-task", task_id: task.task_id,
      declared_result: "succeeded", client_timing: { duration_ms: 55, scope: "client_end_to_end" } });
    const report = f.reports.getReport({ operation_id: a.id, include: full });
    expect(report.summary).toMatchObject({ scope: "mcp_task_window", task_id: task.task_id, operation_count: 2, business_verification: "not_verified" });
    expect(report.timings.task_total.value).toBe(40);
    expect(report.timings.client_end_to_end).toEqual({ value: 55, source: "client_reported" });
    expect(report.evidence_refs.operation_ids).toEqual([a.id, b.id]);
    expect(f.reports.getReport({ operation_id: unrelated.id }).summary.task_id).toBeNull();
    expect(() => f.reports.syncOperation(f.journal.get(unrelated.id)!, { task_id: task.task_id })).toThrow("REPORT_SCOPE_MISMATCH");
    expect(() => f.reports.assertTaskContext("profile-b", { task_id: task.task_id })).toThrow("REPORT_NOT_FOUND");
    expect(() => f.reports.assertTaskContext("profile-a", { task_id: task.task_id })).toThrow("TASK_NOT_RUNNING");
  });

  it("deduplicates lifecycle requests and does not cancel browser work when aborting context", () => {
    const f = fixture();
    const args = { action: "begin" as const, profile_id: "profile-a", request_id: "begin-id" };
    const a = f.reports.task(args); expect(f.reports.task(args)).toEqual(a);
    const op = f.begin("browser_run", "profile-a", a.task_id);
    const action = f.journal.dispatch(op.id, "click");
    const abort = { action: "abort" as const, profile_id: "profile-a", request_id: "abort-id", task_id: a.task_id };
    expect(f.reports.task(abort).state).toBe("aborted");
    expect(f.reports.task(abort).task_id).toBe(a.task_id);
    expect(f.journal.get(op.id)?.state).toBe("running"); expect(f.journal.actions(op.id)[0].id).toBe(action.id);
    expect(() => f.reports.task({ ...abort, request_id: "begin-id" })).toThrow("REQUEST_ID_CONFLICT");
  });

  it("supports metadata-only observations without journal entries", () => {
    const f = fixture(); const task = f.reports.task({ action: "begin", profile_id: "profile-a", request_id: "observe" });
    const record: OperationRecord = { id: "snapshot-operation", requestId: "snapshot", scope, tool: "browser_snapshot",
      state: "running", sequence: 0, createdAt: f.now(), updatedAt: f.now() };
    f.reports.syncOperation(record, { task_id: task.task_id });
    const span = f.reports.startSpan(record.id, "observation"); f.advance(10); span.end();
    f.reports.syncOperation({ ...record, state: "succeeded", updatedAt: f.now() });
    expect(f.journal.get(record.id)).toBeUndefined();
    const report = f.reports.getReport({ operation_id: record.id });
    expect(report.summary.operation_count).toBe(1);
    expect(report.timings.phases.find((p: any) => p.phase === "observation").sum_ms).toBe(10);
  });

  it("retains old unknown effects and distinguishes uncaptured legacy model data", () => {
    const f = fixture();
    const record = f.journal.accept(scope, "legacy", "browser_run", {}).record;
    const action = f.journal.dispatch(record.id, "click"); f.advance(25);
    f.journal.settle(action.id, "outcome_unknown"); f.journal.finish(record.id, "outcome_unknown");
    f.journal.metrics(record.id, { executionMode: "jev", jevCalls: 3, elapsedMs: 25, modelInputTokens: 80, modelOutputTokens: 10 });
    const report = f.reports.getReport({ operation_id: record.id, include: full });
    expect(report.decisions).toMatchObject({ availability: "not_captured", total_count: null });
    expect(report.timings.task_total).toMatchObject({ value: 25, source: "legacy_wall_clock" });
    expect(report.timings.phases.find((p: any) => p.phase === "model_request").sum_ms).toBeNull();
    expect(report.usage).toMatchObject({ request_count: 3, input_tokens: 80 });
    expect(f.journal.unresolved("profile-a")).toHaveLength(1);
    f.journal.reconcile("profile-a", action.id, { conclusion: "confirmed_applied", source: "host_attestation", snapshotId: "observed", at: f.now() });
    const reconciled = f.reports.getReport({ operation_id: record.id, include: full });
    expect(reconciled.report_id).not.toBe(report.report_id);
    expect(reconciled.actions.items[0].state).toBe("outcome_unknown");
    expect(reconciled.actions.items[0].reconciliation.conclusion).toBe("confirmed_applied");
    expect(f.reports.getReport({ report_id: report.report_id, include: full }).actions.items[0].reconciliation).toBeNull();
  });

  it("freezes task search pages and rejects tampered or cross-profile cursors", () => {
    const f = fixture();
    const first = f.begin(); f.advance(2); f.finish(first); const second = f.begin(); f.advance(2); f.finish(second);
    const page = f.reports.listTasks({ profile_id: "profile-a", limit: 1 });
    expect(page.tasks[0].operation_id).toBe(second.id); expect(page.total_count).toBe(2);
    f.begin();
    const next = f.reports.listTasks({ profile_id: "profile-a", cursor: page.next_cursor, limit: 1 });
    expect(next.tasks[0].operation_id).toBe(first.id); expect(next.total_count).toBe(2);
    expect(() => f.reports.listTasks({ profile_id: "profile-b", cursor: page.next_cursor })).toThrow("INVALID_REPORT_CURSOR");
    expect(() => f.reports.listTasks({ profile_id: "profile-a", cursor: `${page.next_cursor}x` })).toThrow("INVALID_REPORT_CURSOR");
  });

  it("bounds response bytes while aggregate counts cover every decision", () => {
    const f = fixture(), op = f.begin("browser_run");
    for (let i = 0; i < 80; i++) f.reports.recordDecision(op.id, { decisionId: `large-${i}`, kind: "action", actionOp: "click",
      evidence: Array.from({ length: 32 }, () => ({ question: "target_choice", probabilityType: "choice_probability" as const,
        probability: .96, runnerUpProbability: .02, candidateCount: 100, selectedIndex: 3, thresholdPassed: true })) });
    const r = f.reports.getReport({ operation_id: op.id, detail_limit: 200 });
    expect(r.decisions.total_count).toBe(80); expect(r.decisions.returned_count).toBeLessThan(80);
    expect(r.decisions.continuation).not.toBeNull(); expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(110 * 1024);
    const tail = f.reports.trace(r.decisions.continuation.arguments);
    expect(tail.total_count).toBe(80); expect(tail.items[0].decision_id).toBe(`large-${r.decisions.returned_count}`);
  });

  it("marks capacity loss incomplete and never changes the action journal", () => {
    const f = fixture({ maxEvents: 1 }), op = f.begin("browser_run");
    f.reports.recordDecision(op.id, { kind: "action", actionOp: "click" });
    f.reports.recordDecision(op.id, { kind: "done" }); f.finish(op, "jev");
    const r = f.reports.getReport({ operation_id: op.id });
    expect(r.data_quality).toMatchObject({ incomplete: true, reasons: ["REPORT_EVENT_CAPACITY"] });
    expect(r.decisions.availability).toBe("incomplete"); expect(f.journal.get(op.id)?.state).toBe("succeeded");
  });

  it("redacts arbitrary model payloads at the storage boundary", () => {
    const directory = mkdtempSync(join(tmpdir(), "multizen-report-redact-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "reports.db"), f = fixture({ path }), op = f.begin("browser_run");
    const secret = "private-user-secret-487219";
    f.reports.recordDecision(op.id, { kind: "action", actionOp: "fill", model: "jev-1.14.0", input: secret,
      rawResponse: secret, text: secret, evidence: [{ question: `Contains ${secret}`, probabilityType: "choice_probability",
        probability: .99, thresholdPassed: true, candidateText: secret }] } as any);
    f.reports.recordRequest(op.id, { requestId: "req", status: "succeeded", headers: { Authorization: secret }, rawBody: secret } as any);
    expect(JSON.stringify(f.reports.getReport({ operation_id: op.id, include: full }))).not.toContain(secret);
    f.reports.close(); expect(readFileSync(path).includes(Buffer.from(secret))).toBe(false);
  });

  it("recovers in-flight telemetry across restart without completing it", () => {
    const directory = mkdtempSync(join(tmpdir(), "multizen-report-restart-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const journalPath = join(directory, "journal.db"), reportPath = join(directory, "reports.db");
    const journal = new AutomationJournal("one", journalPath);
    const first = new AutomationReportStore("one", reportPath, { journal, monotonicNow: () => 10 });
    const operation = journal.accept({ ...scope, serviceGeneration: "one" }, "persist", "browser_run", {}).record;
    first.syncOperation(operation); first.recordRequest(operation.id, { requestId: "pending-request", status: "pending" });
    const original = first.getReport({ operation_id: operation.id, include: full });
    first.close(); journal.close();
    const restartedJournal = new AutomationJournal("two", journalPath);
    const restarted = new AutomationReportStore("two", reportPath, { journal: restartedJournal, monotonicNow: () => 9_000_000 });
    cleanups.push(() => restartedJournal.close(), () => restarted.close());
    // The host resynchronizes historical rows after reconciliation. This must
    // not close the old process's unfinished timer using the new process clock.
    restarted.syncOperation(restartedJournal.get(operation.id)!);
    restarted.syncOperation(restartedJournal.get(operation.id)!);
    const r = restarted.getReport({ operation_id: operation.id, include: full });
    expect(r.summary.state).toBe("interrupted"); expect(r.timings.task_total.value).toBeNull();
    expect(r.data_quality.incomplete).toBe(true); expect(r.usage.input_tokens).toBeNull();
    expect(r.decisions).toMatchObject({ availability: "incomplete", returned_count: 0 });
    expect(restarted.trace({ report_id: r.report_id, event_types: ["request"] }).items[0].status).toBe("unknown");
    expect(restarted.getReport({ report_id: original.report_id, include: full })).toEqual(original);
  });

  it("does not invent capture or timing when first synchronizing a legacy reconciled operation", () => {
    const directory = mkdtempSync(join(tmpdir(), "multizen-report-legacy-sync-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const journalPath = join(directory, "journal.db");
    let wall = 1_800_000_000_000;
    const original = new AutomationJournal("old-process", journalPath, { now: () => wall });
    const op = original.accept({ ...scope, serviceGeneration: "old-process" }, "legacy-unknown", "browser_run", {}).record;
    const action = original.dispatch(op.id, "click"); wall += 450;
    original.settle(action.id, "outcome_unknown"); original.finish(op.id, "outcome_unknown");
    original.metrics(op.id, { executionMode: "jev", jevCalls: 3, elapsedMs: 450, modelInputTokens: 20 });
    original.close();
    const journal = new AutomationJournal("new-process", journalPath, { now: () => wall });
    const reports = new AutomationReportStore("new-process", ":memory:", { journal, now: () => wall, monotonicNow: () => 20_000_000 });
    cleanups.push(() => journal.close(), () => reports.close());
    journal.reconcile("profile-a", action.id, { conclusion: "confirmed_applied", source: "host_attestation", snapshotId: "fresh-snapshot", at: wall });
    reports.syncOperation(journal.get(op.id)!);
    reports.syncOperation(journal.get(op.id)!);
    const report = reports.getReport({ operation_id: op.id, include: full });
    expect(report.timings.task_total).toMatchObject({ value: 450, source: "legacy_wall_clock" });
    expect(report.data_quality.legacy_records).toBe(true);
    expect(report.decisions).toMatchObject({ availability: "not_captured", total_count: null, returned_count: 0 });
    expect(report.summary.decision_count).toBeNull();
    expect(report.actions.items[0]).toMatchObject({ state: "outcome_unknown", reconciliation: { conclusion: "confirmed_applied" } });
    expect(journal.unresolved("profile-a")).toHaveLength(0);
  });

  it("does not manufacture current-generation timing for a first-seen terminal record", () => {
    const f = fixture();
    const op = f.journal.accept(scope, "terminal-before-capture", "browser_run", {}).record;
    f.advance(700); f.journal.finish(op.id, "succeeded");
    f.journal.metrics(op.id, { executionMode: "jev", jevCalls: 1 });
    f.reports.syncOperation(f.journal.get(op.id)!);
    const report = f.reports.getReport({ operation_id: op.id });
    expect(report.timings.task_total.value).toBeNull();
    expect(report.timings.task_total.source).toBe("not_captured");
    expect(report.decisions).toMatchObject({ availability: "not_captured", total_count: null });
  });

  it("expires report details explicitly while retaining aggregates and journal effects", () => {
    const f = fixture(), op = f.begin("browser_run"); f.reports.recordDecision(op.id, { kind: "done" }); f.finish(op, "jev");
    const r = f.reports.getReport({ operation_id: op.id }); f.advance(1);
    expect(f.reports.expireDetails(f.now())).toBe(1);
    const expired = f.reports.getReport({ report_id: r.report_id });
    expect(expired.data_quality.details_expired).toBe(true);
    expect(expired.summary.decision_count).toBe(1); expect(expired.decisions).toMatchObject({ availability: "expired", total_count: 1, returned_count: 0 });
    expect(f.journal.get(op.id)?.state).toBe("succeeded");
  });

  it("classifies live model requests in task searches before final metrics exist", () => {
    const f = fixture(), op = f.begin("browser_run");
    f.reports.recordRequest(op.id, { requestId: "live", status: "pending", requestedModel: "jev-alias" });
    const found = f.reports.listTasks({ profile_id: "profile-a", mode: "jev" });
    expect(found.tasks).toHaveLength(1); expect(found.tasks[0].operation_id).toBe(op.id);
    const r = f.reports.getReport({ operation_id: op.id });
    const pending = f.reports.trace({ report_id: r.report_id, event_types: ["request"] }).items[0];
    expect(pending).toMatchObject({ requested_model: "jev-alias", actual_model: null, http_status: null, model_identity_source: "requested_only" });
    f.reports.recordRequest(op.id, { requestId: "live", status: "succeeded", durationMs: 1, actualModel: "jev-1.14.0", httpStatus: 200 });
    const settled = f.reports.trace({ operation_id: op.id, event_types: ["request"] }).items[0];
    expect(settled).toMatchObject({ requested_model: "jev-alias", actual_model: "jev-1.14.0", http_status: 200, model_identity_source: "response" });
  });

  it("accepts a final task assertion after effects but not an early assertion followed by writes", () => {
    const f = fixture();
    const task = f.reports.task({ action: "begin", profile_id: "profile-a", request_id: "final-assertion" });
    const observation: OperationRecord = { id: "observation", requestId: "observe", scope, tool: "browser_snapshot", state: "succeeded", sequence: 0, createdAt: f.now(), updatedAt: f.now() };
    f.reports.syncOperation(observation, { task_id: task.task_id });
    const op = f.begin("browser_batch", "profile-a", task.task_id);
    const span = f.reports.startSpan(op.id, "browser_execute"); const action = f.journal.dispatch(op.id, "fill");
    f.advance(5); f.journal.settle(action.id, "completed"); span.end();
    f.reports.recordVerification(op.id, { status: "passed", source: "executor_assertion" }); f.finish(op);
    const beforeFinish = f.reports.getReport({ task_id: task.task_id });
    expect(beforeFinish.summary.business_verification).toBe("not_verified");
    f.reports.task({ action: "finish", profile_id: "profile-a", request_id: "final-assertion-end", task_id: task.task_id });
    const completed = f.reports.getReport({ task_id: task.task_id });
    expect(completed.summary).toMatchObject({ business_verification: "passed", business_verification_source: "last_recorded_assertion_after_actions", verification_scope: "supplied_assertions_only" });

    const task2 = f.reports.task({ action: "begin", profile_id: "profile-a", request_id: "early-assertion" });
    const second = f.begin("browser_batch", "profile-a", task2.task_id);
    f.reports.recordVerification(second.id, { status: "passed", source: "executor_assertion" });
    const laterSpan = f.reports.startSpan(second.id, "browser_execute"); const write = f.journal.dispatch(second.id, "click");
    f.advance(10); f.journal.settle(write.id, "completed"); laterSpan.end(); f.finish(second);
    f.reports.task({ action: "finish", profile_id: "profile-a", request_id: "early-assertion-end", task_id: task2.task_id });
    expect(f.reports.getReport({ task_id: task2.task_id }).summary.business_verification).toBe("not_verified");
  });

  it("bounds detailed snapshot versions while preserving old aggregate reports", () => {
    const f = fixture(), op = f.begin("browser_run");
    f.reports.recordDecision(op.id, { decisionId: "initial", kind: "action", actionOp: "click" });
    const first = f.reports.getReport({ operation_id: op.id });
    for (let index = 0; index < 10; index++) {
      f.advance(1); f.reports.recordDecision(op.id, { decisionId: `revision-${index}`, kind: "action", actionOp: "click" });
      f.reports.getReport({ operation_id: op.id });
    }
    const expired = f.reports.getReport({ report_id: first.report_id });
    expect(expired.summary.decision_count).toBe(1); expect(expired.decisions.availability).toBe("expired");
    expect(f.reports.getReport({ operation_id: op.id }).summary.decision_count).toBe(11);
  });

  it("preserves partial navigation milestones without inventing a load time", () => {
    const f = fixture(), op = f.begin();
    f.reports.recordSpan(op.id, { id: "navigation", phase: "page_load", source: "browser_performance", startedAt: f.now(),
      startedMonoMs: 0, durationMs: null, clockDomain: "browser:document1", status: "running",
      navigation: { navigationId: "document1", timeOriginMs: f.now(), startTimeMs: 0,
        domContentLoadedMs: 80, responseMs: 20, loadMs: null, availability: "available" } });
    f.advance(100); f.finish(op);
    const report = f.reports.getReport({ operation_id: op.id });
    expect(report.timings.phases.find((p: any) => p.phase === "page_load")).toMatchObject({ availability: "incomplete", sum_ms: null, wall_union_ms: null });
    const nav = f.reports.trace({ report_id: report.report_id, event_types: ["span"] }).items[0];
    expect(nav.navigation).toMatchObject({ dom_content_loaded_ms: 80, response_ms: 20, load_ms: null, availability: "available" });
  });
});
