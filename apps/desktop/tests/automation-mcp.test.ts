import { afterEach, describe, expect, it, vi } from "vitest";
import { request, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { Page } from "playwright-core";
import type { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import type { ActionResult, AutomationPageProvider, BrowserAction, ExecutionOptions, PageScope, PageSnapshot } from "@multizen/browser-automation/execution";
import type { DecisionResult } from "@multizen/browser-automation/jev";
import { ProfileManager } from "../../../packages/profile-manager/src/ProfileManager";
import { createMultizenMcpServer } from "../../../packages/mcp-server/src/server";
import { HttpTransport } from "../../../packages/mcp-server/src/HttpTransport";
import { MockBrowserDriver } from "../../../packages/mcp-server/src/MockBrowserDriver";
import { ActivityLog } from "../../../packages/mcp-server/src/ActivityLog";
import { AUTOMATION_TOOL_NAMES } from "../../../packages/mcp-server/src/automation";
import { AutomationError, AutomationJournal } from "../src/main/automation/AutomationJournal";
import { AutomationService, type AutomationDecisionSession, type AutomationPolicyState } from "../src/main/automation/AutomationService";
import { createAutomationGateway } from "../src/main/automation/AutomationMcpGateway";
import type { AutomationHost } from "../src/main/automation/AutomationHost";

const TOKEN = "synthetic-mcp-integration-token";
const cleanups: Array<() => Promise<void>> = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
});

function deferred<T>(fallback: T) {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  releases.push(() => resolve(fallback));
  return { promise, resolve };
}
function wireScope(scope: PageScope) {
  return { service_generation: scope.serviceGeneration, profile_id: scope.profileId,
    launch_generation: scope.launchGeneration, tab_id: scope.tabId };
}

