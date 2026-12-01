import { createHash, randomUUID } from "node:crypto";
import { ProfileWriteLocks } from "../../../../../packages/browser-automation/src/control/ProfileWriteLocks";
import type { ActionResult, AutomationPageProvider, BrowserAction, ExecutionOptions, NavigationTimingTelemetry, PageScope, PageSnapshot, PlaywrightExecutor, SnapshotOptions } from "@multizen/browser-automation/execution";
import type { DecisionInput, DecisionResult, JevDecisionContext, JevDecisionEvidence, TaskValue } from "@multizen/browser-automation/jev";
import { AutomationError, type ActionRecord, AutomationJournal, type OperationRecord, type OperationState } from "./AutomationJournal";
import type { AutomationReportStore } from "./AutomationReportStore";
import type { ReportPhase, ReportSpanLinks } from "./AutomationReportTypes";

export interface AutomationTaskContext { taskId: string; caseAttemptId?: string }

export interface AutomationDecisionSession {
  revision: string;
  rulesSnapshotId: string;
  signal: AbortSignal;
  assertCurrent(): void;
  decide(input: DecisionInput, context: Pick<JevDecisionContext, "signal" | "deadline" | "beforeRequest" | "onUsage" | "onRequest" | "onDecisionEvidence">): Promise<DecisionResult>;
}
export interface AutomationPolicyState {
  effectiveMode: "standard" | "jev";
  reason?: string;
  availability?: string;
}
export interface ExpectedCondition {
  all?: ExpectedCondition[];
  any?: ExpectedCondition[];
  type?: "url_path_prefix" | "visible" | "text_equals" | "value_equals" | "checked" | "count";
  target?: Record<string, unknown>;
  value?: string | number | boolean;
  value_key?: string;
}
export interface RunRequest {
  scope: PageScope;
  requestId: string;
  goal: string;
  values: Record<string, TaskValue>;
  expected?: ExpectedCondition;
  mode: "profile" | "standard";
  budget: { maxActions: number; maxSeconds: number; maxModelCalls: number };
  taskContext?: AutomationTaskContext;
}
interface ActiveJob {
  record: OperationRecord;
  request: RunRequest;
  controller: AbortController;
  done: Promise<void>;
  release: () => void;
  leaseUntil: number;
  deadline: number;
  phase: string;
  stopReason?: string;
  modelCalls: number;
  modelInputTokens?: number;
  modelOutputTokens?: number;
  actionAttempts: number;
  rulesSnapshotId?: string;
  effectiveMode: "standard" | "jev";
}
type ExecutorPort = Pick<PlaywrightExecutor, "snapshot" | "execute" | "assert"> & {
  snapshots?: Pick<PlaywrightExecutor["snapshots"], "assertSnapshotCurrent" | "frameById">;
  navigationTiming?: PlaywrightExecutor["navigationTiming"];
};
export interface AutomationServiceOptions {
  pages: AutomationPageProvider;
  executor: ExecutorPort;
  journal: AutomationJournal;
  reports?: AutomationReportStore;
  policy(profileId: string, mode: "profile" | "standard"): AutomationPolicyState;
  prepareDecision(profileId: string): Promise<AutomationDecisionSession>;
  track<T>(work: () => Promise<T>): Promise<T>;
  now?: () => number;
  leaseMs?: number;
  changed?(): void;
}

