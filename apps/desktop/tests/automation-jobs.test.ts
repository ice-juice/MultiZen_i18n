import { afterEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright-core";
import type { ActionResult, AutomationPageProvider, BrowserAction, ExecutionOptions, PageScope, PageSnapshot } from "@multizen/browser-automation/execution";
import { AutomationExecutionError } from "@multizen/browser-automation/execution";
import type { DecisionInput, DecisionResult } from "@multizen/browser-automation/jev";
import { composeJevRules, normalizeUserRuleBytes } from "@multizen/browser-automation/rules";
import { AutomationError, AutomationJournal } from "../src/main/automation/AutomationJournal";
import { AutomationService, type AutomationDecisionSession, type AutomationPolicyState, type RunRequest } from "../src/main/automation/AutomationService";
import { AppLifecycle, type LifecycleOptions } from "../src/main/AppLifecycle";

const SCOPE: PageScope = { serviceGeneration: "service-test", profileId: "profile-a", launchGeneration: "launch-a", tabId: "tab-a" };
const ACTION: BrowserAction = { op: "click", target: { locator: { kind: "testId", value: "button" } } };
const COMPLETED: ActionResult = { status: "completed", dispatched: true };
const cleanups: (() => Promise<void>)[] = [];
const releaseOnCleanup: (() => void)[] = [];

function deferred<T>(fallback: T) {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  releaseOnCleanup.push(() => resolve(fallback));
  return { promise, resolve };
}

interface FakeRuntimeOptions {
  leaseMs?: number;
  now?: () => number;
  policy?: AutomationPolicyState;
  decide?: AutomationDecisionSession["decide"];
  execute?: (scope: PageScope, action: BrowserAction, options: ExecutionOptions) => Promise<ActionResult>;
  track?: <T>(work: () => Promise<T>) => Promise<T>;
  allowUnsafeCleanup?: boolean;
}

function runtime(options: FakeRuntimeOptions = {}) {
  const journal = new AutomationJournal(SCOPE.serviceGeneration, ":memory:", { now: options.now });
  const policy: AutomationPolicyState = options.policy ?? { effectiveMode: "jev", availability: "ready_unverified" };
  const policyAbort = new AbortController();
  let current = true;
  let url = "http://fixture.local/start";
  let snapshotNumber = 0;
  const scope = { ...SCOPE };
  const page = { url: () => url } as Page;
  const borrowedRelease = vi.fn(async () => {});
  const pages: AutomationPageProvider = {
    listPages: vi.fn(async profileId => [{ scope: { ...scope, profileId }, url, title: "Fixture" }]),
    borrow: vi.fn(async supplied => ({ scope: supplied, page, signal: new AbortController().signal,
      assertCurrent: () => { if (!current) throw new AutomationError("ENVIRONMENT_CHANGED"); }, release: borrowedRelease })),
  };
  const snapshot = vi.fn(async (given: PageScope): Promise<PageSnapshot> => ({
    pageScope: { ...given }, snapshotId: `snap-${++snapshotNumber}`, url, title: "Fixture",
    frames: [{ frameId: "frame-main", documentGeneration: "doc-1", url }], elements: [], text: "Fixture",
    coverage: { truncated: false, nextCursor: null, unsupported: [], framesFailed: [], returnedElements: 0,
      totalElements: 0, returnedCharacters: 7, returnedBytes: 7 },
  }));
  const execute = vi.fn(options.execute ?? (async (given: PageScope, action: BrowserAction, execution: ExecutionOptions = {}) => {
    execution.beforeDispatch?.({ scope: given, action });
    return COMPLETED;
  }));
  const decide = vi.fn(options.decide ?? (async (_input: DecisionInput, context) => {
    context.beforeRequest();
    return { kind: "done" } as const;
  }));
  const rules = composeJevRules(normalizeUserRuleBytes(Buffer.from("仅在授权范围内优先中文按钮")));
  const session: AutomationDecisionSession = {
    revision: "policy-1", rulesSnapshotId: rules.id, signal: policyAbort.signal,
    assertCurrent: () => { if (!current || policyAbort.signal.aborted) throw new AutomationError("POLICY_CHANGED"); },
    decide,
  };
  const prepareDecision = vi.fn(async () => session);
  const track = vi.fn(options.track ?? (async <T>(work: () => Promise<T>) => work()));
  const service = new AutomationService({ pages, journal, executor: { snapshot, execute, assert: vi.fn() },
    policy: () => policy, prepareDecision, track, leaseMs: options.leaseMs, now: options.now });
  const request = (overrides: Partial<RunRequest> = {}): RunRequest => ({
    scope, requestId: "request-1", goal: "Read the target result", values: {}, mode: "profile",
    budget: { maxActions: 5, maxSeconds: 60, maxModelCalls: 8 }, ...overrides,
  });
  cleanups.push(async () => {
    try {
      service.cancelAll("APPLICATION_SHUTDOWN");
      await service.drain().catch(error => { if (!options.allowUnsafeCleanup) throw error; });
    } finally { journal.close(); }
  });
  return { service, journal, policy, policyAbort, session, rules, pages, execute, snapshot, decide,
    prepareDecision, track, request, scope, setUrl: (value: string) => { url = value; },
    invalidateScope: () => { current = false; } };
}

afterEach(async () => {
  for (const release of releaseOnCleanup.splice(0)) release();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function finalStatus(r: ReturnType<typeof runtime>, jobId: string) {
  await r.service.drain();
  return await r.service.jobStatus(SCOPE.profileId, { jobId }) as Record<string, any>;
}

function lifecycleFor(service: () => AutomationService, overrides: Partial<LifecycleOptions> = {}) {
  const options: LifecycleOptions = {
    beginShutdown: vi.fn(() => service().beginShutdown()),
    drainServices: vi.fn(() => service().drain()),
    closeBrowsers: vi.fn(async () => {}), stopTransport: vi.fn(async () => {}),
    closeStore: vi.fn(), destroyTray: vi.fn(), finish: vi.fn(), forceExit: vi.fn(),
    onSlowShutdown: vi.fn(async () => "force" as const), reportFailure: vi.fn(), timeoutMs: 25,
    ...overrides,
  };
  return { lifecycle: new AppLifecycle(options), options };
}

describe("D08 jobs: real SQLite journal with fake page/executor/provider ports", () => {
  it("keeps an accepted job alive across independent status requests and deduplicates submission", async () => {
    const decision = deferred<DecisionResult>({ kind: "handoff", reason: "TEST_CLEANUP" });
    const r = runtime({ decide: async (_input, context) => { context.beforeRequest(); return decision.promise; } });
    const request = r.request();
    const submitted = await r.service.run(request) as Record<string, any>;
    await vi.waitFor(() => expect(r.decide).toHaveBeenCalledOnce());
    const first = await r.service.jobStatus(SCOPE.profileId, { jobId: submitted.job_id }) as Record<string, any>;
    const second = await r.service.jobStatus(SCOPE.profileId, { requestId: request.requestId }) as Record<string, any>;
    expect(first.state).toBe("running");
    expect(second.job_id).toBe(submitted.job_id);
    const repeated = await r.service.run(request) as Record<string, any>;
    expect(repeated.job_id).toBe(submitted.job_id);
    expect(r.prepareDecision).toHaveBeenCalledOnce();
    expect(r.track).toHaveBeenCalledOnce();
    await expect(r.service.run({ ...request, goal: "changed" })).rejects.toMatchObject({ code: "REQUEST_ID_CONFLICT" });
    decision.resolve({ kind: "handoff", reason: "MODEL_HANDOFF" });
    expect((await finalStatus(r, submitted.job_id)).state).toBe("needs_host");
  });

  it.each(["JEV_KEY_MISSING", "PROFILE_DISABLED", "STANDARD_REQUEST", "JEV_RULES_UNAVAILABLE"])(
    "%s returns ordinary handoff without preparing a decision session", async reason => {
      const r = runtime({ policy: { effectiveMode: "standard", reason } });
      const result = await r.service.run(r.request()) as Record<string, any>;
      expect(result.state).toBe("needs_host");
      expect(result.effective_mode).toBe("standard");
      expect(result.handoff.next).toBe("continue_with_standard_tools");
      expect(result.snapshot).toBeDefined();
      expect(r.prepareDecision).not.toHaveBeenCalled();
      expect(r.decide).not.toHaveBeenCalled();
      expect(r.service.locks.isBusy(SCOPE.profileId)).toBe(false);
      await r.service.actions(SCOPE, "ordinary", [ACTION]);
      expect(r.execute).toHaveBeenCalledOnce();
      expect(r.prepareDecision).not.toHaveBeenCalled();
    });

  it("cancellation retains writer ownership until a dispatched executor operation really settles", async () => {
    const inFlight = deferred<ActionResult>(COMPLETED);
    const r = runtime({
      decide: async (_input, context) => { context.beforeRequest(); return { kind: "action", action: ACTION }; },
      execute: async (scope, action, options) => { options.beforeDispatch?.({ scope, action }); return inFlight.promise; },
    });
    const started = await r.service.run(r.request()) as Record<string, any>;
    await vi.waitFor(() => expect(r.service.locks.isDispatching(SCOPE.profileId)).toBe(true));
    const cancelled = r.service.cancel(SCOPE.profileId, started.job_id) as Record<string, any>;
    expect(cancelled.state).toBe("cancelling");
    expect(r.service.locks.isBusy(SCOPE.profileId)).toBe(true);
    await expect(r.service.actions(SCOPE, "second-writer", [ACTION])).rejects.toMatchObject({ code: "ENVIRONMENT_BUSY" });
    await expect(r.service.snapshot(SCOPE)).rejects.toMatchObject({ code: "ACTION_IN_FLIGHT" });
    inFlight.resolve(COMPLETED);
    const final = await finalStatus(r, started.job_id);
    expect(final.state).toBe("cancelled");
    expect(final.completed_actions).toHaveLength(1);
    expect(r.execute).toHaveBeenCalledOnce();
    expect(r.service.locks.isBusy(SCOPE.profileId)).toBe(false);
  });

  it("a late model answer after policy revocation cannot dispatch a browser action", async () => {
    const decision = deferred<DecisionResult>({ kind: "action", action: ACTION });
    const r = runtime({ decide: async (_input, context) => { context.beforeRequest(); return decision.promise; } });
    const started = await r.service.run(r.request()) as Record<string, any>;
    await vi.waitFor(() => expect(r.decide).toHaveBeenCalledOnce());
    r.policyAbort.abort();
    decision.resolve({ kind: "action", action: ACTION });
    const final = await finalStatus(r, started.job_id);
    expect(final.state).toBe("needs_host");
    expect(final.reason).toBe("POLICY_CHANGED");
    expect(r.execute).not.toHaveBeenCalled();
    expect(r.journal.actions(started.job_id)).toHaveLength(0);
  });

  it("query renews the lease, but lack of further queries expires it", async () => {
    let now = 0;
    const r = runtime({ leaseMs: 20, now: () => now, decide: async (_input, context) => {
      context.beforeRequest();
      return new Promise<DecisionResult>((_resolve, reject) => context.signal.addEventListener("abort",
        () => reject(new AutomationError("CANCELLED")), { once: true }));
    } });
    const started = await r.service.run(r.request()) as Record<string, any>;
    await vi.waitFor(() => expect(r.decide).toHaveBeenCalledOnce());
    now = 15;
    await r.service.jobStatus(SCOPE.profileId, { jobId: started.job_id });
    now = 25;
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(r.journal.get(started.job_id)?.state).toBe("running");
    now = 36;
    await vi.waitFor(() => expect(r.journal.get(started.job_id)?.state).toBe("cancelled"));
    expect((await finalStatus(r, started.job_id)).reason).toBe("LEASE_EXPIRED");
    expect(r.execute).not.toHaveBeenCalled();
  });

  it("lease renewal does not extend the total job budget", async () => {
    let now = 0;
    const r = runtime({ leaseMs: 20, now: () => now, decide: async (_input, context) => {
      context.beforeRequest();
      return new Promise<DecisionResult>((_resolve, reject) => context.signal.addEventListener("abort",
        () => reject(new AutomationError("CANCELLED")), { once: true }));
    } });
    const request = r.request({ budget: { maxActions: 10, maxSeconds: 0.05, maxModelCalls: 10 } });
    const started = await r.service.run(request) as Record<string, any>;
    await vi.waitFor(() => expect(r.decide).toHaveBeenCalledOnce());
    now = 49;
    await r.service.jobStatus(SCOPE.profileId, { jobId: started.job_id });
    now = 51;
    await vi.waitFor(() => expect(r.journal.get(started.job_id)?.state).toBe("needs_host"));
    expect((await finalStatus(r, started.job_id)).reason).toBe("BUDGET_EXCEEDED");
    expect(r.execute).not.toHaveBeenCalled();
  });

  it("bounds model calls even when the provider repeatedly proposes a valid action", async () => {
    const r = runtime({ decide: async (_input, context) => { context.beforeRequest(); return { kind: "action", action: ACTION }; } });
    let progress = 0;
    r.execute.mockImplementation(async (scope, action, options = {}) => {
      options.beforeDispatch?.({ scope, action }); r.setUrl(`http://fixture.local/step-${++progress}`); return COMPLETED;
    });
    const request = r.request({ budget: { maxActions: 5, maxSeconds: 60, maxModelCalls: 2 } });
    const started = await r.service.run(request) as Record<string, any>;
    const final = await finalStatus(r, started.job_id);
    expect(final.reason).toBe("BUDGET_EXCEEDED");
    expect(final.jev_calls).toBe(2);
    expect(r.journal.actions(started.job_id)).toHaveLength(2);
  });

  it("bounds dispatched actions independently of model calls", async () => {
    const r = runtime({ decide: async (_input, context) => { context.beforeRequest(); return { kind: "action", action: ACTION }; } });
    const started = await r.service.run(r.request({ budget: { maxActions: 1, maxSeconds: 60, maxModelCalls: 5 } })) as Record<string, any>;
    const final = await finalStatus(r, started.job_id);
    expect(final.reason).toBe("BUDGET_EXCEEDED");
    expect(r.execute).toHaveBeenCalledOnce();
    expect(r.journal.actions(started.job_id)).toHaveLength(1);
  });

  it("model done is not success when the independent expected condition is false", async () => {
    const r = runtime();
    const started = await r.service.run(r.request({ expected: { type: "url_path_prefix", value: "/orders/expected" } })) as Record<string, any>;
    const final = await finalStatus(r, started.job_id);
    expect(final.state).toBe("needs_host");
    expect(final.reason).toBe("VERIFICATION_REQUIRED");
    expect(r.execute).not.toHaveBeenCalled();
  });

  it("verified completion retains final counters and rules snapshot on repeated requests", async () => {
    const r = runtime({ decide: async (_input, context) => { context.beforeRequest(); return { kind: "action", action: ACTION }; } });
    r.execute.mockImplementation(async (scope, action, options = {}) => {
      options.beforeDispatch?.({ scope, action }); r.setUrl("http://fixture.local/done"); return COMPLETED;
    });
    const request = r.request({ expected: { type: "url_path_prefix", value: "/done" } });
    const started = await r.service.run(request) as Record<string, any>;
    const final = await finalStatus(r, started.job_id);
    expect(final.state).toBe("succeeded");
    expect(final.jev_calls).toBe(1);
    expect(final.rules_snapshot_id).toBe(r.rules.id);
    const repeated = await r.service.run(request) as Record<string, any>;
    expect(repeated.job_id).toBe(started.job_id);
    expect(repeated.jev_calls).toBe(1);
    expect(repeated.rules_snapshot_id).toBe(r.rules.id);
    expect(r.execute).toHaveBeenCalledOnce();
  });

  it("late independent verification cannot turn a cancelled task into success", async () => {
    const count = deferred<number>(1);
    const countCall = vi.fn(() => count.promise);
    const r = runtime();
    vi.mocked(r.pages.borrow).mockImplementation(async supplied => ({
      scope: supplied, signal: new AbortController().signal, assertCurrent: () => {}, release: async () => {},
      page: { getByTestId: () => ({ count: countCall, isVisible: async () => true }) } as unknown as Page,
    }));
    const started = await r.service.run(r.request({ expected: { type: "visible", target: { test_id: "success" } } })) as Record<string, any>;
    await vi.waitFor(() => expect(countCall).toHaveBeenCalledOnce());
    r.service.cancel(SCOPE.profileId, started.job_id);
    count.resolve(1);
    const final = await finalStatus(r, started.job_id);
    expect(final.state).toBe("cancelled");
    expect(final.reason).toBe("CANCELLED");
    expect(r.decide).not.toHaveBeenCalled();
  });

  it("verification from an invalidated page lease cannot mark the task successful", async () => {
    const visibility = deferred<boolean>(true);
    const visibleCall = vi.fn(() => visibility.promise);
    const release = vi.fn(async () => {});
    let pageCurrent = true;
    const r = runtime();
    vi.mocked(r.pages.borrow).mockImplementation(async supplied => ({
      scope: supplied, signal: new AbortController().signal,
      assertCurrent: () => { if (!pageCurrent) throw new AutomationExecutionError("ENVIRONMENT_CHANGED"); },
      release,
      page: { getByTestId: () => ({ count: async () => 1, isVisible: visibleCall }) } as unknown as Page,
    }));
    const started = await r.service.run(r.request({ expected: { type: "visible", target: { test_id: "success" } } })) as Record<string, any>;
    await vi.waitFor(() => expect(visibleCall).toHaveBeenCalledOnce());
    pageCurrent = false;
    visibility.resolve(true);
    const final = await finalStatus(r, started.job_id);
    expect(final.state).not.toBe("succeeded");
    expect(final.reason).toBe("ENVIRONMENT_CHANGED");
    expect(r.decide).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it("cached terminal status applies afterSequence without discarding total progress", async () => {
    const r = runtime({ decide: async (_input, context) => { context.beforeRequest(); return { kind: "action", action: ACTION }; } });
    let calls = 0;
    r.execute.mockImplementation(async (scope, action, options = {}) => {
      options.beforeDispatch?.({ scope, action });
      r.setUrl(++calls === 2 ? "http://fixture.local/done" : "http://fixture.local/step-one");
      return COMPLETED;
    });
    const started = await r.service.run(r.request({ expected: { type: "url_path_prefix", value: "/done" } })) as Record<string, any>;
    await r.service.drain();
    const delta = await r.service.jobStatus(SCOPE.profileId, { jobId: started.job_id, afterSequence: 1 }) as Record<string, any>;
    expect(delta.sequence).toBe(2);
    expect(delta.completed_actions).toHaveLength(1);
    expect(delta.completed_actions[0].sequence).toBe(2);
    expect(delta.jev_calls).toBe(2);
  });

  it("unknown action blocks new writes but permits replay-free lookup and fresh reconciliation", async () => {
    const r = runtime({
      decide: async (_input, context) => { context.beforeRequest(); return { kind: "action", action: ACTION }; },
      execute: async (scope, action, options) => {
        options.beforeDispatch?.({ scope, action }); return { status: "outcome_unknown", dispatched: true, code: "OUTCOME_UNKNOWN" };
      },
    });
    const oldSnapshot = await r.service.snapshot(SCOPE);
    const request = r.request();
    const started = await r.service.run(request) as Record<string, any>;
    const final = await finalStatus(r, started.job_id);
    expect(final.state).toBe("outcome_unknown");
    const unknown = r.journal.unresolved(SCOPE.profileId)[0]!;
    await expect(r.service.actions(SCOPE, "new-write", [ACTION])).rejects.toMatchObject({ code: "ACTION_OUTCOME_UNKNOWN" });
    const repeated = await r.service.run(request) as Record<string, any>;
    expect(repeated.job_id).toBe(started.job_id);
    expect(r.execute).toHaveBeenCalledOnce();
    await expect(r.service.reconcile(SCOPE, unknown.id, oldSnapshot.snapshotId, "confirmed_applied", "old page"))
      .rejects.toMatchObject({ code: "RECONCILIATION_REQUIRED" });
    const fresh = await r.service.snapshot(SCOPE);
    await expect(r.service.reconcile(SCOPE, unknown.id, fresh.snapshotId, "confirmed_applied", ""))
      .rejects.toMatchObject({ code: "RECONCILIATION_REQUIRED" });
    await r.service.reconcile(SCOPE, unknown.id, fresh.snapshotId, "confirmed_applied", "Independent fixture state checked");
    expect(r.journal.unresolved(SCOPE.profileId)).toHaveLength(0);
    expect(r.journal.actions(started.job_id)[0]?.state).toBe("outcome_unknown");
    expect(r.journal.get(started.job_id)?.state).toBe("outcome_unknown");
    expect(r.execute).toHaveBeenCalledOnce();
    const afterReconcile = await r.service.jobStatus(SCOPE.profileId, { jobId: started.job_id }) as Record<string, any>;
    expect(afterReconcile.state).toBe("outcome_unknown");
    expect(afterReconcile.unresolved_actions).toHaveLength(0);
  });

  it("ordinary unknown actions retain their request identity and never replay on retry", async () => {
    const r = runtime({ execute: async (scope, action, options) => {
      options.beforeDispatch?.({ scope, action }); return { status: "outcome_unknown", dispatched: true };
    } });
    const first = await r.service.actions(SCOPE, "ordinary-unknown", [ACTION]) as Record<string, any>;
    const again = await r.service.actions(SCOPE, "ordinary-unknown", [ACTION]) as Record<string, any>;
    expect(first.state).toBe("outcome_unknown");
    expect(again.job_id).toBe(first.job_id);
    expect(r.execute).toHaveBeenCalledOnce();
  });

  it("rejects reconciliation when scope generation changes after a fresh snapshot", async () => {
    const r = runtime({ execute: async (scope, action, options) => {
      options.beforeDispatch?.({ scope, action }); return { status: "outcome_unknown", dispatched: true };
    } });
    await r.service.actions(SCOPE, "unknown", [ACTION]);
    const action = r.journal.unresolved(SCOPE.profileId)[0]!;
    const snapshot = await r.service.snapshot(SCOPE);
    r.invalidateScope();
    await expect(r.service.reconcile(SCOPE, action.id, snapshot.snapshotId, "continue_from_current", "checked"))
      .rejects.toMatchObject({ code: "ENVIRONMENT_CHANGED" });
    expect(r.journal.unresolved(SCOPE.profileId)).toHaveLength(1);
  });

  it("reading an old snapshot cursor does not turn pre-action content into fresh reconciliation evidence", async () => {
    const r = runtime({ execute: async (scope, action, options) => {
      options.beforeDispatch?.({ scope, action }); return { status: "outcome_unknown", dispatched: true };
    } });
    const old = await r.service.snapshot(SCOPE);
    await r.service.actions(SCOPE, "unknown-after-old-observation", [ACTION]);
    const unknown = r.journal.unresolved(SCOPE.profileId)[0]!;
    r.snapshot.mockResolvedValueOnce({ ...old, text: "Original observation, next page", coverage: { ...old.coverage, nextCursor: null } });
    const paged = await r.service.snapshot(SCOPE, { cursor: "old-cursor" });
    expect(paged.snapshotId).toBe(old.snapshotId);
    await expect(r.service.reconcile(SCOPE, unknown.id, paged.snapshotId, "confirmed_applied", "old paged observation"))
      .rejects.toMatchObject({ code: "RECONCILIATION_REQUIRED" });
    expect(r.journal.unresolved(SCOPE.profileId)).toHaveLength(1);
    const fresh = await r.service.snapshot(SCOPE);
    expect(fresh.snapshotId).not.toBe(old.snapshotId);
    await r.service.reconcile(SCOPE, unknown.id, fresh.snapshotId, "confirmed_applied", "new independent observation");
    expect(r.journal.unresolved(SCOPE.profileId)).toHaveLength(0);
    expect(r.execute).toHaveBeenCalledOnce();
  });

  it("cursor responses never create reconciliation metadata that the service did not observe", async () => {
    const r = runtime({ execute: async (scope, action, options) => {
      options.beforeDispatch?.({ scope, action }); return { status: "outcome_unknown", dispatched: true };
    } });
    const untracked = await r.snapshot(SCOPE);
    await r.service.actions(SCOPE, "unknown-with-untracked-cursor", [ACTION]);
    const unknown = r.journal.unresolved(SCOPE.profileId)[0]!;
    r.snapshot.mockResolvedValueOnce(untracked);
    await r.service.snapshot(SCOPE, { cursor: "untracked-cursor" });
    await expect(r.service.reconcile(SCOPE, unknown.id, untracked.snapshotId, "continue_from_current", "cursor is not new evidence"))
      .rejects.toMatchObject({ code: "RECONCILIATION_REQUIRED" });
    expect(r.journal.unresolved(SCOPE.profileId)).toHaveLength(1);
  });

  it("cursor reads do not refresh the 120-second age or resurrect expired reconciliation evidence", async () => {
    let now = 0;
    const r = runtime({ now: () => now, execute: async (scope, action, options) => {
      options.beforeDispatch?.({ scope, action }); return { status: "outcome_unknown", dispatched: true };
    } });
    await r.service.actions(SCOPE, "unknown-before-observation", [ACTION]);
    const unknown = r.journal.unresolved(SCOPE.profileId)[0]!;
    const old = await r.service.snapshot(SCOPE);
    now = 119_000;
    r.snapshot.mockResolvedValueOnce(old);
    await r.service.snapshot(SCOPE, { cursor: "old-near-expiry" });
    now = 121_000;
    await expect(r.service.reconcile(SCOPE, unknown.id, old.snapshotId, "continue_from_current", "expired original observation"))
      .rejects.toMatchObject({ code: "RECONCILIATION_REQUIRED" });
    await r.service.snapshot(SCOPE); // Also evicts expired service evidence.
    r.snapshot.mockResolvedValueOnce(old);
    await r.service.snapshot(SCOPE, { cursor: "expired-cursor" });
    await expect(r.service.reconcile(SCOPE, unknown.id, old.snapshotId, "continue_from_current", "evicted original observation"))
      .rejects.toMatchObject({ code: "RECONCILIATION_REQUIRED" });
    expect(r.journal.unresolved(SCOPE.profileId)).toHaveLength(1);
  });

  it("snapshot evidence age starts before collection rather than when the response finishes", async () => {
    let now = 0;
    const r = runtime({ now: () => now, execute: async (scope, action, options) => {
      options.beforeDispatch?.({ scope, action }); return { status: "outcome_unknown", dispatched: true };
    } });
    await r.service.actions(SCOPE, "unknown-before-slow-observation", [ACTION]);
    const unknown = r.journal.unresolved(SCOPE.profileId)[0]!;
    const delayed = await r.snapshot(SCOPE);
    r.snapshot.mockImplementationOnce(async () => { now = 119_000; return delayed; });
    await r.service.snapshot(SCOPE);
    now = 121_000;
    await expect(r.service.reconcile(SCOPE, unknown.id, delayed.snapshotId, "continue_from_current", "slow observation is now expired"))
      .rejects.toMatchObject({ code: "RECONCILIATION_REQUIRED" });
    expect(r.journal.unresolved(SCOPE.profileId)).toHaveLength(1);
  });

  it("application shutdown waits for the real in-flight operation before releasing ownership", async () => {
    const inFlight = deferred<ActionResult>({ status: "outcome_unknown", dispatched: true });
    const r = runtime({
      decide: async (_input, context) => { context.beforeRequest(); return { kind: "action", action: ACTION }; },
      execute: async (scope, action, options) => { options.beforeDispatch?.({ scope, action }); return inFlight.promise; },
    });
    const started = await r.service.run(r.request()) as Record<string, any>;
    await vi.waitFor(() => expect(r.service.locks.isDispatching(SCOPE.profileId)).toBe(true));
    r.service.beginShutdown();
    let drained = false;
    const drain = r.service.drain().then(() => { drained = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(drained).toBe(false);
    expect(r.service.locks.isBusy(SCOPE.profileId)).toBe(true);
    inFlight.resolve({ status: "outcome_unknown", dispatched: true });
    await drain;
    expect(r.journal.get(started.job_id)?.state).toBe("outcome_unknown");
    expect(r.service.locks.isBusy(SCOPE.profileId)).toBe(false);
  });

  it("unknown result after a confirmed first action retains progress and never repeats it", async () => {
    let calls = 0;
    const r = runtime({
      decide: async (_input, context) => { context.beforeRequest(); return { kind: "action", action: ACTION }; },
    });
    r.execute.mockImplementation(async (scope, action, options = {}) => {
      options.beforeDispatch?.({ scope, action }); calls++;
      if (calls === 1) r.setUrl("http://fixture.local/step-two");
      return calls === 1 ? COMPLETED : { status: "outcome_unknown", dispatched: true };
    });
    const started = await r.service.run(r.request()) as Record<string, any>;
    const final = await finalStatus(r, started.job_id);
    expect(final.completed_actions).toHaveLength(1);
    expect(final.unresolved_actions).toHaveLength(1);
    expect(calls).toBe(2);
    expect(final.handoff.automatic_replay_allowed).toBe(false);
  });

  it("dispatch journal failure prevents the actual side effect", async () => {
    let sideEffects = 0;
    const r = runtime({
      decide: async (_input, context) => { context.beforeRequest(); return { kind: "action", action: ACTION }; },
      execute: async (scope, action, options) => { options.beforeDispatch?.({ scope, action }); sideEffects++; return COMPLETED; },
    });
    vi.spyOn(r.journal, "dispatch").mockImplementation(() => { throw new AutomationError("JOURNAL_WRITE_FAILED"); });
    const started = await r.service.run(r.request()) as Record<string, any>;
    const final = await finalStatus(r, started.job_id);
    expect(final.state).toBe("needs_host");
    expect(final.reason).toBe("JOURNAL_WRITE_FAILED");
    expect(sideEffects).toBe(0);
    expect(r.journal.actions(started.job_id)).toHaveLength(0);
  });

  it("ordinary action settlement failure keeps a write barrier around an already performed side effect", async () => {
    let sideEffects = 0;
    const r = runtime({ allowUnsafeCleanup: true, execute: async (scope, action, options) => {
      options.beforeDispatch?.({ scope, action }); sideEffects++; return COMPLETED;
    } });
    vi.spyOn(r.journal, "settle").mockImplementation(() => { throw new AutomationError("JOURNAL_WRITE_FAILED"); });
    await expect(r.service.actions(SCOPE, "settlement-failed", [ACTION])).rejects.toBeDefined();
    const record = r.journal.find(SCOPE.profileId, "settlement-failed")!;
    expect(sideEffects).toBe(1);
    expect(r.journal.actions(record.id)[0]?.state).toBe("dispatching");
    expect(r.service.locks.isBusy(SCOPE.profileId)).toBe(true);
    await expect(r.service.actions(SCOPE, "must-not-dispatch", [ACTION])).rejects.toBeDefined();
    expect(sideEffects).toBe(1);
  });

  it("a Jev job with an unpersisted outcome cannot be reported as a safe drain", async () => {
    const r = runtime({ allowUnsafeCleanup: true,
      decide: async (_input, context) => { context.beforeRequest(); return { kind: "action", action: ACTION }; },
    });
    const settle = vi.spyOn(r.journal, "settle").mockImplementation(() => { throw new AutomationError("JOURNAL_WRITE_FAILED"); });
    const started = await r.service.run(r.request()) as Record<string, any>;
    await vi.waitFor(() => expect(settle).toHaveBeenCalled());
    const drained = await Promise.allSettled([r.service.drain()]);
    expect(drained[0]?.status).toBe("rejected");
    expect(r.service.locks.isBusy(SCOPE.profileId)).toBe(true);
    expect(r.journal.actions(started.job_id)[0]?.state).toBe("dispatching");
    expect(r.execute).toHaveBeenCalledOnce();
  });

  it("AppLifecycle cancels a pending model before waiting for the tracked job", async () => {
    let r!: ReturnType<typeof runtime>;
    const { lifecycle, options } = lifecycleFor(() => r.service, { timeoutMs: 100 });
    r = runtime({ track: work => lifecycle.run(work), decide: async (_input, context) => {
      context.beforeRequest();
      return new Promise<DecisionResult>((_resolve, reject) => context.signal.addEventListener("abort",
        () => reject(new AutomationError("CANCELLED")), { once: true }));
    } });
    const started = await lifecycle.run(() => r.service.run(r.request())) as Record<string, any>;
    await vi.waitFor(() => expect(r.decide).toHaveBeenCalledOnce());
    await lifecycle.requestQuit();
    expect(r.journal.get(started.job_id)?.state).toBe("cancelled");
    expect(r.journal.get(started.job_id)?.reason).toBe("APPLICATION_SHUTDOWN");
    expect(options.beginShutdown).toHaveBeenCalledOnce();
    expect(options.drainServices).toHaveBeenCalledOnce();
    expect(options.closeStore).toHaveBeenCalledOnce();
    expect(options.forceExit).not.toHaveBeenCalled();
    expect(options.reportFailure).not.toHaveBeenCalled();
    expect(r.execute).not.toHaveBeenCalled();
  });

  it("AppLifecycle tracks ordinary callers while the service active map contains only jobs", async () => {
    const inFlight = deferred<ActionResult>(COMPLETED);
    const r = runtime({ execute: async (scope, action, options) => {
      options.beforeDispatch?.({ scope, action }); return inFlight.promise;
    } });
    const { lifecycle, options } = lifecycleFor(() => r.service, { timeoutMs: 1000 });
    const ordinary = lifecycle.run(() => r.service.actions(SCOPE, "ordinary-lifecycle", [ACTION]));
    await vi.waitFor(() => expect(r.service.locks.isDispatching(SCOPE.profileId)).toBe(true));
    const quit = lifecycle.requestQuit();
    await Promise.resolve();
    await Promise.resolve();
    expect(options.beginShutdown).toHaveBeenCalledOnce();
    expect(options.drainServices).not.toHaveBeenCalled();
    expect(options.closeBrowsers).not.toHaveBeenCalled();
    expect(options.closeStore).not.toHaveBeenCalled();
    await expect(lifecycle.run(() => r.service.actions(SCOPE, "late", [ACTION]))).rejects.toThrow("shutting down");
    inFlight.resolve(COMPLETED);
    await ordinary;
    await quit;
    expect(options.drainServices).toHaveBeenCalledOnce();
    expect(options.closeStore).toHaveBeenCalledOnce();
    expect(options.forceExit).not.toHaveBeenCalled();
    expect(r.execute).toHaveBeenCalledOnce();
  });

  it("AppLifecycle offers forced exit instead of disposing an unresolved settlement failure", async () => {
    let r!: ReturnType<typeof runtime>;
    const { lifecycle, options } = lifecycleFor(() => r.service);
    r = runtime({ allowUnsafeCleanup: true, track: work => lifecycle.run(work),
      decide: async (_input, context) => { context.beforeRequest(); return { kind: "action", action: ACTION }; },
    });
    const settle = vi.spyOn(r.journal, "settle").mockImplementation(() => { throw new AutomationError("JOURNAL_WRITE_FAILED"); });
    await lifecycle.run(() => r.service.run(r.request()));
    await vi.waitFor(() => expect(settle).toHaveBeenCalled());
    await lifecycle.requestQuit();
    expect(options.reportFailure).toHaveBeenCalledWith("drain-services");
    expect(options.forceExit).toHaveBeenCalledOnce();
    expect(options.closeBrowsers).not.toHaveBeenCalled();
    expect(options.closeStore).not.toHaveBeenCalled();
    expect(options.finish).not.toHaveBeenCalled();
    expect(r.service.locks.isBusy(SCOPE.profileId)).toBe(true);
  });

  it("a failed cancellation journal write cannot let a late model answer dispatch", async () => {
    const decision = deferred<DecisionResult>({ kind: "handoff", reason: "TEST_CLEANUP" });
    const r = runtime({ decide: async (_input, context) => { context.beforeRequest(); return decision.promise; } });
    const started = await r.service.run(r.request()) as Record<string, any>;
    await vi.waitFor(() => expect(r.decide).toHaveBeenCalledOnce());
    vi.spyOn(r.journal, "cancelling").mockImplementationOnce(() => { throw new AutomationError("JOURNAL_WRITE_FAILED"); });
    try { r.service.cancel(SCOPE.profileId, started.job_id); } catch { /* Storage failure is allowed to be reported. */ }
    decision.resolve({ kind: "action", action: ACTION });
    const final = await finalStatus(r, started.job_id);
    expect(r.execute).not.toHaveBeenCalled();
    expect(final.state).toBe("cancelled");
    expect(final.reason).toBe("CANCELLED");
  });

  it("shutdown signals every waiting job even when the first cancellation record cannot be written", async () => {
    const signals: AbortSignal[] = [];
    const r = runtime({ decide: async (_input, context) => {
      context.beforeRequest(); signals.push(context.signal);
      return new Promise<DecisionResult>((_resolve, reject) => context.signal.addEventListener("abort",
        () => reject(new AutomationError("CANCELLED")), { once: true }));
    } });
    await r.service.run(r.request());
    await r.service.run(r.request({ scope: { ...SCOPE, profileId: "profile-b", tabId: "tab-b" } }));
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    vi.spyOn(r.journal, "cancelling").mockImplementationOnce(() => { throw new AutomationError("JOURNAL_WRITE_FAILED"); });
    try { r.service.beginShutdown(); } catch { /* Storage failure must not suppress another job's abort. */ }
    expect(signals.every(signal => signal.aborted)).toBe(true);
    await r.service.drain();
    expect(r.execute).not.toHaveBeenCalled();
    expect(r.journal.list().map(record => record.state)).toEqual(["cancelled", "cancelled"]);
  });

  it("rules snapshot identity is fixed per job while later jobs receive new rules", async () => {
    const firstAnswer = deferred<DecisionResult>({ kind: "handoff", reason: "TEST_CLEANUP" });
    const r = runtime({ decide: async (_input, context) => { context.beforeRequest(); return firstAnswer.promise; } });
    const first = await r.service.run(r.request()) as Record<string, any>;
    await vi.waitFor(() => expect(r.decide).toHaveBeenCalledOnce());
    const secondRules = composeJevRules(normalizeUserRuleBytes(Buffer.from("新任务使用的偏好")));
    r.prepareDecision.mockImplementation(async () => ({ ...r.session, rulesSnapshotId: secondRules.id,
      decide: async (_input, context) => { context.beforeRequest(); return { kind: "handoff", reason: "MODEL_HANDOFF" }; } }));
    firstAnswer.resolve({ kind: "handoff", reason: "MODEL_HANDOFF" });
    expect((await finalStatus(r, first.job_id)).rules_snapshot_id).toBe(r.rules.id);
    const second = await r.service.run(r.request({ requestId: "request-2" })) as Record<string, any>;
    expect((await finalStatus(r, second.job_id)).rules_snapshot_id).toBe(secondRules.id);
  });

  it("a stale decision that never dispatched can reobserve once and use a fresh decision", async () => {
    let attempts = 0;
    const r = runtime({ decide: async (_input, context) => { context.beforeRequest(); return { kind: "action", action: ACTION }; } });
    r.execute.mockImplementation(async (scope, action, options = {}) => {
      if (++attempts === 1) return { status: "not_dispatched", dispatched: false, code: "STALE_REF" };
      options.beforeDispatch?.({ scope, action }); r.setUrl("http://fixture.local/done"); return COMPLETED;
    });
    const started = await r.service.run(r.request({ expected: { type: "url_path_prefix", value: "/done" } })) as Record<string, any>;
    const final = await finalStatus(r, started.job_id);
    expect(final.state).toBe("succeeded");
    expect(r.decide).toHaveBeenCalledTimes(2);
    expect(r.journal.actions(started.job_id)).toHaveLength(1);
  });

  it("repeated stale decisions stop within a small reobservation limit without any dispatched action", async () => {
    const r = runtime({
      decide: async (_input, context) => { context.beforeRequest(); return { kind: "action", action: ACTION }; },
      execute: async () => ({ status: "not_dispatched", dispatched: false, code: "STALE_REF" }),
    });
    const started = await r.service.run(r.request({ budget: { maxActions: 20, maxSeconds: 60, maxModelCalls: 24 } })) as Record<string, any>;
    const final = await finalStatus(r, started.job_id);
    expect(final.state).toBe("needs_host");
    expect(r.decide.mock.calls.length).toBeGreaterThan(1);
    expect(r.decide.mock.calls.length).toBeLessThanOrEqual(4);
    expect(r.journal.actions(started.job_id)).toHaveLength(0);
  });

  it("a completed side effect on an unchanged page is not repeated on the next identical model suggestion", async () => {
    const r = runtime({ decide: async (_input, context) => { context.beforeRequest(); return { kind: "action", action: ACTION }; } });
    const started = await r.service.run(r.request()) as Record<string, any>;
    const final = await finalStatus(r, started.job_id);
    expect(final.state).toBe("needs_host");
    expect(r.execute).toHaveBeenCalledOnce();
    expect(r.journal.actions(started.job_id)).toHaveLength(1);
  });

  it("fresh snapshot IDs and refs do not disguise repeating the same unchanged target", async () => {
    const r = runtime({ decide: async (input, context) => {
      context.beforeRequest();
      return { kind: "action", action: { op: "click", target: { ref: input.snapshot.elements[0]!.ref, snapshotId: input.snapshot.snapshotId } } };
    } });
    let number = 0;
    r.snapshot.mockImplementation(async given => ({
      pageScope: given, snapshotId: `rotating-snapshot-${++number}`, url: "http://fixture.local/start", title: "Synthetic submission",
      frames: [{ frameId: "same-frame", documentGeneration: "same-document", url: "http://fixture.local/start" }],
      elements: [{ ref: `rotating-ref-${number}`, frameId: "same-frame", role: "button", name: "Add one synthetic record",
        tag: "button", type: "", visible: true, enabled: true, editable: false, readonly: false }], text: "Synthetic submission",
      coverage: { truncated: false, nextCursor: null, unsupported: [], framesFailed: [], returnedElements: 1,
        totalElements: 1, returnedCharacters: 20, returnedBytes: 20 },
    }));
    const started = await r.service.run(r.request()) as Record<string, any>;
    await finalStatus(r, started.job_id);
    expect(r.execute).toHaveBeenCalledOnce();
    expect(r.journal.actions(started.job_id)).toHaveLength(1);
  });

  it("expired detailed results disappear on a read even when no later result was cached", async () => {
    let now = 0;
    const r = runtime({ now: () => now });
    const first = await r.service.actions(SCOPE, "result-ttl", [ACTION]) as Record<string, any>;
    expect(first.actions).toHaveLength(1);
    now = 31 * 60_000;
    const repeated = await r.service.actions(SCOPE, "result-ttl", [ACTION]) as Record<string, any>;
    expect(repeated.job_id).toBe(first.job_id);
    expect(repeated.reason).toBe("RESULT_EXPIRED");
    expect(repeated).not.toHaveProperty("actions");
    expect(r.execute).toHaveBeenCalledOnce();
  });

  it("changing unrelated clock text and title cannot authorize another completed target click", async () => {
    const r = runtime({ decide: async (input, context) => {
      context.beforeRequest();
      return { kind: "action", action: { op: "click", target: { ref: input.snapshot.elements[0]!.ref, snapshotId: input.snapshot.snapshotId } } };
    } });
    let tick = 0;
    r.snapshot.mockImplementation(async given => ({
      pageScope: given, snapshotId: `clock-snapshot-${++tick}`, url: "http://fixture.local/start", title: `Clock ${tick}`,
      frames: [{ frameId: "same-frame", documentGeneration: "same-document", url: "http://fixture.local/start" }],
      elements: [{ ref: `clock-ref-${tick}`, frameId: "same-frame", role: "button", name: "Add one synthetic record",
        tag: "button", type: "", visible: true, enabled: true, editable: false, readonly: false }], text: `Unrelated clock: ${tick}`,
      coverage: { truncated: false, nextCursor: null, unsupported: [], framesFailed: [], returnedElements: 1,
        totalElements: 1, returnedCharacters: 20, returnedBytes: 20 },
    }));
    const started = await r.service.run(r.request()) as Record<string, any>;
    const final = await finalStatus(r, started.job_id);
    expect(final).toMatchObject({ state: "needs_host", reason: "NO_PROGRESS" });
    expect(r.snapshot).toHaveBeenCalledTimes(2);
    expect(r.execute).toHaveBeenCalledOnce();
    expect(r.journal.actions(started.job_id)).toHaveLength(1);
  });
});
