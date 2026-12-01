import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutomationJournal } from "../src/main/automation/AutomationJournal";
import { ProfileWriteLocks } from "../../../packages/browser-automation/src/control/ProfileWriteLocks";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const scope = { serviceGeneration: "s1", profileId: "p1", launchGeneration: "l1", tabId: "t1" };
function journal(options = {}) {
  const j = new AutomationJournal("s1", ":memory:", options);
  cleanups.push(() => j.close()); return j;
}

describe("durable browser action journal", () => {
  it("deduplicates reordered requests and rejects changed content without dispatching again", () => {
    const j = journal();
    const a = j.accept(scope, "req", "browser_action", { value: "one", op: "fill" });
    const action = j.dispatch(a.record.id, "fill"); j.settle(action.id, "completed"); j.finish(a.record.id, "succeeded");
    const b = j.accept(scope, "req", "browser_action", { op: "fill", value: "one" });
    expect(b.created).toBe(false); expect(b.record.id).toBe(a.record.id);
    expect(j.actions(a.record.id)).toHaveLength(1);
    expect(() => j.accept(scope, "req", "browser_action", { value: "two", op: "fill" })).toThrow("REQUEST_ID_CONFLICT");
    expect(() => j.dispatch(a.record.id, "fill")).toThrow("OPERATION_STOPPED");
  });
  it("persists uncertain clicks across restart, stores no request text and never revives old work", () => {
    const dir = mkdtempSync(join(tmpdir(), "multizen-journal-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "journal.db"); const secret = "synthetic-secret-not-for-disk-97816";
    const first = new AutomationJournal("s1", path);
    const op = first.accept(scope, "req", "browser_run", { goal: secret });
    const action = first.dispatch(op.record.id, "click"); first.close();
    expect(readFileSync(path).includes(Buffer.from(secret))).toBe(false);
    const restarted = new AutomationJournal("s2", path); cleanups.push(() => restarted.close());
    expect(restarted.get(op.record.id)?.state).toBe("outcome_unknown");
    expect(restarted.unresolved("p1")[0]?.id).toBe(action.id);
    expect(restarted.accept(scope, "req", "browser_run", {}).created).toBe(false);
    expect(() => restarted.accept(scope, "new", "browser_action", {})).toThrow("ENVIRONMENT_CHANGED");
    const next = restarted.accept({ ...scope, serviceGeneration: "s2" }, "new2", "browser_action", {});
    expect(() => restarted.dispatch(next.record.id, "click")).toThrow("ACTION_OUTCOME_UNKNOWN");
    restarted.reconcile("p1", action.id, { conclusion: "continue_from_current", source: "host_attestation", snapshotId: "fresh", at: 0 });
    expect(restarted.actions(op.record.id)[0]?.state).toBe("outcome_unknown");
    expect(restarted.get(op.record.id)?.state).toBe("outcome_unknown");
    expect(restarted.unresolved("p1")).toHaveLength(0);
  });
  it("does not turn cancellation into success or release an in-flight operation", () => {
    const j = journal(); const op = j.accept(scope, "req", "browser_run", {});
    const action = j.dispatch(op.record.id, "click"); j.cancelling(op.record.id, "CANCELLED");
    expect(() => j.finish(op.record.id, "cancelled")).toThrow("ACTION_IN_FLIGHT");
    j.settle(action.id, "outcome_unknown");
    expect(j.finish(op.record.id, "cancelled").state).toBe("outcome_unknown");
    expect(() => j.dispatch(op.record.id, "click")).toThrow("OPERATION_STOPPED");
  });
  it("refuses capacity overflow without evicting a previous request", () => {
    const j = journal({ maxOperations: 1 });
    const first = j.accept(scope, "a", "browser_action", {});
    j.finish(first.record.id, "needs_host");
    expect(() => j.accept(scope, "b", "browser_action", {})).toThrow("JOURNAL_CAPACITY");
    expect(j.accept(scope, "a", "browser_action", {}).created).toBe(false);
  });
  it("retains safe execution context and actual model counters across restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "multizen-journal-metrics-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "journal.db");
    const first = new AutomationJournal("s1", path);
    const op = first.accept(scope, "metrics", "browser_run", { values: { private: "never-on-disk" } });
    const action = first.dispatch(op.record.id, "fill", { executionMode: "jev", frameId: "frame", snapshotId: "snapshot", ref: "node-ref" });
    first.settle(action.id, "completed"); first.finish(op.record.id, "succeeded");
    first.metrics(op.record.id, { executionMode: "jev", jevCalls: 2, modelInputTokens: 120, modelOutputTokens: 20, rulesSnapshotId: "rules", elapsedMs: 500 });
    first.close();
    const second = new AutomationJournal("s2", path); cleanups.push(() => second.close());
    expect(second.get(op.record.id)?.metrics).toMatchObject({ executionMode: "jev", jevCalls: 2, modelInputTokens: 120, modelOutputTokens: 20 });
    expect(second.actions(op.record.id)[0]?.context).toEqual({ executionMode: "jev", frameId: "frame", snapshotId: "snapshot", ref: "node-ref" });
    expect(readFileSync(path).includes(Buffer.from("never-on-disk"))).toBe(false);
  });
});

it("serializes writers per environment and retains ownership until a dispatched action settles", () => {
  const locks = new ProfileWriteLocks(); const a = locks.acquire("p1", "job-a");
  expect(() => locks.acquire("p1", "job-b")).toThrow("active writer");
  const b = locks.acquire("p2", "job-b");
  a.dispatching(true); expect(() => a.release()).toThrow("unsettled");
  expect(locks.owner("p1")).toBe("job-a");
  a.dispatching(false); a.release(); a.release(); b.release();
  expect(locks.isBusy("p1")).toBe(false);
});