/** One instance per desktop host, shared by every ephemeral HTTP MCP server. */
export class AutomationService {
  readonly locks = new ProfileWriteLocks();
  private readonly active = new Map<string, ActiveJob>();
  private readonly resultCache = new Map<string, { at: number; value: unknown }>();
  private readonly snapshots = new Map<string, { scope: PageScope; at: number; unresolvedIds: string[] }>();
  private readonly reportedNavigations = new Set<string>();
  private readonly stoppingProfiles = new Set<string>();
  private closing = false;
  constructor(private readonly options: AutomationServiceOptions) {}
  private now(): number { return (this.options.now ?? Date.now)(); }
  private leaseMs(): number { return this.options.leaseMs ?? 30_000; }
  private notify(): void { try { this.options.changed?.(); } catch { /* observers cannot alter execution */ } }
  /** Analytics must never turn a completed page action into a retry. */
  private report<T>(operationId: string, work: (reports: AutomationReportStore) => T): T | undefined {
    if (!this.options.reports) return;
    try { return work(this.options.reports); }
    catch { try { this.options.reports.markIncomplete(operationId, "RECORDING_FAILED"); } catch { /* queried legacy data remains explicitly incomplete */ } }
  }
  private syncReport(record: OperationRecord, context?: AutomationTaskContext): void {
    this.report(record.id, reports => reports.syncOperation(record, context ? { task_id: context.taskId } : undefined));
  }
  private checkTask(profileId: string, context?: AutomationTaskContext): void {
    if (context && !this.options.reports) throw new AutomationError("REPORTS_UNAVAILABLE");
    this.options.reports?.assertTaskContext(profileId, context ? { task_id: context.taskId } : undefined);
  }
  private span(operationId: string | undefined, phase: ReportPhase, links?: ReportSpanLinks) {
    const span = operationId ? this.report(operationId, reports => reports.startSpan(operationId, phase, links)) : undefined;
    return (status: "succeeded" | "failed" | "cancelled" | "unknown" = "succeeded") => {
      if (span && operationId) this.report(operationId, () => span.end(status));
    };
  }
  private executionTelemetry(operationId: string, decisionId?: string): Pick<ExecutionOptions, "collectNavigationTiming" | "onTelemetry"> {
    if (!this.options.reports) return {};
    return { collectNavigationTiming: true, onTelemetry: event => this.recordNavigation(operationId, event.navigation, decisionId) };
  }
  private recordNavigation(operationId: string, navigation: NavigationTimingTelemetry, decisionId?: string): void {
    if (navigation.availability !== "available" || navigation.timeOriginMs === null || navigation.startTimeMs === null || !navigation.navigationId) return;
    const operation = this.options.journal.get(operationId);
    const startedAt = navigation.timeOriginMs + navigation.startTimeMs;
    // A DOM action may observe a document loaded before this operation. That
    // navigation is context, not a new page-load cost attributable to this task.
    if (!operation || startedAt < operation.createdAt) return;
    const id = createHash("sha256").update(`${operation.scope.profileId}:${operation.scope.tabId}:${navigation.navigationId}`).digest("hex");
    const identity = `${operationId}:${id}`;
    if (this.reportedNavigations.has(identity)) return;
    if (navigation.loadMs !== null) {
      this.reportedNavigations.add(identity);
      if (this.reportedNavigations.size > 10_000) this.reportedNavigations.delete(this.reportedNavigations.values().next().value!);
    }
    this.report(operationId, reports => reports.recordSpan(operationId, {
      id: `navigation_${id}`, phase: "page_load", startedAt, startedMonoMs: navigation.startTimeMs!,
      durationMs: navigation.loadMs, clockDomain: `browser:${id}`, source: "browser_performance",
      status: navigation.loadMs === null ? "running" : "succeeded", decisionId,
      navigation: { domContentLoadedMs: navigation.domContentLoadedMs, loadMs: navigation.loadMs,
        responseMs: navigation.responseMs, timeOriginMs: navigation.timeOriginMs, startTimeMs: navigation.startTimeMs,
        navigationId: navigation.navigationId, availability: navigation.availability, reason: navigation.reason },
    }));
  }
  private async verifyReported(operationId: string, scope: PageScope, expected: ExpectedCondition,
    values: Record<string, TaskValue>, decisionId?: string): Promise<boolean> {
    const finish = this.span(operationId, "verification", { decisionId });
    try {
      const verified = await this.verify(scope, expected, values);
      finish();
      this.report(operationId, reports => reports.recordVerification(operationId, {
        status: verified ? "passed" : "failed", source: "executor_assertion", decisionId,
      }));
      return verified;
    } catch (error) {
      finish("failed");
      this.report(operationId, reports => reports.recordVerification(operationId, {
        status: "unknown", source: "executor_assertion", decisionId, code: codeOf(error),
      }));
      throw error;
    }
  }
  profileRuntime(profileId: string) {
    const job = [...this.active.values()].find(j => j.request.scope.profileId === profileId);
    return { busy: this.locks.isBusy(profileId), jobState: job ? (job.controller.signal.aborted ? "cancelling" as const : "running" as const) : undefined,
      phase: job?.phase, unresolvedActions: this.options.journal.unresolved(profileId).length };
  }

