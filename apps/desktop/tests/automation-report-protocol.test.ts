import { afterEach, describe, expect, it, vi } from "vitest";
import { request, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { ProfileManager } from "../../../packages/profile-manager/src/ProfileManager";
import { createMultizenMcpServer } from "../../../packages/mcp-server/src/server";
import { HttpTransport } from "../../../packages/mcp-server/src/HttpTransport";
import { MockBrowserDriver } from "../../../packages/mcp-server/src/MockBrowserDriver";
import { ActivityLog } from "../../../packages/mcp-server/src/ActivityLog";
import { AUTOMATION_SCHEMAS, AUTOMATION_TOOLS, AUTOMATION_REPORT_TOOL_NAMES, GetReportSchema, MAX_REPORT_RESPONSE_BYTES } from "../../../packages/mcp-server/src/automation";
import { createAutomationGateway } from "../src/main/automation/AutomationMcpGateway";
import type { AutomationHost } from "../src/main/automation/AutomationHost";

type ToolName = keyof typeof AUTOMATION_SCHEMAS;
const validator = new AjvJsonSchemaValidator();
const validators = Object.fromEntries(AUTOMATION_TOOLS.map(tool => [tool.name, validator.getValidator(tool.inputSchema)]));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

function both(name: ToolName, input: unknown, accepted: boolean) {
  expect(validators[name]!(input).valid, `${name}: advertised schema`).toBe(accepted);
  expect(AUTOMATION_SCHEMAS[name].safeParse(input).success, `${name}: runtime schema`).toBe(accepted);
}

function reportHost() {
  const reports = {
    getReport: vi.fn((input: any) => ({ report_id: input.report_id ?? "report-1", snapshot_id: "snapshot-1", partial: false,
      summary: { task_id: input.task_id ?? null, scope: "operation", state: "succeeded" },
      timings: { browser_execution_ms: 42, client_end_to_end_ms: null },
      decisions: { availability: "not_applicable", total_count: 0, returned_count: 0, items: [] } })),
    listTasks: vi.fn(() => ({ items: [], next_cursor: null })),
    trace: vi.fn(() => ({ items: [], next_cursor: null, snapshot_id: "snapshot-1" })),
    task: vi.fn(() => ({ task_id: "task-1", state: "running" })),
  };
  const service = { scope: vi.fn(async (_id: string, _tab: string, scope: unknown) => scope),
    snapshot: vi.fn(async () => ({ snapshotId: "snap" })), actions: vi.fn(async () => ({ state: "succeeded" })),
    run: vi.fn(async () => ({ job_id: "job-1" })), legacy: vi.fn(async () => ({ ok: true })) };
  const forbidden = vi.fn(() => { throw new Error("Report query attempted live browser/model work"); });
  const host = { reports, service, assertReportProfile: vi.fn(), sessions: { borrow: forbidden, listPages: forbidden }, credentials: { withCredential: forbidden }, executor: { execute: forbidden } } as unknown as AutomationHost;
  return { host, reports, service, forbidden, gateway: createAutomationGateway(host) };
}

async function httpFixture(withHost = true) {
  const fixture = reportHost();
  const manager = { list: () => [], get: () => undefined } as unknown as ProfileManager;
  const driver = new MockBrowserDriver();
  const activityLog = new ActivityLog();
  const transport = new HttpTransport({ port: 0, authToken: "report-test-token" });
  await transport.start(() => createMultizenMcpServer({ profileManager: manager, browserDriver: driver, activityLog,
    automation: withHost ? fixture.gateway : undefined }).server);
  const port = ((transport as unknown as { server: HttpServer }).server.address() as AddressInfo).port;
  cleanups.push(() => transport.stop({ graceMs: 50 }));
  let sequence = 0;
  const rpc = (method: string, params: Record<string, unknown>, token = "report-test-token") => new Promise<any>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: {
      host: "127.0.0.1:0", authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream",
    } }, res => {
      let body = ""; res.setEncoding("utf8"); res.on("data", chunk => { body += chunk; });
      res.on("end", () => { try { resolve({ status: res.statusCode, body: res.statusCode === 200 ? JSON.parse(body) : body }); } catch (error) { reject(error); } });
    });
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: ++sequence, method, params }));
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await rpc("tools/call", { name, arguments: args });
    expect(response.status).toBe(200);
    expect(response.body.error).toBeUndefined();
    const result = response.body.result;
    return { result, data: JSON.parse(result.content.find((item: any) => item.type === "text").text) };
  };
  return { ...fixture, rpc, call, activityLog };
}

