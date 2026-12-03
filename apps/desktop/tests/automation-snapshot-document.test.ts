import { afterEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Frame, Page } from "playwright-core";
import { PlaywrightExecutor, SnapshotRegistry, type AutomationPageProvider, type BorrowedAutomationPage, type PageScope } from "@multizen/browser-automation/execution";
import type { AutomationJournal } from "../src/main/automation/AutomationJournal";
import { AutomationService } from "../src/main/automation/AutomationService";
import { createAutomationGateway } from "../src/main/automation/AutomationMcpGateway";
import type { AutomationHost } from "../src/main/automation/AutomationHost";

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
  return { value, frame, page, scope, lease, pages, snapshots, executor };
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
