import { afterEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Frame, Page } from "playwright-core";
import { PlaywrightExecutor, SnapshotRegistry, type AutomationPageProvider, type BorrowedAutomationPage, type PageScope } from "@multizen/browser-automation/execution";
import type { AutomationJournal } from "../src/main/automation/AutomationJournal";
import { AutomationService } from "../src/main/automation/AutomationService";
import { createAutomationGateway } from "../src/main/automation/AutomationMcpGateway";
import type { AutomationHost } from "../src/main/automation/AutomationHost";
import { AutomationSessionRegistry } from "../src/main/automation/AutomationSessionRegistry";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); vi.useRealTimers(); });
const target = "http://127.0.0.1:45678/must-not-bypass";
const uri = "about:neterror?e=proxyConnectFailure&u=" + encodeURIComponent(target);
function fixture() {
  const value = { uri, location: target, readyState: "complete" as const };
  const collection = { evaluate: vi.fn(async (fn: (value: unknown) => unknown) => fn({ entries: [], total: 0, overflow: false, text: "", unsupported: [] })), dispose: vi.fn(async () => {}) };
  const doc = { evaluateHandle: vi.fn(async () => collection), dispose: vi.fn(async () => {}) };
  const frame = { url: () => target, isDetached: () => false, evaluateHandle: vi.fn(async () => doc) };
  const page = Object.assign(new EventEmitter(), { url: () => target, frames: () => [frame], mainFrame: () => frame,
    title: vi.fn(async () => "Problem loading page"), evaluate: vi.fn(async () => value) });
  const scope: PageScope = { serviceGeneration: "document-test", profileId: "owned", launchGeneration: "launch", tabId: "tab" };
  const lease: BorrowedAutomationPage = { scope, page: page as unknown as Page, signal: new AbortController().signal, assertCurrent: vi.fn(), release: vi.fn(async () => {}) };
  const pages: AutomationPageProvider = { borrow: vi.fn(async () => lease), listPages: vi.fn(async () => [{ scope, url: target, title: "Problem loading page" }]) };
  const snapshots = new SnapshotRegistry(), executor = new PlaywrightExecutor({ pages, snapshots });cleanups.push(() => executor.dispose());
  return { value, frame, page, scope, lease, pages, snapshots, executor, doc, collection };
}
it("snapshot returns bounded main-document identity independently of zero extraction failures", async () => {
  const f = fixture(), result = await f.executor.snapshot(f.scope);
  expect(result.document).toEqual({ status: "available", ...f.value });expect(result.coverage.framesFailed).toEqual([]);
  expect(result.elements).toEqual([]);expect(f.page.evaluate).toHaveBeenCalledOnce();expect(f.lease.release).toHaveBeenCalledOnce();
});
it("failed control extraction does not fabricate network failure or suppress an independently readable document identity", async () => {
  const f = fixture();f.frame.evaluateHandle.mockRejectedValueOnce(Error("frame collection unavailable"));
  const result = await f.executor.snapshot(f.scope);
  expect(result.coverage.framesFailed).toHaveLength(1);expect(result.document).toEqual({ status: "available", ...f.value });
});
it("read failure, malformed metadata and oversized scalars are explicit unavailable observations", async () => {
  const failed = fixture();failed.page.evaluate.mockRejectedValueOnce(Error("execution context destroyed"));
  expect((await failed.executor.snapshot(failed.scope)).document).toEqual({ status: "unavailable", reason: "READ_FAILED" });
  for (const value of [null, { uri: "", location: target, readyState: "complete" }, { uri, location: target, readyState: "unknown" },
    { uri: "x".repeat(8193), location: target, readyState: "complete" }, { uri, location: 123, readyState: "complete" }]) {
    const f = fixture();f.page.evaluate.mockResolvedValueOnce(value as any);
    expect((await f.executor.snapshot(f.scope)).document).toEqual({ status: "unavailable", reason: "INVALID_METADATA" });
  }
});
it("a stuck document read stops at 250 ms and is not reported as empty success", async () => {
  vi.useFakeTimers();const f = fixture();f.page.evaluate.mockImplementationOnce(() => new Promise(() => {}));
  let settled = false;const pending = f.executor.snapshot(f.scope).then(value => { settled = true; return value; });
  await vi.advanceTimersByTimeAsync(249);expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect((await pending).document).toEqual({ status: "unavailable", reason: "READ_TIMEOUT" });
});
it("navigation during metadata or title reading invalidates the snapshot even when no controls were collected", async () => {
  for (const phase of ["document", "title"] as const) {
    const f = fixture();
    if (phase === "document") {
      f.frame.evaluateHandle.mockRejectedValueOnce(Error("no collected frames"));
      f.page.evaluate.mockImplementationOnce(async () => { f.page.emit("framenavigated", f.frame as unknown as Frame); return f.value; });
    } else f.page.title.mockImplementationOnce(async () => { f.page.emit("framenavigated", f.frame as unknown as Frame); return "new document"; });
    await expect(f.executor.snapshot(f.scope)).rejects.toMatchObject({ code: "STALE_CURSOR" });
  }
});
it("public read-only extract returns document identity while an unresolved action continues to block legacy evaluation", async () => {
  const f = fixture();
  const action = { id: "unknown-navigation", state: "outcome_unknown" }, unresolved = [action];
  const journal = { find: vi.fn(() => undefined), unresolved: vi.fn(() => unresolved), accept: vi.fn() };
  const service = new AutomationService({ pages: f.pages, executor: f.executor, journal: journal as unknown as AutomationJournal,
    policy: () => ({ effectiveMode: "standard" }), prepareDecision: vi.fn(), track: async work => work() });
  const gateway = createAutomationGateway({ sessions: f.pages, executor: f.executor, service } as unknown as AutomationHost);
  const fallback = vi.fn(async () => { throw Error("Legacy fallback must not run"); });
  await expect(gateway.legacy("evaluate_js", { profile_id: f.scope.profileId, expression: "document.documentURI" }, fallback)).rejects.toMatchObject({ code: "ACTION_OUTCOME_UNKNOWN" });
  const result = await gateway.legacy("extract", { profile_id: f.scope.profileId }, fallback) as any;
  expect(result.result.document).toEqual({ status: "available", uri, location: target, ready_state: "complete" });
  expect(result.result.coverage.frames_failed).toEqual([]);expect(f.page.evaluate).toHaveBeenCalledOnce();
  await expect(gateway.legacy("evaluate_js", { profile_id: f.scope.profileId, expression: "document.documentURI" }, fallback)).rejects.toMatchObject({ code: "ACTION_OUTCOME_UNKNOWN" });
  expect(service.status(f.scope.profileId).unresolvedActions).toEqual([action]);expect(journal.accept).not.toHaveBeenCalled();expect(fallback).not.toHaveBeenCalled();
});

