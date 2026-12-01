import { randomUUID } from "node:crypto";
import { z, ActionSchema, BatchSchema, JobCancelSchema, JobStatusSchema, ReconcileSchema, RunSchema, ScopeSchema, SingleActionSchema, SnapshotSchema,
  GetReportSchema, ListAutomationTasksSchema, ReportTraceSchema, AutomationTaskSchema, TaskContextSchema, LEGACY_TASK_CONTEXT_TOOL_NAMES,
  fromAutomationWire, toAutomationWire, type AutomationMcpGateway } from "@multizen/mcp-server/automation";
import type { BrowserAction, PageScope } from "@multizen/browser-automation/execution";
import type { AutomationHost } from "./AutomationHost";
import { AutomationError } from "./AutomationJournal";
import type { ExpectedCondition } from "./AutomationService";

export function createAutomationGateway(host: AutomationHost): AutomationMcpGateway {
  const service = host.service;
  function reports() {
    if (!host.reports) throw new AutomationError("AUTOMATION_REPORTS_UNAVAILABLE");
    return host.reports;
  }
  async function suppliedScope(value: unknown): Promise<PageScope> {
    const scope = fromAutomationWire(ScopeSchema.parse(value)) as PageScope;
    return service.scope(scope.profileId, scope.tabId, scope);
  }
  return {
    async call(name, args) {
      let value: unknown;
      if (name === "automation_get_report") {
        return reports().getReport(GetReportSchema.parse(args));
      } else if (name === "automation_list_tasks") {
        return reports().listTasks(ListAutomationTasksSchema.parse(args));
      } else if (name === "automation_trace") {
        return reports().trace(ReportTraceSchema.parse(args));
      } else if (name === "automation_task") {
        const input = AutomationTaskSchema.parse(args);
        const store = reports();
        if (input.action === "begin") host.assertReportProfile(input.profile_id);
        return store.task(input);
      } else if (name === "get_automation_status") {
        const input = z.object({ profile_id: z.string().min(1) }).strict().parse(args);
        let pages: unknown[] = [];
        try { pages = await host.sessions.listPages(input.profile_id); } catch { /* stopped profile is still configurable */ }
        value = { ...host.profileGet(input.profile_id), ...service.status(input.profile_id), pages };
      } else if (name === "browser_snapshot") {
        const input = SnapshotSchema.parse(args);
        const scope = input.page_scope ? await suppliedScope(input.page_scope) : await service.scope(input.profile_id, input.tab_id);
        if (scope.profileId !== input.profile_id || (input.tab_id && scope.tabId !== input.tab_id)) throw new AutomationError("ENVIRONMENT_CHANGED");
        value = await service.snapshot(scope, { frameId: input.frame_id, query: input.query, scope: input.scope, cursor: input.cursor, maxElements: input.max_elements, maxChars: input.max_chars },
          input.task_context ? fromAutomationWire(input.task_context) : undefined);
      } else if (name === "browser_action") {
        const input = SingleActionSchema.parse(args);
        value = await service.actions(await suppliedScope(input.page_scope), input.request_id, [fromAutomationWire(input.action) as BrowserAction], "browser_action",
          input.task_context ? fromAutomationWire(input.task_context) : undefined);
      } else if (name === "browser_batch") {
        const input = BatchSchema.parse(args);
        value = await service.actions(await suppliedScope(input.page_scope), input.request_id, input.actions.map(a => fromAutomationWire(a) as BrowserAction), "browser_batch",
          input.task_context ? fromAutomationWire(input.task_context) : undefined);
      } else if (name === "browser_run") {
        const input = RunSchema.parse(args);
        value = await service.run({ scope: await suppliedScope(input.page_scope), requestId: input.request_id, goal: input.goal, values: input.values,
          expected: input.expected as ExpectedCondition | undefined, mode: input.mode, taskContext: input.task_context ? fromAutomationWire(input.task_context) : undefined,
          budget: { maxActions: input.budget.max_actions, maxSeconds: input.budget.max_seconds, maxModelCalls: input.budget.max_model_calls } });
      } else if (name === "browser_job_status") {
        const input = JobStatusSchema.parse(args);
        value = await service.jobStatus(input.profile_id, { jobId: input.job_id, requestId: input.request_id, waitMs: input.wait_ms, afterSequence: input.after_sequence });
      } else if (name === "browser_job_cancel") {
        const input = JobCancelSchema.parse(args); value = service.cancel(input.profile_id, input.job_id);
      } else if (name === "browser_reconcile") {
        const input = ReconcileSchema.parse(args); const scope = await suppliedScope(input.page_scope);
        await service.reconcile(scope, input.action_id, input.snapshot_id, input.conclusion, input.evidence); value = { reconciled: true, action_id: input.action_id, automatic_replay_allowed: false };
      } else throw new AutomationError("UNKNOWN_TOOL");
      return toAutomationWire(value);
    },
    async legacy(name, args, fallback) {
      const id = z.string().min(1).parse(args.profile_id);
      if (args.task_context !== undefined && !LEGACY_TASK_CONTEXT_TOOL_NAMES.has(name)) throw new AutomationError("INVALID_INPUT");
      const taskContext = args.task_context === undefined ? undefined : fromAutomationWire(TaskContextSchema.parse(args.task_context));
      if (name === "launch_profile") return fallback();
      if (["close_profile", "delete_profile"].includes(name)) return service.closeEnvironment(id, fallback);
      if (name === "list_tabs") {
        const pages = await host.sessions.listPages(id);
        return { targetInfos: pages.map(p => ({ targetId: p.scope.tabId, type: "page", url: p.url, title: p.title, page_scope: toAutomationWire(p.scope) })) };
      }
      const explicit = args.page_scope ? fromAutomationWire(ScopeSchema.parse(args.page_scope)) as PageScope : undefined;
      if (explicit && explicit.profileId !== id) throw new AutomationError("ENVIRONMENT_CHANGED");
      const requestedTabs = [args.tab_id, args.target_id, explicit?.tabId].filter((value): value is string => typeof value === "string");
      if (new Set(requestedTabs).size > 1) throw new AutomationError("ENVIRONMENT_CHANGED");
      const tab = typeof args.tab_id === "string" ? args.tab_id : typeof args.target_id === "string" ? args.target_id : explicit?.tabId;
      const scope = await service.scope(id, tab, explicit);
      if (name === "extract") {
        const snapshot = await service.snapshot(scope, {}, taskContext); return { result: toAutomationWire(snapshot) };
      }
      if (name === "screenshot") return { pngBase64: (await host.executor.screenshot(scope)).toString("base64") };
      const withPage = async (use: (lease: Awaited<ReturnType<typeof host.sessions.borrow>>) => Promise<unknown>): Promise<unknown> => {
        const lease = await host.sessions.borrow(scope); try { lease.assertCurrent(); return await use(lease); } finally { await lease.release(); }
      };
      if (["wait_for_selector", "wait_for_navigation", "wait_for_load"].includes(name)) {
        // Called once for each existing server polling iteration, never model-driven.
        if (service.locks.isDispatching(id)) throw new AutomationError("ACTION_IN_FLIGHT");
        return withPage(async lease => ({ result: { value: name === "wait_for_selector"
          ? await lease.page.locator(String(args.selector)).count() > 0
          : await lease.page.evaluate(() => document.readyState) } }));
      }
      if (name === "get_cookies") return withPage(async lease => ({ cookies: await lease.page.context().cookies(args.urls as string[]) }));
      const requestId = args.request_id === undefined ? undefined : z.string().min(1).max(128).parse(args.request_id);
      if (name === "click") {
        const result = await service.actions(scope, requestId ?? randomUUID(), [{ op: "click", target: { locator: { kind: "css", value: String(args.selector) } } }], "click", taskContext) as Record<string, unknown>;
        return result.state === "succeeded" ? { ok: true, ...(result.report_ref ? { report_ref: result.report_ref } : {}) } : toAutomationWire(result);
      }
      if (name === "cdp_send" && (args.sessionId || String(args.method).startsWith("Target."))) throw new AutomationError("RAW_CDP_UNSCOPED");
      if (name === "cdp_send" && String(args.method).endsWith(".enable") && args.method !== "Page.enable")
        throw new AutomationError("CDP_DOMAIN_ENABLE_FORBIDDEN");
      return service.legacy(scope, requestId, name, args, () => withPage(async lease => {
        switch (name) {
          case "navigate": await lease.page.goto(String(args.url), { timeout: 10000, waitUntil: "domcontentloaded" }); return { url: lease.page.url() };
          case "type": {
            const node = await host.executor.snapshots.resolve(lease, { locator: { kind: "css", value: String(args.selector) } });
            try { await host.executor.snapshots.validate(node, "fill"); await lease.page.bringToFront(); node.assertCurrent();
              await node.handle.type(String(args.text), { timeout: 10000 }); return { ok: true }; }
            finally { await node.release(); }
          }
          case "evaluate_js": { const result = await lease.page.evaluate(String(args.expression)); return { result: { type: typeof result, value: result } }; }
          case "set_cookies": await lease.page.context().addCookies(args.cookies as any); return { ok: true };
          case "activate_tab": await lease.page.bringToFront(); return { ok: true };
          case "close_tab": await lease.page.close({ runBeforeUnload: false }); return { ok: true };
          case "new_tab": {
            const page = await lease.page.context().newPage();
            if (args.url) await page.goto(String(args.url), { timeout: 10000, waitUntil: "domcontentloaded" });
            const target = await host.tabScope(id, page);
            return { targetId: target.tabId, url: page.url(), page_scope: toAutomationWire(target) };
          }
          case "cdp_send": {
            // Each raw call gets a session attached to the explicitly selected
            // Page. The server has already applied its method/URL policy gate.
            const session = await lease.page.context().newCDPSession(lease.page);
            try { return await session.send(String(args.method) as any, args.params as any); }
            finally { await session.detach().catch(() => {}); }
          }
          default: return fallback();
        }
      }), taskContext).then(result => result && typeof result === "object" && "protocol_version" in result ? toAutomationWire(result) : result);
    },
  };
}
