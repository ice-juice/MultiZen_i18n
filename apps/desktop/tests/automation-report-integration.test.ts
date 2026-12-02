import { afterEach, describe, expect, it, vi } from "vitest";
import { request, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { Page } from "playwright-core";
import type { AutomationPageProvider, BrowserAction, ExecutionOptions, PageScope, PageSnapshot } from "@multizen/browser-automation/execution";
import { JevTransport } from "../../../packages/browser-automation/src/jev/JevTransport";
import { ProfileManager } from "../../../packages/profile-manager/src/ProfileManager";
import { createMultizenMcpServer } from "../../../packages/mcp-server/src/server";
import { HttpTransport } from "../../../packages/mcp-server/src/HttpTransport";
import { MockBrowserDriver } from "../../../packages/mcp-server/src/MockBrowserDriver";
import { AutomationError, AutomationJournal } from "../src/main/automation/AutomationJournal";
import { AutomationService, type AutomationDecisionSession } from "../src/main/automation/AutomationService";
import { AutomationReportStore } from "../src/main/automation/AutomationReportStore";
import { createAutomationGateway } from "../src/main/automation/AutomationMcpGateway";
import type { AutomationHost } from "../src/main/automation/AutomationHost";

const cleanups: Array<() => Promise<void>> = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const close of cleanups.splice(0).reverse()) await close();
});
const ALL_SECTIONS = ["summary", "timings", "analysis", "decisions", "actions", "feedback", "usage"];
function wireScope(scope: PageScope) { return { service_generation: scope.serviceGeneration, profile_id: scope.profileId, launch_generation: scope.launchGeneration, tab_id: scope.tabId }; }

/** Real service, journal, persistent report store, gateway and authenticated
 * HTTP transport. Only page execution and the remote model's HTTP response are
 * controlled ports; no report data is fabricated by the fixture. */
