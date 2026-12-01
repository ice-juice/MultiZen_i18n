import { describe, expect, it, vi } from "vitest";
import { createServer, request, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright-core";
import { PlaywrightExecutor, type AutomationPageProvider, type PageScope } from "@multizen/browser-automation/execution";
import { ProfileManager } from "../../../packages/profile-manager/src/ProfileManager";
import { createMultizenMcpServer } from "../../../packages/mcp-server/src/server";
import { HttpTransport } from "../../../packages/mcp-server/src/HttpTransport";
import { MockBrowserDriver } from "../../../packages/mcp-server/src/MockBrowserDriver";
import { AutomationError, AutomationJournal } from "../src/main/automation/AutomationJournal";
import { AutomationService } from "../src/main/automation/AutomationService";
import { AutomationReportStore } from "../src/main/automation/AutomationReportStore";
import { createAutomationGateway } from "../src/main/automation/AutomationMcpGateway";
import type { AutomationHost } from "../src/main/automation/AutomationHost";

/** Opt-in physical-browser acceptance. Runs against a temporary context and a
 * loopback fixture only, never an existing MultiZen profile or cloud model. */
describe.skipIf(!process.env.MULTIZEN_REPORT_BROWSER_EXECUTABLE)("report query with actual Chromium and local pages", () => {
  it.each([false, true])("collects real timings and preserves confirmed unknown history (lost acknowledgement: %s)", async dropAcknowledgement => {
    const resources: Array<() => Promise<void>> = [];
    const root = mkdtempSync(join(tmpdir(), "multizen-report-browser-"));
    try {
      let submissionCount = 0;
      const site = createServer((req, res) => {
        res.writeHead(200, { "content-type": "text/html;charset=utf-8", "cache-control": "no-store" });
        if (req.url?.startsWith("/done")) {
          submissionCount++;
          res.end(`<!doctype html><html><body><h1>Completed</h1><p role='status'>${submissionCount === 1 ? "Saved once" : "Repeated submission"}</p></body></html>`);
        }
        else res.end("<!doctype html><html><body><form action='/done'><label>Name<input name='name'></label><button type='submit'>Continue</button></form></body></html>");
      });
      await new Promise<void>((done, reject) => { site.once("error", reject); site.listen(0, "127.0.0.1", () => done()); });
      resources.push(() => new Promise<void>((done, reject) => site.close(error => error ? reject(error) : done())));
      const siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
      const browser = await chromium.launch({ executablePath: process.env.MULTIZEN_REPORT_BROWSER_EXECUTABLE!, headless: true });
      resources.push(() => browser.close());
      const context = await browser.newContext();
      const page = await context.newPage();
      const manager = new ProfileManager({ dbPath: join(root, "profiles.db"), profilesRoot: join(root, "profiles") });
      resources.push(async () => manager.close());
      const profile = manager.create({ name: "Local report acceptance" });
      const scope: PageScope = { serviceGeneration: "report-browser", profileId: profile.id, launchGeneration: "local-test", tabId: "fixture-tab" };
      const pageSignal = new AbortController();
      const pages: AutomationPageProvider = {
        listPages: vi.fn(async id => id === profile.id && !page.isClosed() ? [{ scope, url: page.url(), title: await page.title() }] : []),
        borrow: vi.fn(async supplied => {
          const assertCurrent = () => { if (page.isClosed() || Object.keys(scope).some(key => supplied[key as keyof PageScope] !== scope[key as keyof PageScope])) throw new AutomationError("ENVIRONMENT_CHANGED"); };
          assertCurrent(); return { scope, page, signal: pageSignal.signal, assertCurrent, release: async () => {} };
        }),
      };
      const executor = new PlaywrightExecutor({ pages });
      const executionErrors: Array<{ phase: string; error: string }> = [];
      const recordExecutionError = (phase: string, error: unknown) => {
        executionErrors.push({ phase, error: String(error).replaceAll("synthetic-local-field-58291", "[fixture-value]").slice(0, 2000) });
      };
      const resolveTarget = executor.snapshots.resolve.bind(executor.snapshots);
      vi.spyOn(executor.snapshots, "resolve").mockImplementation(async (...args) => {
        const target = await resolveTarget(...args);
        const click = target.handle.click.bind(target.handle);
        target.handle.click = async (...clickArgs) => {
          try {
            const result = await click(...clickArgs);
            // The action really happened; only its acknowledgement is lost.
            // This must exercise observation/reconciliation, never a retry.
            if (dropAcknowledgement) throw new Error("FIXTURE_CLICK_ACKNOWLEDGEMENT_LOST");
            return result;
          }
          catch (error) { recordExecutionError("click", error); throw error; }
        };
        return target;
      });
      const validateTarget = executor.snapshots.validate.bind(executor.snapshots);
      vi.spyOn(executor.snapshots, "validate").mockImplementation(async (...args) => {
        try { return await validateTarget(...args); }
        catch (error) { recordExecutionError("validate", error); throw error; }
      });
      const journal = new AutomationJournal(scope.serviceGeneration, join(root, "journal.db"));
      resources.push(async () => journal.close());
      const reports = new AutomationReportStore(scope.serviceGeneration, join(root, "reports.db"), { journal });
      resources.push(async () => reports.close());
      const prepareDecision = vi.fn(async () => { throw new Error("Ordinary acceptance must not request a model"); });
      const service = new AutomationService({ pages, executor, journal, reports, policy: () => ({ effectiveMode: "standard", reason: "JEV_DISABLED" }),
        prepareDecision, track: work => work() });
      resources.push(async () => { service.beginShutdown(); await service.drain(); });
      const host = { reports, journal, service, sessions: pages, executor,
        assertReportProfile: (id: string) => { if (!manager.get(id)) throw new AutomationError("PROFILE_NOT_FOUND"); },
      } as unknown as AutomationHost;
      const gateway = createAutomationGateway(host);
      const driver = new MockBrowserDriver(); await driver.launch(profile.id);
      const transport = new HttpTransport({ port: 0, authToken: "local-report-browser-test" });
      await transport.start(() => createMultizenMcpServer({ profileManager: manager, browserDriver: driver, automation: gateway }).server);
      resources.push(() => transport.stop({ graceMs: 100 }));
      const port = ((transport as unknown as { server: HttpServer }).server.address() as AddressInfo).port;
      let sequence = 0;
      const call = (name: string, args: Record<string, unknown>) => new Promise<any>((done, reject) => {
        const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: {
          host: "127.0.0.1:0", authorization: "Bearer local-report-browser-test", "content-type": "application/json", accept: "application/json, text/event-stream",
        } }, res => {
          let body = ""; res.setEncoding("utf8"); res.on("data", chunk => { body += chunk; });
          res.on("end", () => { try {
            expect(res.statusCode).toBe(200); const response = JSON.parse(body); expect(response.error).toBeUndefined();
            const data = JSON.parse(response.result.content[0].text);
            expect(response.result.isError, JSON.stringify(data)).not.toBe(true);
            if (response.result.structuredContent) expect(response.result.structuredContent).toEqual(data);
            done(data);
          } catch (error) { reject(error); } });
        });
        req.on("error", reject); req.end(JSON.stringify({ jsonrpc: "2.0", id: ++sequence, method: "tools/call", params: { name, arguments: args } }));
      });
      const task = await call("automation_task", { action: "begin", profile_number: profile.profileNumber, request_id: "begin-form" });
      const task_context = { task_id: task.task_id };
      const navigationResult = await call("navigate", { profile_number: profile.profileNumber, task_context, request_id: "initial-navigation", url: `${siteUrl}/start` });
      expect(navigationResult.report_ref.arguments.task_id).toBe(task.task_id);
      const navigation = journal.find(profile.id, "initial-navigation")!;
      const navigationReport = await call("automation_get_report", { operation_id: navigation.id, include: ["summary", "timings", "analysis", "actions"] });
      const initialLoad = navigationReport.timings.phases.find((phase: any) => phase.phase === "page_load");
      expect(initialLoad.availability).toBe("available"); expect(initialLoad.count).toBe(1); expect(initialLoad.sum_ms).toBeGreaterThanOrEqual(0);

      const observed = await call("browser_snapshot", { profile_number: profile.profileNumber, task_context });
      const input = observed.elements.find((element: any) => element.editable);
      const button = observed.elements.find((element: any) => element.role === "button" && element.name === "Continue");
      expect(input).toBeDefined(); expect(button).toBeDefined();
      const filled = await call("browser_action", { page_scope: observed.page_scope, task_context, request_id: "fill-form",
        action: { op: "fill", target: { ref: input.ref }, text: "synthetic-local-field-58291" } });
      expect(filled.state).toBe("succeeded");
      const beforeNavigate = await call("automation_get_report", { task_id: task.task_id, include: ["timings"] });
      expect(beforeNavigate.timings.phases.find((phase: any) => phase.phase === "page_load").count).toBe(1);
      const clicked = await call("browser_action", { page_scope: observed.page_scope, task_context, request_id: "submit-form",
        action: { op: "click", target: { ref: button.ref } } });
      const diagnostic = { state: clicked.state, reason: clicked.reason, codes: clicked.actions?.map((action: any) => action.code),
        pathname: new URL(page.url()).pathname, submissionCount, executionErrors };
      if (dropAcknowledgement) expect(clicked.state, JSON.stringify(diagnostic)).toBe("outcome_unknown");
      else if (clicked.state === "outcome_unknown") console.info("Observed navigation acknowledgement failure", JSON.stringify(diagnostic));
      const reconciledUnknown = clicked.state === "outcome_unknown";
      if (!reconciledUnknown) expect(clicked.state, JSON.stringify(diagnostic)).toBe("succeeded");
      // Wait only for independent business evidence; never resend the click.
      await page.waitForURL(url => url.pathname === "/done", { timeout: 5000 });
      expect(new URL(page.url()).pathname).toBe("/done");
      expect(await page.getByRole("status").innerText()).toBe("Saved once");
      expect(submissionCount).toBe(1);
      let unknownActionId: string | undefined;
      if (reconciledUnknown) {
        expect(clicked.actions[0]).toMatchObject({ status: "outcome_unknown", dispatched: true, code: "OUTCOME_UNKNOWN" });
        expect(clicked.unresolved_actions).toHaveLength(1);
        unknownActionId = clicked.unresolved_actions[0].id;
        const beforeReconcile = await call("automation_get_report", { task_id: task.task_id, include: ["summary", "analysis", "actions"] });
        expect(beforeReconcile.analysis.unresolved_action_count).toBe(1);
        expect(beforeReconcile.actions.items.find((action: any) => action.action_id === unknownActionId)).toMatchObject({ state: "outcome_unknown" });
        const fresh = await call("browser_snapshot", { profile_id: profile.id, task_context });
        expect(new URL(fresh.url).pathname).toBe("/done"); expect(fresh.text).toContain("Saved once");
        const reconciled = await call("browser_reconcile", { page_scope: fresh.page_scope, action_id: unknownActionId,
          snapshot_id: fresh.snapshot_id, conclusion: "confirmed_applied", evidence: "Fixture observed one submission and the new snapshot shows Saved once" });
        expect(reconciled).toMatchObject({ reconciled: true, automatic_replay_allowed: false });
        expect(journal.unresolved(profile.id)).toHaveLength(0);
        expect(journal.actions(clicked.job_id)[0]?.state).toBe("outcome_unknown");
        expect(submissionCount).toBe(1);
      }
      await call("browser_action", { page_scope: observed.page_scope, task_context, request_id: "verify-form",
        action: { op: "assert", assertion: { kind: "url", contains: "/done" } } });
      await call("automation_task", { action: "finish", profile_id: profile.id, request_id: "finish-form", task_id: task.task_id, declared_result: "succeeded" });
      const report = await call("automation_get_report", { task_id: task.task_id, include: ["summary", "timings", "analysis", "decisions", "actions", "usage"] });
      expect(report.summary).toMatchObject({ state: reconciledUnknown ? "outcome_unknown" : "succeeded", actual_mode: "standard", request_count: 0,
        business_verification: reconciledUnknown ? "not_verified" : "passed" });
      expect(report.analysis.unresolved_action_count).toBe(0);
      if (reconciledUnknown) expect(report.actions.items.find((action: any) => action.action_id === unknownActionId))
        .toMatchObject({ state: "outcome_unknown", reconciliation: { conclusion: "confirmed_applied", source: "host_attestation" } });
      const pageLoads = report.timings.phases.find((phase: any) => phase.phase === "page_load");
      expect(pageLoads.availability).toBe("available"); expect(pageLoads.count).toBe(2); expect(pageLoads.sum_ms).toBeGreaterThanOrEqual(0);
      expect(report.timings.phases.find((phase: any) => phase.phase === "browser_execute").sum_ms).toBeGreaterThan(0);
      expect(report.timings.task_total.value).toBeGreaterThan(0); expect(report.timings.additive).toBe(false);
      expect(report.decisions.availability).toBe("not_applicable");
      expect(JSON.stringify(report)).not.toContain("synthetic-local-field-58291");
      expect(prepareDecision).not.toHaveBeenCalled();
      expect(submissionCount).toBe(1);
      await context.close();
      const borrows = (pages.borrow as ReturnType<typeof vi.fn>).mock.calls.length;
      expect(await call("automation_get_report", { report_id: report.report_id, include: ["summary", "timings", "analysis", "decisions", "actions", "usage"] })).toEqual(report);
      expect(pages.borrow).toHaveBeenCalledTimes(borrows);
    } finally {
      for (const close of resources.reverse()) await close();
      const target = resolve(root);
      if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith("multizen-report-browser-")) throw new Error("Unexpected acceptance cleanup path");
      rmSync(target, { recursive: true, force: true });
    }
  }, 30000);
});