for (const phase of ["document_handle", "dom_collection", "dom_metadata", "element_handle"] as const) {
  it(`stalled ${phase} preserves early document evidence within one budget and disposes late handles`, async () => {
    vi.useFakeTimers();const f = fixture();let release!: (value: any) => void;
    const delayed = new Promise<any>(resolve => { release = resolve; });
    const metadata = { states: [{ role: "button", name: "Retry", tag: "button", type: "", visible: true, enabled: true, editable: false, readonly: false }],
      total: 1, overflow: false, text: "", unsupported: [] };
    const lateElement = { asElement: vi.fn(), dispose: vi.fn(async () => {}) };
    if (phase === "document_handle") f.frame.evaluateHandle.mockReturnValueOnce(delayed);
    if (phase === "dom_collection") f.doc.evaluateHandle.mockReturnValueOnce(delayed);
    if (phase === "dom_metadata") f.collection.evaluate.mockReturnValueOnce(delayed);
    if (phase === "element_handle") {
      f.collection.evaluate.mockResolvedValueOnce(metadata);
      Object.assign(f.collection, { evaluateHandle: vi.fn(() => delayed) });
    }
    let settled = false;const pending = f.executor.snapshot(f.scope).then(value => { settled = true;return value; });
    await vi.advanceTimersByTimeAsync(999);expect(settled).toBe(false);expect(f.page.evaluate).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);const result = await pending;
    expect(result.document).toEqual({ status: "available", ...f.value });
    expect(result.coverage.readFailures).toContainEqual(expect.objectContaining({ phase, reason: "READ_TIMEOUT" }));
    expect(result.coverage.truncated).toBe(true);expect(result.elements).toEqual([]);expect(f.lease.release).toHaveBeenCalledOnce();
    const lateValue = phase === "document_handle" ? f.doc : phase === "dom_collection" ? f.collection : phase === "element_handle" ? lateElement : metadata;
    release(lateValue);await vi.advanceTimersByTimeAsync(0);
    if (phase === "document_handle") expect(f.doc.dispose).toHaveBeenCalledOnce();
    if (phase === "dom_collection" || phase === "dom_metadata") expect(f.collection.dispose).toHaveBeenCalledOnce();
    if (phase === "element_handle") { expect(lateElement.dispose).toHaveBeenCalledOnce();expect(lateElement.asElement).not.toHaveBeenCalled(); }
  });
}