async function fixture(options: { jev?: boolean; pendingModel?: boolean; unknownAction?: boolean; leaseMs?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "multizen-report-integration-"));
  const manager = new ProfileManager({ dbPath: join(root, "profiles.db"), profilesRoot: join(root, "profiles") });
  const profile = manager.create({ name: "Report environment" });
  const otherProfile = manager.create({ name: "Other report environment" });
  let wall = Date.now(); let mono = 0; let generation = 0;
  const tick = (ms: number) => { wall += ms; mono += ms; };
  const now = () => wall;
  const monotonicNow = () => mono;
  const scope: PageScope = { serviceGeneration: "", profileId: profile.id, launchGeneration: "launch", tabId: "tab" };
  let currentUrl = "https://fixture.test/start";
  let snapshotIndex = 0;
  let browserAvailable = true;
  let fulfilled = false;
  const page = { url: () => currentUrl } as Page;
  const pages: AutomationPageProvider = {
    listPages: vi.fn(async id => browserAvailable && id === profile.id ? [{ scope: { ...scope }, url: currentUrl, title: "Fixture" }] : []),
    borrow: vi.fn(async supplied => {
      if (!browserAvailable || supplied.profileId !== profile.id) throw new AutomationError("ENVIRONMENT_CHANGED");
      return { scope: supplied, page, signal: new AbortController().signal, assertCurrent: () => {}, release: async () => {} };
    }),
  };
  const executor = {
    snapshot: vi.fn(async (supplied: PageScope): Promise<PageSnapshot> => {
      tick(5);
      return { pageScope: supplied, snapshotId: `snapshot-${++snapshotIndex}`, url: currentUrl, title: "Fixture", text: "Fixture",
        frames: [{ frameId: "main", documentGeneration: "document", url: currentUrl }], elements: [],
        coverage: { truncated: false, nextCursor: null, unsupported: [], framesFailed: [], returnedElements: 0, totalElements: 0, returnedCharacters: 7, returnedBytes: 7 } };
    }),
    execute: vi.fn(async (supplied: PageScope, action: BrowserAction, execution: ExecutionOptions = {}) => {
      execution.beforeDispatch?.({ scope: supplied, action, ref: "r1", snapshotId: `snapshot-${snapshotIndex}`, frameId: "main" });
      tick(25);
      if (action.op === "click") { fulfilled = true; currentUrl = "https://fixture.test/complete"; }
      return options.unknownAction ? { status: "outcome_unknown" as const, dispatched: true, code: "ACTION_OUTCOME_UNKNOWN" }
        : { status: "completed" as const, dispatched: true };
    }),
    assert: vi.fn(async () => fulfilled),
  };
  let releaseModel!: () => void;
  const waitForModel = new Promise<void>(done => { releaseModel = done; });
  releases.push(releaseModel);
  const fakeFetch = vi.fn(async (_url: string, input: RequestInit) => {
    if (options.pendingModel) await new Promise<void>((done, reject) => {
      const abort = () => reject(input.signal?.reason ?? new Error("Cancelled"));
      if (input.signal?.aborted) return abort();
      input.signal?.addEventListener("abort", abort, { once: true });
      void waitForModel.then(() => { input.signal?.removeEventListener("abort", abort); done(); });
    });
    tick(40);
    return new Response(JSON.stringify({ model: "jev-test-version", answers: { next: "click" }, usage: { input_tokens: 31, output_tokens: 7 } }),
      { status: 200, headers: { "content-type": "application/json" } });
  });
  const modelTransport = new JevTransport(fakeFetch, { now, monotonicNow });
  const decide = vi.fn<AutomationDecisionSession["decide"]>(async (_input, context) => {
    await modelTransport.request({ fixture: true }, { next: { type: "choice", criteria: { click: null } } }, {
      ...context, apiKey: "synthetic-test-key-not-for-disk", configurationRevision: "fixture", credentialRevision: "fixture",
    });
    return { kind: "action", action: { op: "click", target: { ref: "r1" } } };
  });
  const prepareDecision = vi.fn(async (): Promise<AutomationDecisionSession> => ({ revision: "fixture", rulesSnapshotId: "rules-fixture",
    signal: new AbortController().signal, assertCurrent: () => {}, decide }));
  let journal!: AutomationJournal; let reports!: AutomationReportStore; let service!: AutomationService;
  let transport!: HttpTransport; let port = 0;
  const boot = async () => {
    scope.serviceGeneration = `report-service-${++generation}`;
    journal = new AutomationJournal(scope.serviceGeneration, join(root, "journal.db"), { now });
    reports = new AutomationReportStore(scope.serviceGeneration, join(root, "reports.db"), { journal, now, monotonicNow });
    service = new AutomationService({ pages, executor, journal, reports, now, leaseMs: options.leaseMs,
      policy: (_id, mode) => options.jev && mode !== "standard" ? { effectiveMode: "jev" } : { effectiveMode: "standard", reason: "JEV_DISABLED" },
      prepareDecision, track: work => work() });
    const host = { sessions: pages, executor, journal, reports, service,
      assertReportProfile: (id: string) => { if (!manager.get(id)) throw new AutomationError("PROFILE_NOT_FOUND"); },
    } as unknown as AutomationHost;
    const gateway = createAutomationGateway(host);
    transport = new HttpTransport({ port: 0, authToken: "report-integration-token" });
    await transport.start(() => createMultizenMcpServer({ profileManager: manager, browserDriver: new MockBrowserDriver(), automation: gateway }).server);
    port = ((transport as unknown as { server: HttpServer }).server.address() as AddressInfo).port;
  };
  const stop = async () => {
    service.beginShutdown(); await service.drain();
    await transport.stop({ graceMs: 50 }); reports.close(); journal.close();
  };
  await boot();
  cleanups.push(async () => {
    await stop(); manager.close();
    const target = resolve(root);
    if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith("multizen-report-integration-")) throw new Error("Unexpected fixture path");
    rmSync(target, { recursive: true, force: true });
  });
  let sequence = 0;
  const call = async (name: string, args: Record<string, unknown>) => new Promise<any>((resolveResult, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: {
      host: "127.0.0.1:0", authorization: "Bearer report-integration-token", "content-type": "application/json", accept: "application/json, text/event-stream",
    } }, res => {
      let body = ""; res.setEncoding("utf8"); res.on("data", chunk => { body += chunk; });
      res.on("end", () => { try {
        expect(res.statusCode).toBe(200); const message = JSON.parse(body); expect(message.error).toBeUndefined();
        const response = message.result; const data = JSON.parse(response.content.find((item: any) => item.type === "text").text);
        if (response.structuredContent) expect(response.structuredContent).toEqual(data);
        resolveResult({ response, data });
      } catch (error) { reject(error); } });
    });
    req.on("error", reject); req.end(JSON.stringify({ jsonrpc: "2.0", id: ++sequence, method: "tools/call", params: { name, arguments: args } }));
  });
  const report = async (target: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const result = await call("automation_get_report", { ...target, include: ALL_SECTIONS, ...extra });
    expect(result.response.isError).not.toBe(true); return result.data;
  };
  return { root, profile, otherProfile, manager, scope, call, report, tick, executor, pages, decide, fakeFetch, prepareDecision, releaseModel,
    get journal() { return journal; }, get reports() { return reports; }, get service() { return service; },
    stopBrowser: () => { browserAvailable = false; }, restart: async () => { await stop(); await boot(); },
  };
}