async function fixture(options: { jev?: boolean; decide?: AutomationDecisionSession["decide"]; host?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "multizen-mcp-automation-"));
  const manager = new ProfileManager({ dbPath: join(root, "profiles.db"), profilesRoot: join(root, "profiles") });
  const profile = manager.create({ name: "MCP fixture" });
  manager.setAutomationPolicy(profile.id, 0, { jevEnabled: true });
  const driver = new MockBrowserDriver();
  await driver.launch(profile.id);
  const rawDriver = vi.spyOn(driver, "cdpSend").mockResolvedValue({ defaultTarget: "unbound-driver-target" });
  const fallbackNavigate = vi.spyOn(driver, "navigate");
  const scopes = new Map<string, PageScope>();
  const pages = new Map<string, any>();
  const pageSignal = new AbortController();
  const writes: Array<{ tab: string; op: string; value?: unknown }> = [];
  let nextTab = 0;
  const addPage = () => {
    const tab = `tab-${++nextTab}`;
    const scope: PageScope = { serviceGeneration: "http-service", profileId: profile.id, launchGeneration: "launch-1", tabId: tab };
    let currentUrl = "https://fixture.test/start";
    const page: any = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => { writes.push({ tab, op: "navigate", value: url }); currentUrl = url; }),
      bringToFront: vi.fn(async () => { writes.push({ tab, op: "focus" }); }),
      close: vi.fn(async () => { writes.push({ tab, op: "close_tab" }); scopes.delete(tab); pages.delete(tab); }),
      evaluate: vi.fn(async () => { writes.push({ tab, op: "evaluate" }); return { userName: "result", nestedObject: { targetId: "domain-id" } }; }),
      locator: vi.fn(() => ({ count: async () => 1 })),
      context: () => ({
        cookies: async () => [{ name: "fixture", value: "cookieValue", sameSite: "Lax" }],
        addCookies: async (cookies: unknown) => { writes.push({ tab, op: "set_cookies", value: cookies }); },
        newPage: async () => addPage().page,
        newCDPSession: async (bound: Page) => {
          if (bound !== page) throw new Error("Wrong CDP target");
          return { send: async (method: string, params: unknown) => { writes.push({ tab, op: "cdp", value: { method, params } }); return { targetId: tab, frameTree: { frameId: "f1" } }; }, detach: vi.fn(async () => {}) };
        },
      }),
    };
    scopes.set(tab, scope); pages.set(tab, page);
    return { scope, page };
  };
  const first = addPage();
  const assertScope = (scope: PageScope) => {
    const current = scopes.get(scope.tabId);
    if (!current || Object.keys(scope).some(key => scope[key as keyof PageScope] !== current[key as keyof PageScope])) throw new AutomationError("ENVIRONMENT_CHANGED");
  };
  const borrowedRelease = vi.fn(async () => {});
  const sessions: AutomationPageProvider = {
    listPages: vi.fn(async id => [...scopes.values()].filter(scope => scope.profileId === id)
      .map(scope => ({ scope: { ...scope }, url: pages.get(scope.tabId).url(), title: "MCP Fixture" }))),
    borrow: vi.fn(async scope => { assertScope(scope); return { scope, page: pages.get(scope.tabId), signal: pageSignal.signal,
      assertCurrent: () => assertScope(scope), release: borrowedRelease }; }),
  };
  let snapshotNumber = 0;
  const executor = {
    snapshot: vi.fn(async (scope: PageScope): Promise<PageSnapshot> => {
      assertScope(scope);
      return { pageScope: { ...scope }, snapshotId: `snapshot-${++snapshotNumber}`, url: pages.get(scope.tabId).url(), title: "MCP Fixture",
        frames: [{ frameId: "frame-main", documentGeneration: "document-1", url: pages.get(scope.tabId).url() }],
        elements: [], text: "Fixture control", coverage: { truncated: false, nextCursor: null, unsupported: [], framesFailed: [], returnedElements: 0, totalElements: 0, returnedCharacters: 15, returnedBytes: 15 } };
    }),
    execute: vi.fn(async (scope: PageScope, action: BrowserAction, execution: ExecutionOptions): Promise<ActionResult> => {
      assertScope(scope); execution.beforeDispatch?.({ scope, action });
      writes.push({ tab: scope.tabId, op: action.op, value: "text" in action ? action.text : undefined });
      return { status: "completed", dispatched: true };
    }),
    assert: vi.fn(async () => ({ passed: true })),
    screenshot: vi.fn(async () => Buffer.from("fixture-png")),
    snapshots: {
      assertSnapshotCurrent: vi.fn(async () => {}),
      resolve: vi.fn(async (lease: any) => ({ handle: { type: async (text: string) => { writes.push({ tab: lease.scope.tabId, op: "type", value: text }); } },
        assertCurrent: lease.assertCurrent, release: vi.fn(async () => {}) })),
      validate: vi.fn(async () => {}),
    },
  };
  const journal = new AutomationJournal(first.scope.serviceGeneration, ":memory:");
  const policy: AutomationPolicyState = options.jev ? { effectiveMode: "jev", availability: "ready_unverified" }
    : { effectiveMode: "standard", availability: "unavailable", reason: "JEV_KEY_MISSING" };
  const decide = vi.fn(options.decide ?? (async () => ({ kind: "handoff", reason: "TEST_HANDOFF" } as DecisionResult)));
  const decisionController = new AbortController();
  const prepareDecision = vi.fn(async (): Promise<AutomationDecisionSession> => ({ revision: "test-revision", rulesSnapshotId: "test-rules",
    signal: decisionController.signal, assertCurrent: () => {}, decide }));
  const service = new AutomationService({ pages: sessions, executor, journal, policy: (_id, mode) => mode === "standard"
    ? { effectiveMode: "standard", reason: "STANDARD_REQUEST" } : policy, prepareDecision, track: work => work() });
  const host = {
    sessions, executor, service,
    profileGet: (id: string) => ({ ...manager.getAutomationPolicy(id), ...policy }),
    tabScope: async (_id: string, page: Page) => [...scopes.values()].find(scope => pages.get(scope.tabId) === page)!,
  } as unknown as AutomationHost;
  const gateway = createAutomationGateway(host);
  const activityLog = new ActivityLog();
  const servers: Array<{ server: McpServer; close: ReturnType<typeof vi.spyOn> }> = [];
  const transport = new HttpTransport({ port: 0, authToken: TOKEN });
  await transport.start(() => {
    const { server } = createMultizenMcpServer({ profileManager: manager, browserDriver: driver, activityLog,
      automation: options.host === false ? undefined : gateway });
    servers.push({ server, close: vi.spyOn(server, "close") });
    return server;
  });
  const port = ((transport as unknown as { server: HttpServer }).server.address() as AddressInfo).port;
  cleanups.push(async () => {
    service.beginShutdown(); await service.drain();
    await transport.stop({ graceMs: 50 }); journal.close(); manager.close();
    const target = resolve(root);
    if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith("multizen-mcp-automation-")) throw new Error("Unexpected fixture cleanup path");
    rmSync(target, { recursive: true, force: true });
  });
  let sequence = 0;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => new Promise<any>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: {
      host: "127.0.0.1:0", authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream",
    } }, res => {
      let body = ""; res.setEncoding("utf8"); res.on("data", chunk => { body += chunk; });
      res.on("end", () => { try { expect(res.statusCode).toBe(200); const message = JSON.parse(body); if (message.error) reject(new Error(JSON.stringify(message.error))); else resolve(message.result); } catch (error) { reject(error); } });
    });
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: ++sequence, method, params }));
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await rpc("tools/call", { name, arguments: args });
    const data = JSON.parse(response.content.find((item: any) => item.type === "text").text);
    return { response, data };
  };
  return { rpc, call, manager, profile, driver, rawDriver, fallbackNavigate, service, gateway, executor, sessions, journal,
    activityLog, servers, transport, scopes, pages, addPage, first, writes, policy, prepareDecision, decide, borrowedRelease };
}