  async scope(profileId: string, tabId?: string, supplied?: PageScope): Promise<PageScope> {
    if (this.closing || this.stoppingProfiles.has(profileId)) throw new AutomationError("ENVIRONMENT_CLOSING");
    const pages = await this.options.pages.listPages(profileId);
    const selected = tabId ? pages.find(p => p.scope.tabId === tabId) : pages.length === 1 ? pages[0] : undefined;
    if (!selected) throw new AutomationError(pages.length ? (tabId ? "TAB_NOT_FOUND" : "TAB_REQUIRED") : "TAB_NOT_FOUND");
    if (supplied && JSON.stringify(selected.scope) !== JSON.stringify(supplied)) {
      if (Object.keys(selected.scope).some(k => selected.scope[k as keyof PageScope] !== supplied[k as keyof PageScope])) throw new AutomationError("ENVIRONMENT_CHANGED");
    }
    return selected.scope;
  }
  async snapshot(scope: PageScope, options: SnapshotOptions = {}, taskContext?: AutomationTaskContext, operationId?: string): Promise<PageSnapshot & { report_ref?: unknown }> {
    if (this.locks.isDispatching(scope.profileId)) throw new AutomationError("ACTION_IN_FLIGHT");
    this.checkTask(scope.profileId, taskContext);
    // Read-only observations live in analytics, never consume durable write
    // journal capacity or acquire a browser writer lock.
    const observation: OperationRecord | undefined = !operationId && this.options.reports ? {
      id: randomUUID(), requestId: randomUUID(), scope, tool: "browser_snapshot", state: "running",
      sequence: 0, createdAt: this.now(), updatedAt: this.now(),
    } : undefined;
    if (observation) this.syncReport(observation, taskContext);
    const reportOperationId = operationId ?? observation?.id;
    const finishSpan = this.span(reportOperationId, "observation");
    const observedAt = this.now();
    const unresolvedIds = this.options.journal.unresolved(scope.profileId).map(action => action.id);
    let snapshot: PageSnapshot;
    try {
      snapshot = await this.options.executor.snapshot(scope, options);
      finishSpan();
      if (observation) this.syncReport({ ...observation, state: "succeeded", updatedAt: this.now() });
    } catch (error) {
      finishSpan("failed");
      if (observation) this.syncReport({ ...observation, state: "failed", reason: codeOf(error), updatedAt: this.now() });
      throw error;
    }
    // Cursor pages expose the original observation; reading them again is not
    // new evidence after an unknown action, even if its metadata was evicted.
    if (!options.cursor && !this.snapshots.has(snapshot.snapshotId))
      this.snapshots.set(snapshot.snapshotId, { scope: snapshot.pageScope, at: observedAt, unresolvedIds });
    for (const [id, record] of this.snapshots) if (this.now() - record.at > 120_000) this.snapshots.delete(id);
    return observation ? { ...snapshot, report_ref: this.report(observation.id, reports => reports.reportRef(observation.id)) } : snapshot;
  }
  status(profileId: string): AutomationPolicyState & { pagesRunning?: boolean; busy: boolean; unresolvedActions: ActionRecord[] } {
    return { ...this.options.policy(profileId, "profile"), busy: this.locks.isBusy(profileId), unresolvedActions: this.options.journal.unresolved(profileId) };
  }
  private writable(profileId: string): void {
    if (this.closing || this.stoppingProfiles.has(profileId)) throw new AutomationError("ENVIRONMENT_CLOSING");
    if (this.options.journal.unresolved(profileId).length) throw new AutomationError("ACTION_OUTCOME_UNKNOWN");
  }
  private remember(id: string, value: unknown): void {
    this.resultCache.set(id, { at: this.now(), value });
    for (const [key, row] of this.resultCache) if (this.now() - row.at > 30 * 60_000) this.resultCache.delete(key);
  }
  private repeated(record: OperationRecord): unknown {
    return this.cachedResult(record) ?? { ...this.describe(record), reason: ["running", "cancelling"].includes(record.state) ? "IN_PROGRESS"
      : record.scope.serviceGeneration !== this.options.journal.serviceGeneration || record.state === "outcome_unknown" ? record.reason : "RESULT_EXPIRED" };
  }
  private cachedResult(record: OperationRecord, afterSequence = 0): unknown {
    const entry = this.resultCache.get(record.id);
    if (entry && this.now() - entry.at > 30 * 60_000) { this.resultCache.delete(record.id); return undefined; }
    const cached = entry?.value;
    if (!cached || typeof cached !== "object" || !("job_id" in cached)) return cached;
    const fresh = this.describe(record, afterSequence);
    return { ...cached, state: fresh.state, reason: fresh.reason, sequence: fresh.sequence,
      completed_actions: fresh.completed_actions, unresolved_actions: fresh.unresolved_actions };
  }

  async actions(scope: PageScope, requestId: string, actions: BrowserAction[], tool = "browser_batch", taskContext?: AutomationTaskContext): Promise<unknown> {
    if (!actions.length || actions.length > 20) throw new AutomationError("INVALID_INPUT");
    const body = taskContext ? { actions, taskContext } : actions;
    const old = this.options.journal.find(scope.profileId, requestId);
    if (old) return this.repeated(this.options.journal.accept(scope, requestId, tool, body).record);
    this.checkTask(scope.profileId, taskContext);
    this.writable(scope.profileId);
    const lease = this.locks.acquire(scope.profileId, requestId);
    let record: OperationRecord | undefined;
    try {
      record = this.options.journal.accept(scope, requestId, tool, body).record;
      this.syncReport(record, taskContext);
      const outcomes: ActionResult[] = [];
      for (const action of actions) {
        let dispatch: ActionRecord | undefined;
        const finishSpan = this.span(record.id, "browser_execute");
        let result: ActionResult;
        try { result = await this.options.executor.execute(scope, action, { timeoutMs: 5000, ...this.executionTelemetry(record.id), beforeDispatch: info => {
          this.writable(scope.profileId);
          dispatch = this.options.journal.dispatch(record!.id, action.op, { executionMode: "standard", frameId: info.frameId, snapshotId: info.snapshotId, ref: info.ref });
          lease.dispatching(true);
        } }); } catch (error) { finishSpan("failed"); throw error; }
        finishSpan(result.status === "completed" ? "succeeded" : result.status === "outcome_unknown" ? "unknown" : "failed");
        if (dispatch) this.options.journal.settle(dispatch.id, result.status === "completed" ? "completed" : "outcome_unknown", result.code);
        lease.dispatching(false);
        if (result.assertion) this.report(record.id, reports => reports.recordVerification(record!.id, {
          status: result.assertion!.passed ? "passed" : "failed", source: "executor_assertion", actionId: dispatch?.id,
        }));
        outcomes.push(result);
        if (result.status !== "completed" || result.assertion?.passed === false) break;
      }
      const last = outcomes.at(-1)!;
      const state = last.status === "outcome_unknown" ? "outcome_unknown" : last.status === "completed" && last.assertion?.passed !== false ? "succeeded" : "needs_host";
      const finished = this.options.journal.finish(record.id, state, last.code);
      this.options.journal.metrics(record.id, { executionMode: "standard", jevCalls: 0, elapsedMs: this.now() - record.createdAt });
      const result = { ...this.describe(finished), actions: outcomes, completed: outcomes.filter(a => a.status === "completed").length, unattempted: actions.length - outcomes.length };
      this.remember(record.id, result);
      return result;
    } catch (error) {
      if (record && !this.options.journal.actions(record.id).some(a => a.state === "dispatching")) this.options.journal.finish(record.id, "failed", codeOf(error));
      throw error;
    } finally {
      if (record) this.syncReport(this.options.journal.get(record.id) ?? record);
      if (!this.locks.isDispatching(scope.profileId)) lease.release(); this.notify();
    }
  }

