import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { chromium, type Browser } from "playwright-core";
import { JevTransport, type JevRequestTelemetry } from "../../../packages/browser-automation/src/jev/JevTransport";
import { JevDecisionProvider, type JevDecisionEvidence } from "../../../packages/browser-automation/src/jev/JevDecisionProvider";
import { composeJevRules, normalizeUserRuleBytes } from "../../../packages/browser-automation/src/rules/index";
import { PlaywrightExecutor } from "../../../packages/browser-automation/src/execution/PlaywrightExecutor";
import type { SnapshotRegistry } from "../../../packages/browser-automation/src/execution/SnapshotRegistry";
import type { AutomationPageProvider, BorrowedAutomationPage, ExecutionTelemetry, PageScope, PageSnapshot } from "../../../packages/browser-automation/src/execution/types";

const scope: PageScope = { profileId: "profile-fixture", serviceGeneration: "service-fixture", launchGeneration: "launch-fixture", tabId: "tab-fixture" };
const requestContext = () => ({ apiKey: "test-only-key-never-record", configurationRevision: "test-revision", signal: new AbortController().signal,
  deadline: Date.now() + 5_000, beforeRequest: vi.fn() });

describe("decision request report observations", () => {
  it("records one started/finished pair with measured monotonic time and actual model, never secret state", async () => {
    let mono = 10, utc = 1000;
    const records: JevRequestTelemetry[] = [];
    const transport = new JevTransport(async () => {
      mono = 42; utc = 500; // Wall clock correction cannot produce a negative duration.
      return Response.json({ model: "jev-actual", answers: {}, usage: { input_tokens: 3, output_tokens: 0 } });
    }, { now: () => utc, monotonicNow: () => mono });
    await transport.request({ secret: "private-state" }, {}, { ...requestContext(), onRequest: record => records.push(record) });
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ phase: "started", status: "pending", durationMs: null, startedAt: 1000, startedMonoMs: 10,
      usage: { inputTokens: null, outputTokens: null } });
    expect(records[1]).toMatchObject({ phase: "finished", status: "succeeded", httpStatus: 200, durationMs: 32, actualModel: "jev-actual",
      usage: { inputTokens: 3, outputTokens: 0 } });
    expect(records[1]!.requestId).toBe(records[0]!.requestId);
    expect(JSON.stringify(records)).not.toMatch(/private-state|test-only-key-never-record|authorization/);
  });

  it("does not invent token zeroes or an actual model when the provider omitted them", async () => {
    const records: JevRequestTelemetry[] = [];
    await new JevTransport(async () => Response.json({ answers: {} })).request({}, {}, { ...requestContext(), onRequest: e => records.push(e) });
    expect(records[1]).toMatchObject({ actualModel: null, usage: { inputTokens: null, outputTokens: null } });
  });

  it("excludes request construction, pending persistence, JSON parsing and usage observers from HTTP time", async () => {
    let mono = 0, utc = 1000;
    const advance = (ms: number) => { mono += ms; utc += ms; };
    const records: JevRequestTelemetry[] = [];
    const payload = JSON.stringify({ answers: {}, usage: { input_tokens: 1 }, marker: "parse-timing-fixture" });
    const parse = JSON.parse;
    vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
      if (text === payload) advance(30);
      return parse(text, reviver);
    });
    const transport = new JevTransport(async () => { advance(7); return new Response(payload); }, { now: () => utc, monotonicNow: () => mono });
    const c = requestContext();
    await transport.request({ toJSON() { advance(200); return {}; } }, {}, { ...c,
      onRequest: e => { records.push(e); if (e.phase === "started") advance(40); }, onUsage: () => advance(60) });
    expect(c.beforeRequest).toHaveBeenCalledOnce();
    expect(records[0]).toMatchObject({ startedMonoMs: 200, startedAt: 1200, status: "pending" });
    expect(records[1]).toMatchObject({ startedMonoMs: 240, startedAt: 1240, durationMs: 7, status: "succeeded" });
    expect(records[1]!.requestId).toBe(records[0]!.requestId);
    expect(mono).toBe(337);
  });

  it.each(["raw", "trimmed", "embedded"] as const)("does not leak a credential echoed as a %s model ID", async form => {
    const key = "  SYNTHETIC-CREDENTIAL-DO-NOT-RECORD  ";
    const candidate = form === "raw" ? key : form === "trimmed" ? key.trim() : `jev-${key.trim()}-response`;
    const records: JevRequestTelemetry[] = [], usages: unknown[] = [];
    const result = await new JevTransport(async () => Response.json({ model: candidate, answers: {}, usage: { input_tokens: 1 } }))
      .request({}, {}, { ...requestContext(), apiKey: key, onRequest: e => records.push(e), onUsage: u => usages.push(u) });
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({ status: "succeeded", actualModel: null });
    expect(result).not.toHaveProperty("model");
    expect(JSON.stringify({ records, usages, result })).not.toContain(key.trim());
    expect(usages).toEqual([{ inputTokens: 1 }]);
  });

  it("does not admit or retry an unserializable request as a network attempt", async () => {
    const circular: { self?: unknown } = {}; circular.self = circular;
    const fetch = vi.fn(), onRequest = vi.fn(), c = requestContext();
    await expect(new JevTransport(fetch).request(circular, {}, { ...c, onRequest })).rejects.toThrow("JEV_REQUEST_REJECTED");
    expect(fetch).not.toHaveBeenCalled(); expect(onRequest).not.toHaveBeenCalled(); expect(c.beforeRequest).not.toHaveBeenCalled();
  });

  it("retains valid token usage when a successful HTTP response contains an invalid decision", async () => {
    const records: JevRequestTelemetry[] = [], onUsage = vi.fn();
    const transport = new JevTransport(async () => Response.json({ answers: null, usage: { input_tokens: 7, output_tokens: 2 } }));
    await expect(transport.request({}, {}, { ...requestContext(), onRequest: e => records.push(e), onUsage })).rejects.toThrow("INVALID_DECISION");
    expect(records[1]).toMatchObject({ status: "failed", httpStatus: 200, errorCode: "INVALID_DECISION", usage: { inputTokens: 7, outputTokens: 2 } });
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 7, outputTokens: 2 });
  });

  it("retains valid usage on an HTTP error without exposing the remote error text", async () => {
    const records: JevRequestTelemetry[] = [], onUsage = vi.fn();
    const transport = new JevTransport(async () => Response.json({ message: "secret remote text", usage: { input_tokens: 9, output_tokens: -1 } }, { status: 400 }));
    await expect(transport.request({}, {}, { ...requestContext(), onRequest: e => records.push(e), onUsage })).rejects.toThrow("JEV_REQUEST_REJECTED");
    expect(records[1]).toMatchObject({ status: "failed", httpStatus: 400, usage: { inputTokens: 9, outputTokens: null } });
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 9, outputTokens: undefined });
    expect(JSON.stringify(records)).not.toContain("secret remote text");
  });

  it("records each retry separately and finishes its timing before backoff", async () => {
    const records: JevRequestTelemetry[] = [];
    const fetch = vi.fn().mockImplementationOnce(async () => new Response("rate limited", { status: 429, headers: { "retry-after": "0.03" } }))
      .mockImplementationOnce(async () => Response.json({ answers: {} }));
    let mono = 0;
    await new JevTransport(fetch, { monotonicNow: () => mono++ }).request({}, {}, { ...requestContext(), onRequest: e => records.push(e) });
    expect(records.map(e => [e.phase, e.attemptIndex, e.status])).toEqual([
      ["started", 0, "pending"], ["finished", 0, "failed"], ["started", 1, "pending"], ["finished", 1, "succeeded"],
    ]);
    expect(records[0]!.requestId).not.toBe(records[2]!.requestId);
    expect(records[1]!.durationMs).toBe(1);
    expect(records[3]!.durationMs).toBe(1);
  });

  it("recording and usage callback failures cannot retry a successful request", async () => {
    const fetch = vi.fn(async () => Response.json({ answers: {}, usage: { input_tokens: 1 } }));
    await expect(new JevTransport(fetch).request({}, {}, { ...requestContext(),
      onRequest: () => { throw Error("journal down"); }, onUsage: () => { throw Error("usage recorder down"); } })).resolves.toMatchObject({ answers: {} });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("a rejected budget admission produces no fictitious network attempt", async () => {
    const fetch = vi.fn(), onRequest = vi.fn();
    await expect(new JevTransport(fetch).request({}, {}, { ...requestContext(), onRequest,
      beforeRequest: () => { throw Error("BUDGET_EXCEEDED"); } })).rejects.toThrow("BUDGET_EXCEEDED");
    expect(fetch).not.toHaveBeenCalled(); expect(onRequest).not.toHaveBeenCalled();
  });

  it("marks cancellation on the real request without creating a second attempt", async () => {
    const controller = new AbortController(), records: JevRequestTelemetry[] = [];
    const fetch = vi.fn(async () => { controller.abort(); throw Error("raw failure with secret"); });
    await expect(new JevTransport(fetch).request({}, {}, { ...requestContext(), signal: controller.signal, onRequest: e => records.push(e) })).rejects.toThrow("CANCELLED");
    expect(records[1]).toMatchObject({ status: "cancelled", errorCode: "CANCELLED", usage: { inputTokens: null, outputTokens: null } });
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe("model probability evidence", () => {
  const rules = composeJevRules(normalizeUserRuleBytes(new TextEncoder().encode("")));
  const snapshot: PageSnapshot = { pageScope: scope, snapshotId: "snapshot", title: "private page title", url: "https://example.invalid/?secret=1", text: "private page text",
    frames: [], coverage: { truncated: false, nextCursor: null, unsupported: [], framesFailed: [], returnedElements: 1, totalElements: 1, returnedCharacters: 0, returnedBytes: 0 },
    elements: [{ ref: "ref1", frameId: "frame1", role: "button", name: "private button label", tag: "button", type: "button", visible: true, enabled: true, editable: false, readonly: false }] };
  const answer = async (_state: unknown, questions: Record<string, any>) => ({ answers: Object.fromEntries(Object.entries(questions).map(([name, question]) => [name,
    question.type === "noul" ? { type: "noul", noul: name === "done" ? 0 : .97 } : { type: "choice", choice: Object.keys(question.criteria)[0],
      probabilities: Object.fromEntries(Object.keys(question.criteria).map((key, i) => [key, i === 0 ? 1 : 0])) }])) });

  it("reports actual validated choice and noul probabilities without names, values or invented reasoning", async () => {
    const evidence: JevDecisionEvidence[] = [];
    const result = await new JevDecisionProvider({ request: answer }).decide({ snapshot, goal: "private task", values: {}, history: [] },
      { ...requestContext(), rules, onDecisionEvidence: value => evidence.push(value) });
    expect(result).toMatchObject({ kind: "action", action: { op: "click" } });
    expect(evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ question: "action", probabilityType: "choice_probability", probability: 1, candidateCount: 1, selectedIndex: 0 }),
      expect.objectContaining({ question: "can_act_click", probabilityType: "noul_probability", probability: .97 }),
    ]));
    expect(JSON.stringify(evidence)).not.toMatch(/private|secret|ref1|reasoning/);
  });

  it("a failing evidence observer cannot prevent the already validated choice", async () => {
    const result = await new JevDecisionProvider({ request: answer }).decide({ snapshot, goal: "click", values: {}, history: [] },
      { ...requestContext(), rules, onDecisionEvidence: () => { throw Error("recording failed"); } });
    expect(result).toMatchObject({ kind: "action", action: { op: "click" } });
  });
});