describe("MCP automation over real stateless HTTP and SDK server", () => {
  it("advertises stable ordinary and optional tools, with host-independent initialization guidance", async () => {
    const r = await fixture();
    const initialized = await r.rpc("initialize", { protocolVersion: "2024-11-05", clientInfo: { name: "automation-integration", version: "1" }, capabilities: {} });
    expect(initialized.instructions).toContain("needs_host");
    expect(initialized.instructions).toContain("NEVER require or call Jev");
    const first = (await r.rpc("tools/list")).tools;
    r.policy.effectiveMode = "jev";
    const second = (await r.rpc("tools/list")).tools;
    expect(second).toEqual(first);
    const names = first.map((tool: any) => tool.name);
    expect(names).toEqual(expect.arrayContaining([...AUTOMATION_TOOL_NAMES, "click", "type", "navigate", "evaluate_js", "new_tab", "list_tabs"]));
    expect(new Set(names).size).toBe(names.length);
    expect(first.find((tool: any) => tool.name === "browser_action").inputSchema.required).toEqual(["page_scope", "request_id", "action"]);
    expect(first.find((tool: any) => tool.name === "create_profile").inputSchema.properties).not.toHaveProperty("automation");
    expect(r.prepareDecision).not.toHaveBeenCalled();
  });

  it("rejects every automation consent spelling at create/update and ordinary edits preserve the UI setting", async () => {
    const r = await fixture();
    const count = r.manager.list().length;
    for (const name of ["create_profile", "update_profile"]) {
      for (const field of ["automation", "automationRevision", "automation_config", "automation_revision", "jevEnabled", "jev_enabled"]) {
        const { response, data } = await r.call(name, { name: "must-not-save", ...(name === "update_profile" ? { profile_id: r.profile.id } : {}), [field]: { jevEnabled: true } });
        expect(response.isError).toBe(true); expect(data.error.code).toBe("AUTOMATION_POLICY_UI_ONLY");
      }
    }
    expect(r.manager.list()).toHaveLength(count);
    expect(r.manager.get(r.profile.id)?.name).toBe("MCP fixture");
    const created = await r.call("create_profile", { name: "ordinary-created" });
    expect(created.response.isError).not.toBe(true);
    expect(r.manager.getAutomationPolicy(created.data.id).config.jevEnabled).toBe(false);
    const updated = await r.call("update_profile", { profile_id: r.profile.id, name: "renamed" });
    expect(updated.response.isError).not.toBe(true);
    expect(r.manager.getAutomationPolicy(r.profile.id)).toMatchObject({ config: { jevEnabled: true }, revision: 1 });
  });

  it("missing-key run hands off without a model and ordinary snapshot/action continue on the same scope", async () => {
    const r = await fixture();
    const scope = wireScope(r.first.scope);
    const run = await r.call("browser_run", { page_scope: scope, request_id: "without-key", goal: "Complete fixture" });
    expect(run.response.isError).not.toBe(true);
    expect(run.data).toMatchObject({ state: "needs_host", reason: "JEV_KEY_MISSING", effective_mode: "standard", page_scope: scope,
      handoff: { next: "continue_with_standard_tools", automatic_replay_allowed: false } });
    expect(run.data.snapshot.page_scope).toEqual(scope);
    expect(r.prepareDecision).not.toHaveBeenCalled();
    const observed = await r.call("browser_snapshot", { profile_id: r.profile.id });
    expect(observed.data.page_scope).toEqual(scope);
    const action = await r.call("browser_action", { page_scope: scope, request_id: "ordinary-action", action: { op: "fill", target: { ref: "r1", snapshot_id: "snapshot-2" }, text: "local value" } });
    expect(action.data.state).toBe("succeeded");
    expect(r.writes.at(-1)).toMatchObject({ tab: r.first.scope.tabId, op: "fill", value: "local value" });
    expect(r.prepareDecision).not.toHaveBeenCalled();
  });

  it("temporary HTTP server disposal leaves one host-owned job alive across status and duplicate POSTs", async () => {
    const waiting = deferred<DecisionResult>({ kind: "handoff", reason: "TEST_CLEANUP" });
    let signal!: AbortSignal;
    const r = await fixture({ jev: true, decide: async (_input, context) => { signal = context.signal; context.beforeRequest(); return waiting.promise; } });
    const args = { page_scope: wireScope(r.first.scope), request_id: "persistent-job", goal: "Wait for controlled decision" };
    const submitted = await r.call("browser_run", args);
    await vi.waitFor(() => expect(r.decide).toHaveBeenCalledOnce());
    const firstServer = r.servers.at(-1)!;
    await vi.waitFor(() => expect(firstServer.close).toHaveBeenCalled());
    expect(signal.aborted).toBe(false);
    const status = await r.call("browser_job_status", { profile_id: r.profile.id, job_id: submitted.data.job_id, wait_ms: 0 });
    expect(status.data).toMatchObject({ state: "running", job_id: submitted.data.job_id });
    const byRequest = await r.call("browser_job_status", { profile_id: r.profile.id, request_id: args.request_id });
    expect(byRequest.data.job_id).toBe(submitted.data.job_id);
    const duplicate = await r.call("browser_run", args);
    expect(duplicate.data.job_id).toBe(submitted.data.job_id);
    expect(r.prepareDecision).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(false);
    waiting.resolve({ kind: "handoff", reason: "INPUT_REQUIRED" });
    const final = await r.call("browser_job_status", { profile_id: r.profile.id, job_id: submitted.data.job_id, wait_ms: 1000 });
    expect(final.data).toMatchObject({ state: "needs_host", reason: "INPUT_REQUIRED" });
    expect(r.service.locks.isBusy(r.profile.id)).toBe(false);
  });

  it("rejects a job query without an identity before querying the service", async () => {
    const r = await fixture();
    const status = vi.spyOn(r.service, "jobStatus");
    const result = await r.call("browser_job_status", { profile_id: r.profile.id });
    expect(result.response.isError).toBe(true);
    expect(result.data.error.code).toBe("INVALID_INPUT");
    expect(status).not.toHaveBeenCalled();
  });

  it("rejects incomplete select/assert/expected semantics before any browser or model work", async () => {
    const r = await fixture({ jev: true });
    const scope = wireScope(r.first.scope);
    for (const action of [
      { op: "select_option", target: { ref: "r1" } },
      { op: "select_option", target: { ref: "r1" }, value: "one", label: "One" },
      { op: "assert", assertion: { kind: "title" } },
      { op: "assert", assertion: { kind: "value", target: { ref: "r1" }, contains: "" } },
    ]) {
      const result = await r.call("browser_action", { page_scope: scope, request_id: "invalid-semantics", action });
      expect(result.data.error.code).toBe("INVALID_INPUT");
    }
    for (const expected of [
      { type: "visible" }, { type: "url_path_prefix", value: "" },
      { type: "text_equals", target: { label: "Result" }, value_key: "missing" },
      { type: "visible", target: { label: "Result", css: "#result" } },
      { type: "visible", target: { role: "status", name: "Result", exact: false } },
    ]) {
      const result = await r.call("browser_run", { page_scope: scope, request_id: "invalid-expected", goal: "Complete the fixture", expected });
      expect(result.data.error.code).toBe("INVALID_INPUT");
    }
    expect(r.executor.execute).not.toHaveBeenCalled();
    expect(r.executor.snapshot).not.toHaveBeenCalled();
    expect(r.prepareDecision).not.toHaveBeenCalled();
    expect(r.journal.list()).toHaveLength(0);
  });

  it("validates action schemas before dispatch and converts only protocol field names", async () => {
    const r = await fixture();
    const scope = wireScope(r.first.scope);
    const cases = [
      { action: { op: "fill", target: { ref: "r1" } } },
      { action: { op: "click", target: { ref: "r1", locator: { kind: "css", value: "button" } } } },
      { action: { op: "press_key", target: { ref: "r1" }, key: "Enter", arbitraryScript: "bad" } },
      { page_scope: { ...scope, arbitrary: true }, action: { op: "click", target: { ref: "r1" } } },
    ];
    for (const [index, fields] of cases.entries()) {
      const result = await r.call("browser_action", { page_scope: scope, request_id: `bad-${index}`, ...fields });
      expect(result.response.isError).toBe(true); expect(result.data.error.code).toBe("INVALID_INPUT");
    }
    expect(r.executor.execute).not.toHaveBeenCalled();
    const result = await r.call("browser_batch", { page_scope: scope, request_id: "wire-fields", actions: [
      { op: "fill", target: { ref: "r1", snapshot_id: "snapshot-1" }, text: "text_value_kept" },
      { op: "wait_for", timeout_ms: 5, assertion: { kind: "value", target: { frame_id: "frame-main", locator: { kind: "testId", value: "first_name" } }, equals: "case_sensitive_value" } },
    ] });
    expect(result.response.isError).not.toBe(true);
    expect(r.executor.execute.mock.calls[0]?.[1]).toEqual({ op: "fill", target: { ref: "r1", snapshotId: "snapshot-1" }, text: "text_value_kept" });
    expect(r.executor.execute.mock.calls[1]?.[1]).toMatchObject({ op: "wait_for", timeoutMs: 5,
      assertion: { target: { frameId: "frame-main", locator: { kind: "testId", value: "first_name" } }, equals: "case_sensitive_value" } });
    expect(result.data.page_scope).toEqual(scope);
    expect(result.data.completed_actions[0]).toHaveProperty("operation_id");
    expect(result.data.completed_actions[0]).not.toHaveProperty("operationId");
  });

  it("keeps caller value keys intact and ignores a late model action after explicit cancellation", async () => {
    const waiting = deferred<DecisionResult>({ kind: "handoff", reason: "TEST_CLEANUP" });
    let requestSignal!: AbortSignal;
    const r = await fixture({ jev: true, decide: async (_input, context) => { requestSignal = context.signal; context.beforeRequest(); return waiting.promise; } });
    const submitted = await r.call("browser_run", { page_scope: wireScope(r.first.scope), request_id: "cancel-over-http",
      goal: "Enter supplied first name", values: { first_name: { value: "synthetic_person", exposure: "local" } },
      budget: { max_actions: 2, max_seconds: 10, max_model_calls: 3 } });
    await vi.waitFor(() => expect(r.decide).toHaveBeenCalledOnce());
    expect(r.decide.mock.calls[0]?.[0].values).toEqual({ first_name: { value: "synthetic_person", exposure: "local" } });
    const cancelled = await r.call("browser_job_cancel", { profile_id: r.profile.id, job_id: submitted.data.job_id });
    expect(cancelled.data.state).toBe("cancelling");
    expect(requestSignal.aborted).toBe(true);
    expect(r.service.locks.isBusy(r.profile.id)).toBe(true);
    waiting.resolve({ kind: "action", action: { op: "click", target: { ref: "r1" } } });
    const final = await r.call("browser_job_status", { profile_id: r.profile.id, job_id: submitted.data.job_id, wait_ms: 1000 });
    expect(final.data).toMatchObject({ state: "cancelled", reason: "CANCELLED" });
    expect(r.executor.execute).not.toHaveBeenCalled();
    expect(r.service.locks.isBusy(r.profile.id)).toBe(false);
  });

  it("all legacy writers use the same environment lock and rejected calls never reach a browser", async () => {
    vi.stubEnv("MULTIZEN_MCP_ALLOW_RAW_CDP", "1");
    const r = await fixture();
    const lock = r.service.locks.acquire(r.profile.id, "held-by-host-job");
    const operations = [
      ["click", { selector: "button" }], ["type", { selector: "input", text: "secret" }],
      ["navigate", { url: "https://fixture.test/next" }], ["evaluate_js", { expression: "document.title" }],
      ["cdp_send", { method: "Page.getFrameTree" }], ["set_cookies", { cookies: [{ name: "session", value: "secret", url: "https://fixture.test" }] }],
      ["new_tab", { url: "https://fixture.test/new" }], ["activate_tab", { target_id: r.first.scope.tabId }], ["close_tab", { target_id: r.first.scope.tabId }],
    ] as const;
    try {
      for (const [name, args] of operations) {
        const result = await r.call(name, { profile_id: r.profile.id, page_scope: wireScope(r.first.scope), request_id: `locked-${name}`, ...args });
        expect(result.response.isError, name).toBe(true); expect(result.data.error.code, name).toBe("ENVIRONMENT_BUSY");
      }
      expect(r.writes).toEqual([]); expect(r.rawDriver).not.toHaveBeenCalled(); expect(r.executor.execute).not.toHaveBeenCalled();
    } finally { lock.release(); }
    expect((await r.call("click", { profile_id: r.profile.id, selector: "button", request_id: "unlocked" })).data).toEqual({ ok: true });
  });

  it("requires explicit selection with several tabs, rejects stale or conflicting scopes and preserves the selected page", async () => {
    const r = await fixture();
    const other = r.addPage();
    for (const [name, fields] of [["click", { selector: "button" }], ["type", { selector: "input", text: "value" }],
      ["navigate", { url: "https://fixture.test/next" }], ["evaluate_js", { expression: "1" }], ["new_tab", {}]] as const) {
      const result = await r.call(name, { profile_id: r.profile.id, ...fields });
      expect(result.data.error.code, name).toBe("TAB_REQUIRED");
    }
    expect(r.writes).toEqual([]);
    const stale = await r.call("navigate", { profile_id: r.profile.id, page_scope: { ...wireScope(r.first.scope), launch_generation: "old-launch" }, url: "https://fixture.test/next" });
    expect(stale.data.error.code).toBe("ENVIRONMENT_CHANGED");
    const conflicting = await r.call("click", { profile_id: r.profile.id, page_scope: wireScope(r.first.scope), tab_id: other.scope.tabId, selector: "button" });
    expect(conflicting.data.error.code).toBe("ENVIRONMENT_CHANGED");
    await r.call("navigate", { profile_id: r.profile.id, tab_id: r.first.scope.tabId, request_id: "chosen-tab", url: "https://fixture.test/chosen" });
    expect(r.writes).toEqual([{ tab: r.first.scope.tabId, op: "navigate", value: "https://fixture.test/chosen" }]);
    expect(other.page.url()).toBe("https://fixture.test/start");
    expect(r.fallbackNavigate).not.toHaveBeenCalled();
  });

  it("preserves legacy camelCase result fields and user evaluation object keys", async () => {
    const r = await fixture();
    const tabs = await r.call("list_tabs", { profile_id: r.profile.id });
    expect(tabs.data.targetInfos[0]).toMatchObject({ targetId: r.first.scope.tabId, page_scope: wireScope(r.first.scope) });
    const evaluated = await r.call("evaluate_js", { profile_id: r.profile.id, request_id: "eval-compat", expression: "fixture output" });
    expect(evaluated.data.result.value).toEqual({ userName: "result", nestedObject: { targetId: "domain-id" } });
    const created = await r.call("new_tab", { profile_id: r.profile.id, request_id: "new-compat", url: "https://fixture.test/new" });
    expect(created.data).toHaveProperty("targetId", "tab-2");
    expect(created.data.page_scope.tab_id).toBe("tab-2");
    expect(created.data).not.toHaveProperty("target_id");
  });

  it("successful legacy writes stay on the chosen page even after another tab opens", async () => {
    const r = await fixture();
    const other = r.addPage();
    const scoped = { profile_id: r.profile.id, page_scope: wireScope(r.first.scope) };
    await r.call("type", { ...scoped, request_id: "bound-type", selector: "input", text: "fixed-page" });
    await r.call("evaluate_js", { ...scoped, request_id: "bound-evaluate", expression: "fixture" });
    await r.call("set_cookies", { ...scoped, request_id: "bound-cookie", cookies: [{ name: "a", value: "b", url: "https://fixture.test" }] });
    await r.call("activate_tab", { ...scoped, request_id: "bound-activate", target_id: r.first.scope.tabId });
    const created = await r.call("new_tab", { ...scoped, request_id: "bound-new", url: "https://fixture.test/new" });
    expect(created.data.targetId).toBe("tab-3");
    await r.call("click", { ...scoped, request_id: "bound-after-new", selector: "button" });
    await r.call("close_tab", { ...scoped, request_id: "bound-close", target_id: r.first.scope.tabId });
    expect(r.writes.filter(write => write.op !== "navigate").every(write => write.tab === r.first.scope.tabId)).toBe(true);
    expect(r.writes.map(write => write.op)).toEqual(expect.arrayContaining(["type", "evaluate", "set_cookies", "click", "close_tab"]));
    expect(other.page.close).not.toHaveBeenCalled(); expect(other.page.bringToFront).not.toHaveBeenCalled();
    expect(r.scopes.has(other.scope.tabId)).toBe(true);
  });

  it("rejects conflicting tab_id and legacy target_id rather than activating a different target", async () => {
    const r = await fixture();
    const other = r.addPage();
    const result = await r.call("activate_tab", { profile_id: r.profile.id, tab_id: r.first.scope.tabId, target_id: other.scope.tabId, request_id: "conflicting-target" });
    expect(result.response.isError).toBe(true);
    expect(result.data.error.code).toBe("ENVIRONMENT_CHANGED");
    expect(r.writes).toEqual([]);
  });

  it("binds allowed raw CDP to the explicitly selected page and keeps protocol-native keys", async () => {
    vi.stubEnv("MULTIZEN_MCP_ALLOW_RAW_CDP", "1");
    const r = await fixture();
    r.addPage();
    const result = await r.call("cdp_send", { profile_id: r.profile.id, tab_id: r.first.scope.tabId,
      request_id: "scoped-cdp", method: "Page.getFrameTree" });
    expect(result.response.isError).not.toBe(true);
    expect(r.rawDriver).not.toHaveBeenCalled();
    expect(r.writes).toEqual([{ tab: r.first.scope.tabId, op: "cdp", value: { method: "Page.getFrameTree", params: undefined } }]);
    expect(result.data).toEqual({ targetId: r.first.scope.tabId, frameTree: { frameId: "f1" } });
  });

  it("keeps raw CDP opt-in and security gates in force with the automation gateway", async () => {
    const r = await fixture();
    vi.stubEnv("MULTIZEN_MCP_ALLOW_RAW_CDP", "0");
    expect((await r.rpc("tools/list")).tools.map((tool: any) => tool.name)).not.toContain("cdp_send");
    expect((await r.call("cdp_send", { profile_id: r.profile.id, method: "Page.getFrameTree" })).data.error.code).toBe("FORBIDDEN");
    vi.stubEnv("MULTIZEN_MCP_ALLOW_RAW_CDP", "1");
    expect((await r.call("cdp_send", { profile_id: r.profile.id, method: "Storage.getCookies" })).data.error.code).toBe("FORBIDDEN");
    expect((await r.call("cdp_send", { profile_id: r.profile.id, method: "Target.activateTarget", params: { targetId: "other" } })).data.error.code).toBe("RAW_CDP_UNSCOPED");
    expect((await r.call("navigate", { profile_id: r.profile.id, url: "file:///sensitive" })).data.error.code).toBe("FORBIDDEN");
    expect(r.writes).toEqual([]); expect(r.rawDriver).not.toHaveBeenCalled();
  });

  it("redacts task payloads, nested action values, cookies and provider diagnostics from ActivityLog and errors", async () => {
    const r = await fixture();
    const goal = "SYNTHETIC_GOAL_SECRET"; const value = "SYNTHETIC_VALUE_SECRET"; const key = "SYNTHETIC_KEY_SECRET";
    await r.call("browser_run", { page_scope: wireScope(r.first.scope), request_id: "redact-run", goal, values: { first_name: { value, exposure: "local" } } });
    await r.call("browser_action", { page_scope: wireScope(r.first.scope), request_id: "redact-action", action: { op: "fill", target: { ref: "r1" }, text: value } });
    await r.call("type", { profile_id: r.profile.id, selector: "input", text: value, request_id: "redact-type" });
    await r.call("set_cookies", { profile_id: r.profile.id, request_id: "redact-cookie", cookies: [{ name: "s", value: key, url: "https://fixture.test" }] });
    r.executor.snapshot.mockRejectedValueOnce(new Error(`Provider failure ${goal} ${value} Authorization: Bearer ${key}`));
    const failed = await r.call("browser_snapshot", { profile_id: r.profile.id });
    expect(failed.response.isError).toBe(true);
    for (const secret of [goal, value, key]) {
      expect(JSON.stringify(r.activityLog.recent()), "activity log").not.toContain(secret);
      expect(JSON.stringify(failed.response), "tool error").not.toContain(secret);
      expect(JSON.stringify(r.journal.list()), "journal metadata").not.toContain(secret);
    }
  });

  it("absence of an automation host keeps ordinary legacy tools usable and returns explicit handoff", async () => {
    const r = await fixture({ host: false });
    const result = await r.call("browser_run", { page_scope: wireScope(r.first.scope), request_id: "no-host", goal: "Continue" });
    expect(result.response.isError).not.toBe(true);
    expect(result.data).toMatchObject({ state: "needs_host", effective_mode: "standard", reason: "AUTOMATION_HOST_UNAVAILABLE" });
    expect((await r.call("navigate", { profile_id: r.profile.id, url: "https://fixture.test/ordinary" })).data).toEqual({ url: "https://fixture.test/ordinary" });
    expect(r.fallbackNavigate).toHaveBeenCalledOnce();
  });
});