  /** Arbitrary legacy writes share the same lock and durable dispatch boundary. */
  async legacy<T>(scope: PageScope, requestId: string | undefined, tool: string, args: unknown, execute: () => Promise<T>, taskContext?: AutomationTaskContext): Promise<T | unknown> {
    const id = requestId ?? randomUUID();
    const old = this.options.journal.find(scope.profileId, id);
    if (old) return this.repeated(this.options.journal.accept(scope, id, tool, args).record);
    this.checkTask(scope.profileId, taskContext);
    this.writable(scope.profileId);
    const lease = this.locks.acquire(scope.profileId, id);
    let dispatch: ActionRecord | undefined;
    let record: OperationRecord | undefined;
    let finishSpan: ReturnType<AutomationService["span"]> | undefined;
    try {
      record = this.options.journal.accept(scope, id, tool, args).record;
      this.syncReport(record, taskContext);
      finishSpan = this.span(record.id, "legacy_execute");
      dispatch = this.options.journal.dispatch(record.id, tool, { executionMode: "standard" });
      lease.dispatching(true);
      const value = await execute();
      finishSpan(); finishSpan = undefined;
      this.options.journal.settle(dispatch.id, "completed");
      lease.dispatching(false);
      if (this.options.reports && tool === "navigate" && this.options.executor.navigationTiming) {
        try { this.recordNavigation(record.id, await this.options.executor.navigationTiming(scope)); } catch { /* optional diagnostics never change action outcome */ }
      }
      this.options.journal.finish(record.id, "succeeded");
      const response = this.options.reports && value && typeof value === "object" && !Array.isArray(value)
        ? { ...value, report_ref: this.report(record.id, reports => reports.reportRef(record!.id)) } : value;
      this.remember(record.id, response);
      return response;
    } catch {
      finishSpan?.("unknown"); finishSpan = undefined;
      if (dispatch && record) {
        this.options.journal.settle(dispatch.id, "outcome_unknown", "LEGACY_ACTION_FAILED");
        lease.dispatching(false);
        const result = this.describe(this.options.journal.finish(record.id, "outcome_unknown"));
        this.remember(record.id, result); return result;
      }
      throw new AutomationError("ACTION_FAILED");
    } finally {
      if (record) this.syncReport(this.options.journal.get(record.id) ?? record);
      if (!this.locks.isDispatching(scope.profileId)) lease.release(); this.notify();
    }
  }