function mockedExecutor(read: () => Promise<unknown> = async () => ({ supported: true, present: true, timeOrigin: 1000, startTime: 0, domContentLoaded: 30, load: 40, response: 20 }), navigates = true) {
  let mono = 0;
  const frame = {}, listeners = new Set<(frame: unknown) => void>();
  const page = { url: () => "https://example.invalid/?private=1", bringToFront: vi.fn(async () => {}), evaluate: vi.fn(read), mainFrame: () => frame,
    on: vi.fn((_name: string, callback: (frame: unknown) => void) => { listeners.add(callback); }),
    off: vi.fn((_name: string, callback: (frame: unknown) => void) => { listeners.delete(callback); }) };
  const lease = { page, scope, signal: new AbortController().signal, assertCurrent: vi.fn(), release: vi.fn(async () => {}) } as unknown as BorrowedAutomationPage;
  const snapshots = { resolve: vi.fn(async () => ({ frameId: "frame", expected: { role: "button" }, assertCurrent: vi.fn(),
    handle: { click: vi.fn(async () => { mono += 12; if (navigates) for (const listener of listeners) listener(frame); }) }, release: vi.fn(async () => {}) })), validate: vi.fn(async () => {}), dispose: vi.fn() } as unknown as SnapshotRegistry;
  const pages = { borrow: vi.fn(async () => lease) } as unknown as AutomationPageProvider;
  return { page, lease, listeners, executor: new PlaywrightExecutor({ pages, snapshots, now: () => 1000, monotonicNow: () => mono }) };
}