describe("single automation report MCP schemas", () => {
  it("requires exactly one stable target in both validators", () => {
    for (const field of ["task_id", "operation_id", "job_id", "report_id"]) {
      both("automation_get_report", { [field]: "target-1" }, true);
      both("automation_get_report", { [field]: "" }, false);
      both("automation_get_report", { [field]: "x".repeat(129) }, false);
    }
    both("automation_get_report", {}, false);
    both("automation_get_report", { task_id: "task", operation_id: "op" }, false);
    both("automation_get_report", { report_id: "report", job_id: "job" }, false);
    both("automation_get_report", { task_id: "task", sql: "select *" }, false);
    both("automation_get_report", { task_id: "task", profile_id: "profile", include: ["timings", "decisions"], detail_limit: 200 }, true);
    expect(GetReportSchema.parse({ task_id: "task" })).toEqual({ task_id: "task", include: ["summary", "timings", "analysis", "decisions"], detail_limit: 50 });
  });

  it("bounds report payload requests and trace continuation inputs", () => {
    for (const detail_limit of [0, 201, 1.5]) both("automation_get_report", { task_id: "task", detail_limit }, false);
    both("automation_get_report", { task_id: "task", include: [] }, false);
    both("automation_get_report", { task_id: "task", include: ["raw_credentials"] }, false);
    both("automation_trace", { snapshot_id: "snapshot", event_types: ["decision"], decision_id: "decision", cursor: "cursor", limit: 200 }, true);
    both("automation_trace", { snapshot_id: "snapshot", task_id: "task" }, false);
    both("automation_trace", { job_id: "job" }, false);
    both("automation_trace", { report_id: "report", event_types: ["invalid"] }, false);
    both("automation_trace", { report_id: "report", cursor: "x".repeat(4097) }, false);
    both("automation_trace", { report_id: "report", limit: 201 }, false);
  });

  it("keeps list filters and conditional lifecycle fields strict", () => {
    both("automation_list_tasks", { profile_id: "p", from: "2026-12-02T00:00:00+08:00", to: "2026-12-03T00:00:00Z", mode: "mixed", state: "interrupted" }, true);
    both("automation_list_tasks", { from: "2026-12-02" }, false);
    both("automation_list_tasks", { mode: "enable_jev" }, false);
    both("automation_list_tasks", { limit: 201 }, false);
    const base = { profile_id: "profile", request_id: "request" };
    both("automation_task", { ...base, action: "begin" }, true);
    both("automation_task", { ...base, action: "begin", task_id: "task" }, false);
    both("automation_task", { ...base, action: "finish" }, false);
    both("automation_task", { ...base, action: "finish", task_id: "task", declared_result: "succeeded", client_timing: { duration_ms: 200, scope: "client_end_to_end" } }, true);
    both("automation_task", { ...base, action: "finish", task_id: "task", client_timing: { duration_ms: -1, scope: "client_end_to_end" } }, false);
    both("automation_task", { ...base, action: "abort", task_id: "task" }, true);
    both("automation_task", { ...base, action: "abort", task_id: "task", declared_result: "failed" }, false);
    both("automation_task", { ...base, action: "begin", client_timing: { duration_ms: 20, scope: "client_end_to_end" } }, false);
    both("automation_task", { ...base, action: "begin", title: "Unbounded raw secret task input" }, false);
  });

  it("advertises report queries as read-only without misclassifying task lifecycle", () => {
    for (const name of AUTOMATION_REPORT_TOOL_NAMES) expect(AUTOMATION_TOOLS.find(tool => tool.name === name)?.annotations)
      .toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(AUTOMATION_TOOLS.find(tool => tool.name === "automation_task")?.annotations?.readOnlyHint).toBe(false);
  });
});