  async run(request: RunRequest): Promise<unknown> {
    const prior = this.options.journal.find(request.scope.profileId, request.requestId);
    if (prior) {
      const repeat = this.options.journal.accept(request.scope, request.requestId, "browser_run", request).record;
      const job = this.active.get(repeat.id); if (job && !job.controller.signal.aborted) job.leaseUntil = this.now() + this.leaseMs();
      return this.repeated(repeat);
    }
    this.checkTask(request.scope.profileId, request.taskContext);
    this.writable(request.scope.profileId);
    const policy = this.options.policy(request.scope.profileId, request.mode);
    if (policy.effectiveMode === "jev" && [...this.active.values()].filter(j => j.effectiveMode === "jev").length >= 2) throw new AutomationError("AUTOMATION_CAPACITY");
    const lock = this.locks.acquire(request.scope.profileId, request.requestId);
    let record: OperationRecord;
    try { record = this.options.journal.accept(request.scope, request.requestId, "browser_run", request).record; }
    catch (error) { lock.release(); throw error; }
    this.syncReport(record, request.taskContext);
    if (policy.effectiveMode !== "jev") {
      lock.release();
      const finished = this.options.journal.finish(record.id, "needs_host", policy.reason);
      let snapshot: PageSnapshot | undefined;
      try { snapshot = await this.snapshot(request.scope, {}, undefined, record.id); } catch { /* snapshot availability is explicit */ }
      this.options.journal.metrics(record.id, { executionMode: "standard", jevCalls: 0, elapsedMs: this.now() - record.createdAt });
      this.syncReport(this.options.journal.get(record.id)!);
      const result = { ...this.describe(finished), effective_mode: "standard", snapshot,
        handoff: { snapshot_available: !!snapshot, next: "continue_with_standard_tools", automatic_replay_allowed: false } };
      this.remember(record.id, result); return result;
    }
    const job: ActiveJob = { record, request, controller: new AbortController(), done: Promise.resolve(), release: lock.release,
      leaseUntil: this.now() + this.leaseMs(), deadline: this.now() + request.budget.maxSeconds * 1000,
      phase: "observing", modelCalls: 0, actionAttempts: 0, effectiveMode: "jev" };
    this.active.set(record.id, job);
    this.notify();
    job.done = this.options.track(() => this.work(job, lock)).catch(() => {
      // Preserve a dispatching record and ownership if persistence or settlement
      // failed. On restart the journal turns it into an explicit unknown outcome.
      if (!this.locks.isDispatching(request.scope.profileId)) {
        const finished = this.options.journal.finish(record.id, "failed", "INTERNAL_ERROR");
        this.syncReport(finished); lock.release(); this.active.delete(record.id);
      }
    });
    return this.describe(record);
  }
  private check(job: ActiveJob, decision?: AutomationDecisionSession): void {
    if (job.controller.signal.aborted) throw new AutomationError(job.stopReason ?? "CANCELLED");
    if (this.now() >= job.deadline) { this.stop(job, "BUDGET_EXCEEDED"); throw new AutomationError("BUDGET_EXCEEDED"); }
    if (this.now() >= job.leaseUntil) { this.stop(job, "LEASE_EXPIRED"); throw new AutomationError("LEASE_EXPIRED"); }
    this.writable(job.request.scope.profileId); decision?.assertCurrent();
  }
  private async work(job: ActiveJob, lock: ReturnType<ProfileWriteLocks["acquire"]>): Promise<void> {
    const timer = setInterval(() => {
      if (this.now() >= job.deadline) this.stop(job, "BUDGET_EXCEEDED");
      else if (this.now() >= job.leaseUntil) this.stop(job, "LEASE_EXPIRED");
    }, Math.min(1000, this.leaseMs()));
    let state: Exclude<OperationState, "running" | "cancelling"> = "needs_host";
    let reason = "BUDGET_EXCEEDED";
    let dispatch: ActionRecord | undefined;
    let staleObservations = 0;
    const completedDecisions = new Set<string>();
    try {
      this.check(job);
      const decision = await this.options.prepareDecision(job.request.scope.profileId);
      job.rulesSnapshotId = decision.rulesSnapshotId;
      const revoke = () => this.stop(job, "POLICY_CHANGED");
      decision.signal.addEventListener("abort", revoke, { once: true });
      try {
        for (;;) {
          this.check(job, decision);
          job.phase = "observing";
          const snapshot = await this.observeForDecision(job);
          const alreadyDone = job.request.expected && await this.verifyReported(job.record.id, job.request.scope, job.request.expected, job.request.values);
          this.check(job, decision);
          if (alreadyDone) { state = "succeeded"; reason = "VERIFIED"; break; }
          this.check(job, decision);
          job.phase = "deciding";
          const decisionId = randomUUID();
          const decisionAt = this.now();
          const requestIds: string[] = [];
          const evidence: JevDecisionEvidence[] = [];
          let actualModel: string | undefined;
          const finishDecision = this.span(job.record.id, "model_decision", { decisionId });
          let result: DecisionResult;
          try { result = await decision.decide({ goal: job.request.goal, values: job.request.values, snapshot,
            ...(job.request.expected ? { expectedVerified: false as const } : {}),
            history: this.options.journal.actions(job.record.id).map(a => ({ op: a.op, status: a.state })) }, {
            signal: job.controller.signal, deadline: job.deadline, beforeRequest: () => {
              this.check(job, decision);
              if (job.modelCalls >= job.request.budget.maxModelCalls) throw new AutomationError("BUDGET_EXCEEDED");
              job.modelCalls++;
            },
            onUsage: usage => {
              if (usage.inputTokens !== undefined) job.modelInputTokens = (job.modelInputTokens ?? 0) + usage.inputTokens;
              if (usage.outputTokens !== undefined) job.modelOutputTokens = (job.modelOutputTokens ?? 0) + usage.outputTokens;
            },
            onRequest: event => {
              if (!requestIds.includes(event.requestId)) requestIds.push(event.requestId);
              actualModel = event.actualModel ?? actualModel;
              this.report(job.record.id, reports => reports.recordRequest(job.record.id, {
                requestId: event.requestId, decisionId, attemptIndex: event.attemptIndex, at: event.startedAt,
                durationMs: event.durationMs ?? undefined, status: event.status,
                startedMonoMs: event.startedMonoMs, clockDomain: `${this.options.journal.serviceGeneration}:node_performance`,
                inputTokens: event.usage?.inputTokens ?? undefined, outputTokens: event.usage?.outputTokens ?? undefined,
                model: event.actualModel ?? event.requestedModel, code: event.errorCode ?? undefined,
                requestedModel: event.requestedModel, actualModel: event.actualModel, httpStatus: event.httpStatus,
              }));
            },
            onDecisionEvidence: item => { if (evidence.length < 32) evidence.push(item); },
          }); } catch (error) {
            finishDecision(job.controller.signal.aborted ? "cancelled" : "failed");
            this.report(job.record.id, reports => reports.recordDecision(job.record.id, { decisionId, at: decisionAt,
              kind: "needs_host", rulesSnapshotId: job.rulesSnapshotId, snapshotId: snapshot.snapshotId,
              model: actualModel, requestIds, evidence, code: codeOf(error) }));
            throw error;
          }
          finishDecision();
          const selected = result.kind === "action" && "target" in result.action ? result.action.target : undefined;
          this.report(job.record.id, reports => reports.recordDecision(job.record.id, { decisionId, at: decisionAt,
            kind: result.kind === "handoff" ? "needs_host" : result.kind,
            actionOp: result.kind === "action" ? result.action.op : undefined,
            ref: selected && "ref" in selected ? selected.ref : undefined,
            snapshotId: snapshot.snapshotId, rulesSnapshotId: job.rulesSnapshotId, model: actualModel,
            requestIds, evidence, code: result.kind === "handoff" ? result.reason : undefined }));
          this.check(job, decision);
          if (result.kind === "handoff") { reason = result.reason; break; }
          if (result.kind === "done") {
            job.phase = "verifying";
            const verified = job.request.expected && await this.verifyReported(job.record.id, job.request.scope, job.request.expected, job.request.values, decisionId);
            this.check(job, decision);
            if (verified) { state = "succeeded"; reason = "VERIFIED"; }
            else reason = "VERIFICATION_REQUIRED";
            break;
          }
          if (job.actionAttempts >= job.request.budget.maxActions) break;
          const decisionKey = decisionFingerprint(snapshot, result.action);
          if (completedDecisions.has(decisionKey)) { reason = "NO_PROGRESS"; break; }
          job.actionAttempts++; job.phase = "dispatching";
          dispatch = undefined;
          const finishExecution = this.span(job.record.id, "browser_execute", { decisionId });
          let outcome: ActionResult;
          try { outcome = await this.options.executor.execute(job.request.scope, result.action, {
            ...this.executionTelemetry(job.record.id, decisionId),
            signal: job.controller.signal, timeoutMs: Math.max(1, Math.min(5000, job.deadline - this.now())), beforeDispatch: info => {
              this.check(job, decision);
              dispatch = this.options.journal.dispatch(job.record.id, result.action.op, { executionMode: "jev", frameId: info.frameId, snapshotId: info.snapshotId, ref: info.ref, decisionId });
              lock.dispatching(true);
            },
          }); } catch (error) { finishExecution(dispatch ? "unknown" : job.controller.signal.aborted ? "cancelled" : "failed"); throw error; }
          finishExecution(outcome.status === "completed" ? "succeeded" : outcome.status === "outcome_unknown" ? "unknown" : "failed");
          job.phase = "settling";
          const sent = dispatch as ActionRecord | undefined;
          if (sent) {
            this.options.journal.settle(sent.id, outcome.status === "completed" ? "completed" : "outcome_unknown", outcome.code);
            lock.dispatching(false); dispatch = undefined;
          }
          if (outcome.assertion) this.report(job.record.id, reports => reports.recordVerification(job.record.id, {
            status: outcome.assertion!.passed ? "passed" : "failed", source: "executor_assertion", actionId: sent?.id, decisionId,
          }));
          if (outcome.status === "outcome_unknown") { state = "outcome_unknown"; reason = "ACTION_OUTCOME_UNKNOWN"; break; }
          if (outcome.status === "not_dispatched" && ["STALE_REF", "STALE_CURSOR", "TARGET_CHANGED"].includes(outcome.code ?? "") && !outcome.dispatched && !sent) {
            if (++staleObservations <= 2) continue;
            reason = "STALE_PAGE"; break;
          }
          if (outcome.status !== "completed" || outcome.assertion?.passed === false) { reason = outcome.code ?? "ACTION_NOT_DISPATCHED"; break; }
          staleObservations = 0;
          completedDecisions.add(decisionKey);
        }
      } finally { decision.signal.removeEventListener("abort", revoke); }
    } catch (error) {
      reason = job.stopReason ?? codeOf(error);
      state = ["CANCELLED", "LEASE_EXPIRED", "APPLICATION_SHUTDOWN", "ENVIRONMENT_CLOSING"].includes(reason) ? "cancelled" : "needs_host";
      if (dispatch) {
        this.options.journal.settle(dispatch.id, "outcome_unknown", "ACTION_OUTCOME_UNKNOWN");
        lock.dispatching(false); state = "outcome_unknown";
      }
    } finally {
      clearInterval(timer);
      const finished = this.options.journal.finish(job.record.id, state, reason);
      this.options.journal.metrics(job.record.id, { executionMode: "jev", jevCalls: job.modelCalls, rulesSnapshotId: job.rulesSnapshotId, elapsedMs: this.now() - job.record.createdAt,
        modelInputTokens: job.modelInputTokens, modelOutputTokens: job.modelOutputTokens });
      this.syncReport(this.options.journal.get(job.record.id)!);
      lock.release(); this.active.delete(job.record.id);
      this.notify();
      this.remember(job.record.id, { ...this.describe(finished), effective_mode: state === "succeeded" ? "jev" : "standard",
        jev_calls: job.modelCalls, rules_snapshot_id: job.rulesSnapshotId,
        handoff: { snapshot_available: false, next: finished.state === "outcome_unknown" ? "observe_and_reconcile" : "continue_with_standard_tools", automatic_replay_allowed: false } });
      // Drop plaintext task input when the loop settles.
      job.request = { ...job.request, goal: "", values: {} };
    }
  }