describe("executor timing observation isolation", () => {
  const click = { op: "click" as const, target: { locator: { kind: "css" as const, value: "button" } } };

  it("does not perform extra DOM timing reads by default", async () => {
    const fixture = mockedExecutor();
    await expect(fixture.executor.execute(scope, click)).resolves.toMatchObject({ status: "completed" });
    expect(fixture.page.evaluate).not.toHaveBeenCalled();
  });

  it("reports current-document milestones separately from action duration and omits URL", async () => {
    const fixture = mockedExecutor(), observed: ExecutionTelemetry[] = [];
    await fixture.executor.execute(scope, click, { collectNavigationTiming: true, onTelemetry: e => observed.push(e) });
    expect(observed[0]).toMatchObject({ durationMs: 12, dispatchDurationMs: 12, status: "completed", navigation: { availability: "available",
      scope: "main_frame_current_document", navigationId: "1000:0", domContentLoadedMs: 30, loadMs: 40, responseMs: 20 } });
    expect(JSON.stringify(observed)).not.toContain("private");
    expect(fixture.listeners.size).toBe(0);
  });

  it("enabled reporting does not read an unchanged document after an ordinary action", async () => {
    const fixture = mockedExecutor(undefined, false), observed: ExecutionTelemetry[] = [];
    await fixture.executor.execute(scope, click, { collectNavigationTiming: true, onTelemetry: e => observed.push(e) });
    expect(fixture.page.evaluate).not.toHaveBeenCalled();
    expect(observed[0]!.navigation).toMatchObject({ availability: "not_observed", reason: "NO_NEW_NAVIGATION", loadMs: null });
    expect(fixture.listeners.size).toBe(0);
  });

  it("a diagnostic listener registration failure cannot block the action", async () => {
    const fixture = mockedExecutor(), observed: ExecutionTelemetry[] = [];
    fixture.page.on.mockImplementation(() => { throw Error("observer hook unavailable"); });
    const result = await fixture.executor.execute(scope, click, { collectNavigationTiming: true, onTelemetry: e => observed.push(e) });
    expect(result.status).toBe("completed");
    expect(observed[0]!.navigation).toMatchObject({ availability: "missing", reason: "TIMING_UNAVAILABLE" });
    expect(fixture.page.bringToFront).toHaveBeenCalledOnce();
  });

  it("records missing navigation timing without reclassifying or replaying the action", async () => {
    const fixture = mockedExecutor(async () => { throw Error("execution context destroyed"); }), observed: ExecutionTelemetry[] = [];
    const result = await fixture.executor.execute(scope, click, { collectNavigationTiming: true, onTelemetry: e => observed.push(e) });
    expect(result.status).toBe("completed");
    expect(observed[0]!.navigation).toMatchObject({ availability: "missing", loadMs: null, reason: "TIMING_UNAVAILABLE" });
    expect(fixture.page.bringToFront).toHaveBeenCalledOnce();
    expect(fixture.lease.release).toHaveBeenCalledOnce();
  });

  it("bounds a stalled timing read and preserves the mutation result", async () => {
    const fixture = mockedExecutor(() => new Promise(() => {})), observed: ExecutionTelemetry[] = [];
    const started = performance.now();
    expect((await fixture.executor.execute(scope, click, { collectNavigationTiming: true, onTelemetry: e => observed.push(e) })).status).toBe("completed");
    expect(observed[0]!.navigation).toMatchObject({ availability: "missing", reason: "TIMING_TIMEOUT" });
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it("does not let an observer exception change a settled side effect", async () => {
    const fixture = mockedExecutor();
    expect((await fixture.executor.execute(scope, click, { onTelemetry: () => { throw Error("disk full"); } })).status).toBe("completed");
    expect(fixture.page.bringToFront).toHaveBeenCalledOnce();
    expect(fixture.page.evaluate).not.toHaveBeenCalled();
  });

  it("preserves unsupported and not-yet-complete milestones as absent rather than zero", async () => {
    expect(await mockedExecutor(async () => ({ supported: false })).executor.navigationTiming(scope)).toMatchObject({ availability: "unsupported", loadMs: null });
    expect(await mockedExecutor(async () => ({ supported: true, present: true, timeOrigin: 1000, startTime: 0, domContentLoaded: 0, load: 0, response: 20 }))
      .executor.navigationTiming(scope)).toMatchObject({ availability: "available", domContentLoadedMs: null, loadMs: null, responseMs: 20 });
  });
});

describe("real local-page navigation observation", () => {
  let browser: Browser, server: Server, origin: string;
  beforeAll(async () => {
    server = createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end("<!doctype html><title>Local timing fixture</title><button>Next</button>"); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browser = await chromium.launch({ executablePath: process.env.MULTIZEN_TEST_BROWSER ?? "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
  });
  afterAll(async () => { await browser?.close(); await new Promise<void>(resolve => server?.close(() => resolve())); });
  it("reads finite real navigation milestones without changing page content or opening CDP domains", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.goto(origin);
      const lease: BorrowedAutomationPage = { page, scope, signal: new AbortController().signal, assertCurrent() {}, async release() {} };
      const executor = new PlaywrightExecutor({ pages: { async borrow() { return lease; }, async listPages() { return []; } } });
      const timing = await executor.navigationTiming(scope);
      expect(timing.availability).toBe("available");
      expect(timing.loadMs).not.toBeNull(); expect(timing.domContentLoadedMs).not.toBeNull();
      expect(timing.loadMs!).toBeGreaterThanOrEqual(timing.domContentLoadedMs!);
      expect(await executor.navigationTiming(scope)).toEqual(timing);
      expect(await page.getByRole("button").textContent()).toBe("Next");
      executor.dispose();
    } finally { await context.close(); }
  });
});