describe("report gateway and authenticated MCP transport", () => {
  it("returns query service results without touching live environments or renaming stored detail keys", async () => {
    const f = reportHost();
    const payload = { report_id: "report", preservedFields: { externalRequestId: "identifier" } };
    f.reports.getReport.mockReturnValueOnce(payload as any);
    expect(await f.gateway.call("automation_get_report", { operation_id: "op", profile_id: "p" })).toEqual(payload);
    expect(f.reports.getReport).toHaveBeenCalledWith({ operation_id: "op", profile_id: "p", include: ["summary", "timings", "analysis", "decisions"], detail_limit: 50 });
    await f.gateway.call("automation_list_tasks", { profile_id: "p" });
    await f.gateway.call("automation_trace", { snapshot_id: "snap", event_types: ["decision"] });
    await f.gateway.call("automation_task", { action: "begin", profile_id: "p", request_id: "r" });
    expect(f.forbidden).not.toHaveBeenCalled();
    expect(f.service.scope).not.toHaveBeenCalled();
  });

  it("reports an unavailable analytics store without touching the ordinary executor", async () => {
    const f = reportHost();
    const host = { ...f.host, reports: undefined } as unknown as AutomationHost;
    const gateway = createAutomationGateway(host);
    await expect(gateway.call("automation_get_report", { operation_id: "op" })).rejects.toMatchObject({ code: "AUTOMATION_REPORTS_UNAVAILABLE" });
    expect(f.forbidden).not.toHaveBeenCalled();
  });

  it("passes an explicit task context only to the requested browser operation", async () => {
    const f = reportHost();
    const page_scope = { service_generation: "s", profile_id: "p", launch_generation: "l", tab_id: "t" };
    const task_context = { task_id: "task-1", case_attempt_id: "case-1" };
    const expected = { taskId: "task-1", caseAttemptId: "case-1" };
    await f.gateway.call("browser_action", { page_scope, request_id: "one", task_context, action: { op: "click", target: { ref: "r" } } });
    expect(f.service.actions.mock.calls[0]?.[4]).toEqual(expected);
    await f.gateway.call("browser_batch", { page_scope, request_id: "batch", task_context, actions: [{ op: "scroll", y: 2 }] });
    expect(f.service.actions.mock.calls[1]?.[4]).toEqual(expected);
    await f.gateway.call("browser_snapshot", { profile_id: "p", page_scope, task_context });
    expect(f.service.snapshot.mock.calls[0]?.[2]).toEqual(expected);
    await f.gateway.call("browser_run", { page_scope, request_id: "run", goal: "Fixture", task_context });
    expect(f.service.run.mock.calls[0]?.[0]).toMatchObject({ taskContext: expected });
    await f.gateway.call("browser_action", { page_scope, request_id: "ordinary", action: { op: "scroll", y: 2 } });
    expect(f.service.actions.mock.calls[2]?.[4]).toBeUndefined();
    await expect(f.gateway.call("browser_action", { page_scope, request_id: "bad-context", task_context: { task_id: "task", profile_id: "foreign" }, action: { op: "scroll", y: 2 } })).rejects.toThrow();
  });

  it("carries the same task through legacy navigation, typing, clicking and extraction", async () => {
    const f = reportHost();
    const page_scope = { service_generation: "s", profile_id: "p", launch_generation: "l", tab_id: "t" };
    const args = { profile_id: "p", page_scope, request_id: "legacy", task_context: { task_id: "task" } };
    const fallback = vi.fn(async () => ({ unexpected: true }));
    await f.gateway.legacy("navigate", { ...args, url: "https://fixture.test" }, fallback);
    await f.gateway.legacy("type", { ...args, selector: "input", text: "private-local-value" }, fallback);
    expect(f.service.legacy.mock.calls.map((call: any[]) => call[5])).toEqual([{ taskId: "task" }, { taskId: "task" }]);
    await f.gateway.legacy("click", { ...args, selector: "button" }, fallback);
    expect(f.service.actions.mock.calls[0]?.[4]).toEqual({ taskId: "task" });
    await f.gateway.legacy("extract", args, fallback);
    expect(f.service.snapshot.mock.calls[0]?.[2]).toEqual({ taskId: "task" });
    await expect(f.gateway.legacy("close_profile", args, fallback)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(fallback).not.toHaveBeenCalled();
    expect(f.forbidden).not.toHaveBeenCalled();
  });

  it("discovers tools and returns identical structured and text data over actual HTTP", async () => {
    const f = await httpFixture();
    const tools = (await f.rpc("tools/list", {})).body.result.tools;
    expect(tools.find((tool: any) => tool.name === "automation_get_report").annotations.readOnlyHint).toBe(true);
    const navigationSchema = tools.find((tool: any) => tool.name === "navigate").inputSchema;
    expect(navigationSchema.properties.task_context.required).toEqual(["task_id"]);
    const validateNavigation = validator.getValidator(navigationSchema);
    expect(validateNavigation({ profile_id: "p", url: "https://fixture.test", task_context: { task_id: "task" } }).valid).toBe(true);
    expect(validateNavigation({ profile_id: "p", url: "https://fixture.test", task_context: { task_id: "" } }).valid).toBe(false);
    for (const name of ["create_profile", "delete_profile", "launch_profile", "close_profile"])
      expect(tools.find((tool: any) => tool.name === name).inputSchema.properties).not.toHaveProperty("task_context");
    for (const [name, args] of [["automation_get_report", { operation_id: "op" }], ["automation_list_tasks", {}], ["automation_trace", { snapshot_id: "snap" }]] as const) {
      const response = await f.call(name, args);
      expect(response.result.isError).not.toBe(true);
      expect(response.result.structuredContent).toEqual(response.data);
      expect(Buffer.byteLength(response.result.content[0].text, "utf8")).toBeLessThanOrEqual(MAX_REPORT_RESPONSE_BYTES);
    }
    expect(f.forbidden).not.toHaveBeenCalled();
    const lifecycle = await f.call("automation_task", { action: "begin", profile_id: "p", request_id: "r" });
    expect(lifecycle.result).not.toHaveProperty("structuredContent");
    expect(lifecycle.data.task_id).toBe("task-1");
  });

  it("rejects unauthenticated requests before querying the report store", async () => {
    const f = await httpFixture();
    const response = await f.rpc("tools/call", { name: "automation_get_report", arguments: { operation_id: "op" } }, "wrong-token");
    expect(response.status).toBe(401);
    expect(f.reports.getReport).not.toHaveBeenCalled();
  });

  it("returns safe errors for malformed queries, absent reports and oversized output", async () => {
    const f = await httpFixture();
    expect((await f.call("automation_get_report", { operation_id: "op", task_id: "task" })).data.error.code).toBe("INVALID_INPUT");
    expect(f.reports.getReport).not.toHaveBeenCalled();
    f.reports.getReport.mockImplementationOnce(() => { throw Object.assign(new Error("secret fixture path or provider body"), { code: "REPORT_NOT_FOUND" }); });
    const absent = await f.call("automation_get_report", { report_id: "missing" });
    expect(absent.data.error.code).toBe("REPORT_NOT_FOUND");
    expect(JSON.stringify(absent.result)).not.toContain("secret fixture");
    f.reports.getReport.mockReturnValueOnce({ unexpected: "界".repeat(MAX_REPORT_RESPONSE_BYTES) } as any);
    const oversized = await f.call("automation_get_report", { operation_id: "op" });
    expect(oversized.data.error.code).toBe("REPORT_RESPONSE_TOO_LARGE");
    expect(oversized.result.structuredContent).toBeUndefined();
    expect(f.activityLog.recent().at(-1)?.status).toBe("error");
    expect(JSON.stringify(f.activityLog.recent())).not.toContain("secret fixture");
  });

  it("does not invent a report or handoff result when no desktop report host exists", async () => {
    const f = await httpFixture(false);
    const result = await f.call("automation_get_report", { operation_id: "op" });
    expect(result.result.isError).toBe(true);
    expect(result.data.error.code).toBe("AUTOMATION_REPORTS_UNAVAILABLE");
    expect(result.data).not.toHaveProperty("effective_mode");
  });
});