  private stop(job: ActiveJob, reason: string): void {
    if (job.controller.signal.aborted) return;
    job.stopReason = reason; job.phase = "settling";
    job.controller.abort();
    // Revocation is an in-memory admission boundary even if storage is failing.
    // A failed cancellation marker must never suppress aborting other jobs.
    try { this.options.journal.cancelling(job.record.id, reason); } catch { /* final settlement still records or preserves the pending record */ }
    this.notify();
  }
  private async observeForDecision(job: ActiveJob): Promise<PageSnapshot> {
    const combined = await this.snapshot(job.request.scope, { maxElements: 1000, maxChars: 64000 }, undefined, job.record.id);
    let cursor = combined.coverage.nextCursor;
    const cursors = new Set<string>();
    let pages = 1;
    while (cursor && combined.elements.length < 5000 && pages < 30) {
      this.check(job);
      if (cursors.has(cursor)) break;
      cursors.add(cursor);
      const next = await this.snapshot(job.request.scope, { cursor, maxElements: 1000, maxChars: 64000 }, undefined, job.record.id);
      if (next.snapshotId !== combined.snapshotId) throw new AutomationError("STALE_PAGE");
      combined.elements.push(...next.elements);
      if (next.text.length > combined.text.length) combined.text = next.text;
      cursor = next.coverage.nextCursor; pages++;
    }
    combined.coverage = { ...combined.coverage, returnedElements: combined.elements.length, nextCursor: cursor,
      truncated: !!cursor || combined.elements.length < combined.coverage.totalElements || combined.coverage.framesFailed.length > 0 };
    return combined;
  }
  cancelProfile(profileId: string, reason = "POLICY_CHANGED"): void {
    for (const job of this.active.values()) if (job.request.scope.profileId === profileId) this.stop(job, reason);
  }
  cancelAll(reason = "POLICY_CHANGED"): void { for (const job of this.active.values()) this.stop(job, reason); }
  cancel(profileId: string, jobId: string): unknown {
    const record = this.options.journal.get(jobId);
    if (!record || record.scope.profileId !== profileId) throw new AutomationError("JOB_NOT_FOUND");
    const job = this.active.get(jobId); if (job) this.stop(job, "CANCELLED");
    return this.describe(this.options.journal.get(jobId)!);
  }
  async jobStatus(profileId: string, query: { jobId?: string; requestId?: string; waitMs?: number; afterSequence?: number }): Promise<unknown> {
    const record = query.jobId ? this.options.journal.get(query.jobId) : query.requestId ? this.options.journal.find(profileId, query.requestId) : undefined;
    if (!record || record.scope.profileId !== profileId || (query.requestId && query.requestId !== record.requestId)) throw new AutomationError("JOB_NOT_FOUND");
    const job = this.active.get(record.id);
    if (job && !job.controller.signal.aborted) job.leaseUntil = this.now() + this.leaseMs();
    const wait = Math.max(0, Math.min(query.waitMs ?? 0, 10000));
    if (job && wait) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([job.done, new Promise<void>(resolve => { timer = setTimeout(resolve, wait); })]).finally(() => clearTimeout(timer));
      if (this.active.has(record.id) && !job.controller.signal.aborted) job.leaseUntil = this.now() + this.leaseMs();
    }
    const latest = this.options.journal.get(record.id)!;
    return this.cachedResult(latest, query.afterSequence) ?? this.describe(latest, query.afterSequence);
  }
  private describe(record: OperationRecord, afterSequence = 0): Record<string, unknown> {
    const actions = this.options.journal.actions(record.id);
    const job = this.active.get(record.id);
    return { protocol_version: 1, accepted: true, operation_id: record.id, job_id: record.id, request_id: record.requestId, state: record.state,
      ...(this.options.reports ? { report_ref: this.report(record.id, reports => reports.reportRef(record.id)) } : {}),
      reason: record.reason, page_scope: record.scope, sequence: record.sequence,
      completed_actions: actions.filter(a => a.state === "completed" && a.sequence > afterSequence),
      unresolved_actions: actions.filter(a => a.state === "outcome_unknown" && !a.reconciliation),
      phase: job?.phase, jev_calls: job?.modelCalls ?? record.metrics?.jevCalls ?? 0,
      effective_mode: job?.effectiveMode ?? (record.state === "succeeded" ? record.metrics?.executionMode ?? "standard" : "standard"),
      execution_mode: record.metrics?.executionMode ?? job?.effectiveMode ?? "standard",
      rules_snapshot_id: job?.rulesSnapshotId ?? record.metrics?.rulesSnapshotId, elapsed_ms: record.metrics?.elapsedMs,
      model_input_tokens: job?.modelInputTokens ?? record.metrics?.modelInputTokens,
      model_output_tokens: job?.modelOutputTokens ?? record.metrics?.modelOutputTokens };
  }
  list(): unknown[] { return this.options.journal.list().map(record => this.describe(record)); }
  async reconcile(scope: PageScope, actionId: string, snapshotId: string, conclusion: NonNullable<ActionRecord["reconciliation"]>["conclusion"], evidence: string): Promise<void> {
    if (this.locks.isBusy(scope.profileId)) throw new AutomationError("ACTION_IN_FLIGHT");
    const fresh = this.snapshots.get(snapshotId);
    if (!fresh || !fresh.unresolvedIds.includes(actionId) || this.now() - fresh.at > 120_000 || Object.keys(scope).some(k => scope[k as keyof PageScope] !== fresh.scope[k as keyof PageScope]) || !evidence.trim())
      throw new AutomationError("RECONCILIATION_REQUIRED");
    const lease = await this.options.pages.borrow(scope);
    try {
      lease.assertCurrent();
      await this.options.executor.snapshots?.assertSnapshotCurrent(lease, snapshotId);
      const action = this.options.journal.unresolved(scope.profileId).find(item => item.id === actionId);
      this.options.journal.reconcile(scope.profileId, actionId, { conclusion, source: "host_attestation", snapshotId, at: this.now() });
      // Reconciliation is appended to future reports; fixed report IDs remain
      // immutable and the original unknown action is never rewritten/replayed.
      const operation = action ? this.options.journal.get(action.operationId) : undefined;
      if (operation) this.syncReport(operation);
      this.notify();
    } finally { await lease.release(); }
  }
  beginShutdown(): void { this.closing = true; this.cancelAll("APPLICATION_SHUTDOWN"); }
  async drain(): Promise<void> {
    await Promise.allSettled([...this.active.values()].map(j => j.done));
    if (this.locks.hasUnsettledWrites()) throw new AutomationError("AUTOMATION_UNSETTLED");
  }
  async closeEnvironment<T>(profileId: string, close: () => Promise<T>): Promise<T> {
    this.stoppingProfiles.add(profileId);
    this.cancelProfile(profileId, "ENVIRONMENT_CLOSING");
    try { return await close(); }
    finally { this.stoppingProfiles.delete(profileId); }
  }
  private async verify(scope: PageScope, expected: ExpectedCondition, values: Record<string, TaskValue>, depth = 0): Promise<boolean> {
    if (depth > 3) throw new AutomationError("INVALID_EXPECTATION");
    if (expected.all) { for (const e of expected.all) if (!await this.verify(scope, e, values, depth + 1)) return false; return expected.all.length > 0; }
    if (expected.any) { for (const e of expected.any) if (await this.verify(scope, e, values, depth + 1)) return true; return false; }
    const value = expected.value_key ? values[expected.value_key]?.value : expected.value;
    const lease = await this.options.pages.borrow(scope);
    try {
      lease.assertCurrent();
      if (expected.type === "url_path_prefix") return typeof value === "string" && new URL(lease.page.url()).pathname.startsWith(value);
      const raw = expected.target;
      if (!raw) throw new AutomationError("INVALID_EXPECTATION");
      const root = typeof raw.frame_id === "string" ? this.options.executor.snapshots?.frameById(lease, raw.frame_id) : lease.page;
      if (!root) throw new AutomationError("INVALID_EXPECTATION");
      const locator = typeof raw.test_id === "string" ? root.getByTestId(raw.test_id)
        : typeof raw.role === "string" && typeof raw.name === "string" ? root.getByRole(raw.role as any, { name: raw.name, exact: true })
        : typeof raw.label === "string" ? root.getByLabel(raw.label, { exact: true })
        : typeof raw.css === "string" ? root.locator(raw.css) : undefined;
      if (!locator) throw new AutomationError("INVALID_EXPECTATION");
      const count = await locator.count();
      lease.assertCurrent();
      let matched: boolean;
      if (expected.type === "count") matched = count === Number(value);
      else if (count !== 1) matched = false;
      else if (expected.type === "visible") matched = await locator.isVisible();
      else if (expected.type === "checked") matched = await locator.isChecked({ timeout: 1000 }) === (value ?? true);
      else if (expected.type === "text_equals") matched = (await locator.innerText({ timeout: 1000 })).trim() === String(value);
      else if (expected.type === "value_equals") matched = await locator.inputValue({ timeout: 1000 }) === String(value);
      else throw new AutomationError("INVALID_EXPECTATION");
      lease.assertCurrent();
      return matched;
    } catch (error) {
      if (error instanceof AutomationError) throw error;
      if (["ENVIRONMENT_CHANGED", "STALE_REF"].includes(codeOf(error))) throw new AutomationError(codeOf(error));
      return false;
    }
    finally { await lease.release(); }
  }
}
function codeOf(error: unknown): string {
  const candidate = (error as { code?: unknown })?.code;
  return typeof candidate === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(candidate) ? candidate : "INTERNAL_ERROR";
}

/** Ref IDs change on every observation. Compare observable state and the
 * selected node's semantic state, never the newly generated ref strings. */
function decisionFingerprint(snapshot: PageSnapshot, action: BrowserAction): string {
  const states = snapshot.elements.map(({ ref: _ref, ...state }) => state);
  const target = "target" in action && action.target ? action.target : undefined;
  const targetState = target && "ref" in target ? snapshot.elements.find(e => e.ref === target.ref) : undefined;
  const normalizedAction = { ...action, target: targetState ? { ...targetState, ref: undefined } : target };
  // Unrelated page prose (clocks, rotating messages) is not evidence that a
  // previously completed control action needs to be performed again.
  return createHash("sha256").update(JSON.stringify({ url: snapshot.url, elements: states, action: normalizedAction })).digest("hex");
}