describe("automation reports across the real persistence and MCP path", () => {
  it("uses environment numbers across snapshot, scoped actions, task correlation and report filtering", async () => {
    const f = await fixture();
    const started = await f.call("automation_task", { action: "begin", profile_number: f.profile.profileNumber, request_id: "number-task" });
    const task_context = { task_id: started.data.task_id };
    const snapshot = await f.call("browser_snapshot", { profile_number: f.profile.profileNumber, task_context });
    expect(snapshot.data.page_scope.profile_id).toBe(f.profile.id);
    const before = f.executor.execute.mock.calls.length;
    const mismatched = await f.call("browser_action", { profile_number: f.otherProfile.profileNumber, page_scope: snapshot.data.page_scope,
      task_context, request_id: "wrong-number", action: { op: "scroll", y: 100 } });
    expect(mismatched.data.error.code).toBe("PROFILE_SELECTOR_MISMATCH");
    expect(f.executor.execute).toHaveBeenCalledTimes(before);
    const action = await f.call("browser_action", { profile_number: f.profile.profileNumber, page_scope: snapshot.data.page_scope,
      task_context, request_id: "right-number", action: { op: "scroll", y: 100 } });
    expect(action.data.state).toBe("succeeded");
    await f.call("automation_task", { action: "finish", profile_number: f.profile.profileNumber, request_id: "number-finish", task_id: started.data.task_id });
    const report = await f.call("automation_get_report", { task_id: started.data.task_id, profile_number: f.profile.profileNumber });
    expect(report.data.summary.profile_id).toBe(f.profile.id);
    expect(report.data.summary.operation_count).toBe(2);
    const wrongReport = await f.call("automation_get_report", { task_id: started.data.task_id, profile_number: f.otherProfile.profileNumber });
    expect(wrongReport.data.error.code).toBe("REPORT_NOT_FOUND");
  });
  it("reports ordinary batch timing and actions without Jev, without storing entered values", async () => {
    const f = await fixture();
    const secret = "private-input-must-not-be-persisted-0983";
    const batch = await f.call("browser_batch", { page_scope: wireScope(f.scope), request_id: "batch", actions: [
      { op: "fill", target: { ref: "r1" }, text: secret }, { op: "click", target: { ref: "r1" } },
    ] });
    expect(batch.data.state).toBe("succeeded");
    expect(batch.data.report_ref.tool).toBe("automation_get_report");
    const report = await f.report({ operation_id: batch.data.job_id });
    expect(report.summary).toMatchObject({ profile_id: f.profile.id, scope: "operation", actual_mode: "standard", state: "succeeded", action_count: 2, request_count: 0 });
    expect(report.timings.task_total).toMatchObject({ value: 50, source: "host_monotonic", scope: "operation" });
    expect(report.timings.phases.find((item: any) => item.phase === "browser_execute")).toMatchObject({ sum_ms: 50, wall_union_ms: 50 });
    expect(report.timings.client_end_to_end).toMatchObject({ value: null, source: "not_captured" });
    expect(report.decisions).toMatchObject({ availability: "not_applicable", total_count: 0, items: [] });
    expect(report.actions.items.map((item: any) => item.action_op)).toEqual(["fill", "click"]);
    expect(report.analysis.observed_phase_ranking[0]?.phase).toBe("browser_execute");
    expect(f.prepareDecision).not.toHaveBeenCalled(); expect(f.fakeFetch).not.toHaveBeenCalled();
    expect(JSON.stringify(report)).not.toContain(secret);
    for (const name of readdirSync(f.root).filter(name => name.startsWith("reports.db") || name.startsWith("journal.db")))
      expect(readFileSync(join(f.root, name)).includes(Buffer.from(secret)), name).toBe(false);
    f.stopBrowser();
    const before = f.executor.execute.mock.calls.length;
    expect((await f.report({ report_id: report.report_id })).summary.action_count).toBe(2);
    expect(f.executor.execute).toHaveBeenCalledTimes(before);
  });

  it("correlates explicit snapshot and batch calls, and separates client timing from host measurement", async () => {
    const f = await fixture();
    const begin = await f.call("automation_task", { action: "begin", profile_id: f.profile.id, request_id: "begin" });
    const task_id = begin.data.task_id;
    const task_context = { task_id };
    await f.call("browser_snapshot", { profile_id: f.profile.id, task_context });
    f.tick(10);
    await f.call("browser_batch", { page_scope: wireScope(f.scope), request_id: "task-batch", task_context, actions: [{ op: "scroll", y: 10 }, { op: "scroll", y: 20 }] });
    const finished = await f.call("automation_task", { action: "finish", profile_id: f.profile.id, request_id: "finish", task_id,
      declared_result: "succeeded", client_timing: { duration_ms: 123, scope: "client_end_to_end" } });
    expect(finished.response.isError).not.toBe(true);
    const report = await f.report({ task_id });
    expect(report.summary).toMatchObject({ task_id, operation_count: 2, action_count: 2, scope: "mcp_task_window", declared_result: "succeeded", business_verification: "not_verified" });
    expect(report.timings.task_total).toMatchObject({ value: 65, source: "host_monotonic" });
    expect(report.timings.client_end_to_end).toMatchObject({ value: 123, source: "client_reported" });
    const listed = await f.call("automation_list_tasks", { profile_id: f.profile.id });
    expect(listed.data.tasks.filter((item: any) => item.task_id === task_id)).toHaveLength(1);
    expect(listed.data.tasks.find((item: any) => item.task_id === task_id).operation_count).toBe(2);
    const wrongProfile = await f.call("automation_get_report", { task_id, profile_id: f.otherProfile.id });
    expect(wrongProfile.response.isError).toBe(true);
  });

  it("records real transport callbacks, request usage and final verification after an initial unmet goal", async () => {
    const f = await fixture({ jev: true });
    const run = await f.call("browser_run", { page_scope: wireScope(f.scope), request_id: "model", goal: "SYNTHETIC_GOAL_NOT_FOR_DISK",
      expected: { type: "url_path_prefix", value: "/complete" } });
    await f.service.drain();
    const report = await f.report({ job_id: run.data.job_id });
    expect(report.summary).toMatchObject({ state: "succeeded", actual_mode: "jev", action_count: 1, decision_count: 1, request_count: 1, business_verification: "passed" });
    expect(report.decisions.items[0]).toMatchObject({ kind: "action", action_op: "click", model: "jev-test-version" });
    expect(report.usage).toMatchObject({ request_count: 1, input_tokens: 31, output_tokens: 7 });
    expect(report.timings.phases.find((item: any) => item.phase === "model_request")).toMatchObject({ sum_ms: 40, wall_union_ms: 40 });
    expect(report.timings.task_total.value).toBeGreaterThanOrEqual(75);
    expect(f.fakeFetch).toHaveBeenCalledOnce();
    const beforeCalls = f.fakeFetch.mock.calls.length;
    const trace = await f.call("automation_trace", { snapshot_id: report.snapshot_id, event_types: ["request", "decision", "verification"] });
    expect(trace.data.items.filter((item: any) => item.event_type === "request")).toHaveLength(1);
    expect(trace.data.items.filter((item: any) => item.event_type === "verification").map((item: any) => item.status)).toEqual(expect.arrayContaining(["failed", "passed"]));
    expect(f.fakeFetch).toHaveBeenCalledTimes(beforeCalls);
    const serialized = JSON.stringify({ report, trace: trace.data });
    expect(serialized).not.toContain("synthetic-test-key-not-for-disk");
    expect(serialized).not.toContain("SYNTHETIC_GOAL_NOT_FOR_DISK");
  });

  it("keeps pinned reports and pagination immutable while a task continues and after restart", async () => {
    const f = await fixture();
    const begin = await f.call("automation_task", { action: "begin", profile_id: f.profile.id, request_id: "begin-pinned" });
    const task_id = begin.data.task_id;
    await f.call("browser_batch", { page_scope: wireScope(f.scope), request_id: "first-batch", task_context: { task_id }, actions: [1, 2, 3].map(y => ({ op: "scroll", y })) });
    const initial = await f.report({ task_id }, { detail_limit: 1 });
    expect(initial.partial).toBe(true); expect(initial.actions).toMatchObject({ total_count: 3, returned_count: 1, truncated: true });
    const continuation = initial.actions.continuation;
    expect(continuation.tool).toBe("automation_trace");
    await f.call("browser_batch", { page_scope: wireScope(f.scope), request_id: "second-batch", task_context: { task_id }, actions: [4, 5].map(y => ({ op: "scroll", y })) });
    await f.call("automation_task", { action: "finish", profile_id: f.profile.id, request_id: "finish-pinned", task_id });
    const latest = await f.report({ task_id });
    expect(latest.summary.action_count).toBe(5); expect(latest.partial).toBe(false);
    expect(latest.report_id).not.toBe(initial.report_id);
    const page = await f.call(continuation.tool, continuation.arguments);
    expect(page.data.items).toHaveLength(2); expect(page.data.total_count).toBe(3);
    const firstId = initial.actions.items[0].event_id;
    expect(page.data.items.some((item: any) => item.event_id === firstId)).toBe(false);
    const pinned = await f.report({ report_id: initial.report_id }, { detail_limit: 1 });
    expect(pinned).toEqual(initial);
    await f.restart(); f.stopBrowser();
    const restored = await f.report({ report_id: initial.report_id }, { detail_limit: 1 });
    expect(restored).toEqual(initial);
    const restoredPage = await f.call(continuation.tool, continuation.arguments);
    expect(restoredPage.data.items).toEqual(page.data.items);
  });

  it("does not keep a model job alive when only reports are polled", async () => {
    const f = await fixture({ jev: true, pendingModel: true, leaseMs: 200 });
    const run = await f.call("browser_run", { page_scope: wireScope(f.scope), request_id: "lease", goal: "Wait for controlled fixture" });
    await vi.waitFor(() => expect(f.fakeFetch).toHaveBeenCalledOnce());
    f.tick(150);
    const report = await f.report({ job_id: run.data.job_id });
    expect(report.partial).toBe(true);
    const snapshotCalls = f.executor.snapshot.mock.calls.length;
    f.tick(100);
    await f.report({ job_id: run.data.job_id });
    await vi.waitFor(() => expect(f.journal.get(run.data.job_id)?.reason).toBe("LEASE_EXPIRED"), { timeout: 2000 });
    await f.service.drain();
    expect(f.executor.snapshot).toHaveBeenCalledTimes(snapshotCalls);
    expect(f.executor.execute).not.toHaveBeenCalled();
    expect(f.fakeFetch).toHaveBeenCalledOnce();
    expect((await f.report({ job_id: run.data.job_id })).summary.state).toBe("cancelled");
  });

  it("never clears or replays unknown side effects through report reads", async () => {
    const f = await fixture({ unknownAction: true });
    const action = await f.call("browser_action", { page_scope: wireScope(f.scope), request_id: "unknown", action: { op: "click", target: { ref: "r1" } } });
    const report = await f.report({ operation_id: action.data.job_id });
    expect(report.summary.state).toBe("outcome_unknown");
    expect(report.analysis.unresolved_action_count).toBe(1);
    await f.report({ report_id: report.report_id });
    await f.call("automation_trace", { snapshot_id: report.snapshot_id });
    expect(f.journal.unresolved(f.profile.id)).toHaveLength(1);
    const blocked = await f.call("browser_action", { page_scope: wireScope(f.scope), request_id: "new-after-query", action: { op: "click", target: { ref: "r1" } } });
    expect(blocked.data.error.code).toBe("ACTION_OUTCOME_UNKNOWN");
    expect(f.executor.execute).toHaveBeenCalledOnce();
  });
});