it("the collection budget is shared across frames and a hanging dispose cannot block the observation", async () => {
  vi.useFakeTimers();const f = fixture();
  const second = { ...f.frame, evaluateHandle: vi.fn(async () => f.doc) };
  f.page.frames = () => [f.frame, second];f.frame.evaluateHandle.mockImplementationOnce(() => new Promise(() => {}));
  const pending = f.executor.snapshot(f.scope);await vi.advanceTimersByTimeAsync(1000);
  const result = await pending;expect(result.coverage.framesFailed).toHaveLength(2);expect(second.evaluateHandle).not.toHaveBeenCalled();
  const other = fixture();other.doc.dispose.mockImplementationOnce(() => new Promise(() => {}));
  expect((await other.executor.snapshot(other.scope)).document?.status).toBe("available");
});

it("navigation while a delayed DOM handle is arriving rejects the old metadata and releases collected ownership", async () => {
  const f = fixture();let release!: (value: typeof f.doc) => void;
  f.frame.evaluateHandle.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const pending = f.executor.snapshot(f.scope), rejected = expect(pending).rejects.toMatchObject({ code: "STALE_CURSOR" });
  await vi.waitFor(() => expect(f.frame.evaluateHandle).toHaveBeenCalledOnce());
  f.page.emit("framenavigated", f.frame);release(f.doc);await rejected;
  expect(f.doc.dispose).toHaveBeenCalledOnce();expect(f.collection.dispose).toHaveBeenCalledOnce();
});

it("public extract reaches the bounded snapshot despite a stuck session title and keeps unknown-action writes blocked", async () => {
  vi.useFakeTimers();const f = fixture();
  Object.assign(f.page, { isClosed: () => false });
  f.page.title.mockImplementation(() => new Promise(() => {}));
  f.frame.evaluateHandle.mockImplementation(() => new Promise(() => {}));
  const pages = new AutomationSessionRegistry({ getAutomationContext: vi.fn(async () => ({ profileId: f.scope.profileId,
    launchGeneration: f.scope.launchGeneration, context: { pages: () => [f.page] } as any, signal: f.lease.signal,
    assertCurrent: f.lease.assertCurrent, tabId: async () => f.scope.tabId })) }, { serviceGeneration: f.scope.serviceGeneration });
  const executor = new PlaywrightExecutor({ pages });cleanups.push(() => executor.dispose());
  const action = { id: "unknown-navigation", state: "outcome_unknown" }, journal = { find: vi.fn(), unresolved: vi.fn(() => [action]), accept: vi.fn() };
  const service = new AutomationService({ pages, executor, journal: journal as any, policy: () => ({ effectiveMode: "standard" }), prepareDecision: vi.fn(), track: async work => work() });
  const gateway = createAutomationGateway({ sessions: pages, executor, service } as AutomationHost), fallback = vi.fn();
  const pending = gateway.legacy("extract", { profile_id: f.scope.profileId }, fallback);
  await vi.advanceTimersByTimeAsync(1250);const result = await pending as any;
  expect(result.result.document).toEqual({ status: "available", uri, location: target, ready_state: "complete" });
  expect(result.result.coverage.frames_failed).toHaveLength(1);
  const blocked = expect(gateway.legacy("evaluate_js", { profile_id: f.scope.profileId, expression: "document.documentURI" }, fallback)).rejects.toMatchObject({ code: "ACTION_OUTCOME_UNKNOWN" });
  await vi.advanceTimersByTimeAsync(250);await blocked;
  expect(service.status(f.scope.profileId).unresolvedActions).toEqual([action]);expect(journal.accept).not.toHaveBeenCalled();expect(fallback).not.toHaveBeenCalled();
});
