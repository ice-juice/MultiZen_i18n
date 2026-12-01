import { afterEach, describe, expect, it } from "vitest";
import { AutomationJournal } from "../src/main/automation/AutomationJournal";
import { AutomationReportStore } from "../src/main/automation/AutomationReportStore";
import { queryAutomationReport } from "../src/main/automation/AutomationReportQueries";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
function fixture() {
  const journal = new AutomationJournal("query-service", ":memory:"); cleanup.push(() => journal.close());
  const reports = new AutomationReportStore("query-service", ":memory:", { journal }); cleanup.push(() => reports.close());
  const operation = journal.accept({ profileId: "profile-query", serviceGeneration: "query-service", launchGeneration: "launch", tabId: "tab" }, "request", "browser_batch", []).record;
  reports.syncOperation(operation);
  reports.syncOperation(journal.finish(operation.id, "succeeded"));
  return { reports, operation };
}
function thrown(work: () => unknown): Error & { errorCode?: string } {
  try { work(); throw new Error("Expected query error"); } catch (error) { return error as Error & { errorCode?: string }; }
}

describe("actual report store to desktop IPC error boundary", () => {
  it("keeps original completion time distinct from late reconciliation", () => {
    let now = 1000;
    const journal = new AutomationJournal("generation", ":memory:", { now: () => now }); cleanup.push(() => journal.close());
    const reports = new AutomationReportStore("generation", ":memory:", { journal, now: () => now, monotonicNow: () => now }); cleanup.push(() => reports.close());
    const operation = journal.accept({ profileId: "profile", serviceGeneration: "generation", launchGeneration: "launch", tabId: "tab" }, "unknown-request", "browser_action", []).record;
    reports.syncOperation(operation);
    const action = journal.dispatch(operation.id, "click");
    now = 1100; journal.settle(action.id, "outcome_unknown");
    reports.syncOperation(journal.finish(operation.id, "outcome_unknown"));
    const before = queryAutomationReport(reports, "getReport", { operation_id: operation.id });
    now = 9000;
    journal.reconcile("profile", action.id, { conclusion: "confirmed_applied", source: "host_attestation", snapshotId: "fresh-snapshot", at: now });
    reports.syncOperation(journal.get(operation.id)!);
    const after = queryAutomationReport(reports, "getReport", { operation_id: operation.id });
    expect(before.summary.ended_at).toBe(1100);
    expect(after.summary.ended_at).toBe(1100);
    expect(after.summary.last_updated_at).toBe(9000);
    expect(after.timings.task_total.value).toBe(100);
    expect(after.analysis.unresolved_action_count).toBe(0);
  });
  it("preserves real store not-found, profile isolation and cursor errors for uiHandle", () => {
    const { reports, operation } = fixture();
    expect(thrown(() => queryAutomationReport(reports, "getReport", { task_id: "missing" }))).toMatchObject({ errorCode: "REPORT_NOT_FOUND" });
    expect(thrown(() => queryAutomationReport(reports, "getReport", { operation_id: operation.id, profile_id: "wrong-profile" }))).toMatchObject({ errorCode: "REPORT_NOT_FOUND" });
    const report = queryAutomationReport(reports, "getReport", { operation_id: operation.id });
    expect(thrown(() => queryAutomationReport(reports, "trace", { snapshot_id: report.snapshot_id, cursor: "tampered" }))).toMatchObject({ errorCode: "INVALID_REPORT_CURSOR" });
  });
  it("validates the same query schema and returns the same pinned report as the MCP store", () => {
    const { reports, operation } = fixture();
    const report = reports.getReport({ operation_id: operation.id });
    expect(queryAutomationReport(reports, "getReport", { report_id: report.report_id })).toEqual(report);
    expect(thrown(() => queryAutomationReport(reports, "getReport", { operation_id: operation.id, task_id: "also-present" }))).toMatchObject({ errorCode: "INVALID_INPUT" });
    expect(thrown(() => queryAutomationReport(reports, "getReport", { operation_id: operation.id, include: ["SENSITIVE_INVALID_SECTION"] })).message).not.toContain("SENSITIVE_INVALID_SECTION");
  });
  it("keeps unavailable reports distinct and suppresses unexpected storage diagnostics", () => {
    expect(thrown(() => queryAutomationReport(undefined, "getReport", {}))).toMatchObject({ errorCode: "AUTOMATION_REPORTS_UNAVAILABLE" });
    const { reports, operation } = fixture();
    reports.getReport = () => { throw new Error("SENSITIVE_STORAGE_DIAGNOSTIC"); };
    const error = thrown(() => queryAutomationReport(reports, "getReport", { operation_id: operation.id }));
    expect(error.errorCode).toBe("AUTOMATION_FAILED");
    expect(error.message).not.toContain("SENSITIVE_STORAGE_DIAGNOSTIC");
  });
});
