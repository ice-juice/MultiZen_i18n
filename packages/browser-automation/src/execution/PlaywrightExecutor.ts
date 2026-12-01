import type { Frame, JSHandle } from "playwright-core";
import { SnapshotRegistry } from "./SnapshotRegistry.js";
import { readDom } from "./dom.js";
import { AutomationExecutionError, type ActionResult, type AutomationPageProvider, type BatchResult,
  type BorrowedAutomationPage, type BrowserAction, type ExecutionOptions, type PageAssertion,
  type NavigationTimingTelemetry, type PageScope, type ResolvedElement, type SnapshotOptions } from "./types.js";

export class PlaywrightExecutor {
  readonly snapshots: SnapshotRegistry;
  constructor(private readonly options: { pages: AutomationPageProvider; snapshots?: SnapshotRegistry;
    now?: () => number; monotonicNow?: () => number }) {
    this.snapshots = options.snapshots ?? new SnapshotRegistry();
  }
  async snapshot(scope: PageScope, options: SnapshotOptions = {}) {
    const lease = await this.options.pages.borrow(scope);
    try { return await this.snapshots.snapshot(lease, options); }
    finally { await lease.release(); }
  }
  async screenshot(scope: PageScope): Promise<Buffer> {
    const lease = await this.options.pages.borrow(scope);
    try { lease.assertCurrent(); return await lease.page.screenshot({ type: "png", timeout: 10000 }); }
    finally { await lease.release(); }
  }
  private check(lease: BorrowedAutomationPage, signal?: AbortSignal) {
    lease.assertCurrent();
    if (signal?.aborted || lease.signal.aborted) throw new AutomationExecutionError("CANCELLED");
  }
  private async assertion(lease: BorrowedAutomationPage, assertion: PageAssertion): Promise<boolean> {
    lease.assertCurrent();
    const matches = (actual: string) => (assertion as { equals?: string }).equals !== undefined
      ? actual === (assertion as { equals: string }).equals : (assertion as { contains?: string }).contains !== undefined
        ? actual.includes((assertion as { contains: string }).contains) : (() => { throw new AutomationExecutionError("INVALID_INPUT"); })();
    if (assertion.kind === "url") return matches(lease.page.url());
    if (assertion.kind === "title") return matches(await lease.page.title());
    if (!("target" in assertion)) throw new AutomationExecutionError("INVALID_INPUT");
    const target = await this.snapshots.resolve(lease, assertion.target);
    try {
      target.assertCurrent();
      const info = await target.handle.evaluate(readDom, {});
      if (!("connected" in info) || !info.connected) throw new AutomationExecutionError("STALE_REF");
      if (assertion.kind === "text") return matches(await target.handle.innerText());
      if (assertion.kind === "value") return matches(await target.handle.inputValue());
      if (assertion.kind === "visible") return info.visible === assertion.expected;
      if (assertion.kind === "enabled") return info.enabled === assertion.expected;
      if (assertion.kind === "checked") return info.checked === assertion.expected;
      throw new AutomationExecutionError("INVALID_INPUT");
    } finally { await target.release(); }
  }
  async assert(scope: PageScope, assertion: PageAssertion): Promise<ActionResult> {
    return this.execute(scope, { op: "assert", assertion });
  }
  /** Read-only timing observation, also usable after a host-owned navigation. */
  async navigationTiming(scope: PageScope): Promise<NavigationTimingTelemetry> {
    let lease: BorrowedAutomationPage | undefined;
    try {
      lease = await this.options.pages.borrow(scope);
      return await readNavigationTiming(lease);
    } catch { return missingNavigation("missing", "ENVIRONMENT_CHANGED"); }
    finally { await lease?.release().catch(() => {}); }
  }
  async execute(scope: PageScope, action: BrowserAction, options: ExecutionOptions = {}): Promise<ActionResult> {
    let lease: BorrowedAutomationPage | undefined, target: ResolvedElement | undefined, documentHandle: JSHandle<Document> | undefined;
    let dispatched = false;
    const monotonicNow = this.options.monotonicNow ?? (() => performance.now());
    const startedAt = (this.options.now ?? Date.now)(), startedMonoMs = monotonicNow();
    let dispatchStartedMonoMs: number | undefined, outcome: ActionResult | undefined;
    let navigationObserved = false, navigationTrackingAvailable = true, navigationListener: ((frame: Frame) => void) | undefined;
    const result = (value: ActionResult) => { outcome = value; return value; };
    try {
      const timeout = Math.min(30000, Math.max(1, options.timeoutMs ?? 5000));
      lease = await this.options.pages.borrow(scope);
      this.check(lease, options.signal);
      if (options.onTelemetry && options.collectNavigationTiming) {
        // Existing Playwright events identify when a diagnostic read is useful.
        // Ordinary fill/check/assert steps must not pay another browser round trip.
        navigationListener = frame => {
          try { if (lease && frame === lease.page.mainFrame()) navigationObserved = true; }
          catch { navigationTrackingAvailable = false; }
        };
        try { lease.page.on("framenavigated", navigationListener); }
        catch { navigationTrackingAvailable = false; }
      }
      if (action.op === "assert" || action.op === "wait_for") {
        const duration = action.op === "wait_for" ? action.timeoutMs ?? timeout : 0;
        if (!Number.isFinite(duration) || duration < 0 || duration > 30000) throw new AutomationExecutionError("INVALID_INPUT");
        const deadline = Date.now() + duration;
        for (;;) {
          this.check(lease, options.signal);
          let passed: boolean;
          try { passed = await this.assertion(lease, action.assertion); }
          catch (error) {
            // A locator may legitimately match no node while an async result
            // is loading. Old refs and ambiguous locators remain hard errors.
            if (action.op !== "wait_for" || !(error instanceof AutomationExecutionError) || error.code !== "TARGET_NOT_FOUND") throw error;
            passed = false;
          }
          if (passed) return result({ status: "completed", dispatched: false, assertion: { passed: true } });
          if (action.op === "assert") return result({ status: "completed", dispatched: false, code: "ASSERTION_FAILED", assertion: { passed: false } });
          if (Date.now() >= deadline) return result({ status: "not_dispatched", dispatched: false, code: "WAIT_TIMEOUT", assertion: { passed: false } });
          await new Promise<void>((resolve) => setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))));
        }
      }
      if ("target" in action && action.target) {
        target = await this.snapshots.resolve(lease, action.target);
        await this.snapshots.validate(target, action.op);
      }
      let mutate: () => Promise<unknown>;
      if (action.op === "click") {
        if (!target) throw new AutomationExecutionError("INVALID_INPUT");
        mutate = () => target!.handle.click({ timeout, button: action.button ?? "left" });
      } else if (action.op === "fill") {
        if (!target || typeof action.text !== "string") throw new AutomationExecutionError("INVALID_INPUT");
        mutate = () => target!.handle.fill(action.text, { timeout });
      } else if (action.op === "set_checked") {
        if (!target || typeof action.checked !== "boolean" || !["checkbox", "radio", "switch"].includes(target.expected.role)) throw new AutomationExecutionError("INVALID_INPUT");
        if (target.expected.checked === action.checked) return result({ status: "completed", dispatched: false, result: { changed: false } });
        mutate = () => target!.handle.setChecked(action.checked, { timeout });
      } else if (action.op === "select_option") {
        if (!target || (action.value === undefined) === (action.label === undefined)) throw new AutomationExecutionError("INVALID_INPUT");
        const choices = target.expected.options?.filter(o => action.value !== undefined ? o.value === action.value : o.label === action.label) ?? [];
        if (choices.length !== 1) throw new AutomationExecutionError(choices.length ? "TARGET_AMBIGUOUS" : "TARGET_NOT_FOUND");
        if (choices[0]!.disabled) throw new AutomationExecutionError("TARGET_NOT_ACTIONABLE");
        mutate = () => target!.handle.selectOption(action.value !== undefined ? { value: action.value } : { label: action.label! }, { timeout });
      } else if (action.op === "press_key") {
        if (!target || !action.key || action.key.length > 100) throw new AutomationExecutionError("INVALID_INPUT");
        mutate = () => target!.handle.press(action.key, { timeout });
      } else if (action.op === "scroll") {
        if (!Number.isFinite(action.y) || !Number.isFinite(action.x ?? 0) || Math.abs(action.y) > 100000 || Math.abs(action.x ?? 0) > 100000) throw new AutomationExecutionError("INVALID_INPUT");
        if (target) mutate = () => target!.handle.evaluate((node, delta) => node.scrollBy({ left: delta.x, top: delta.y, behavior: "instant" }), { x: action.x ?? 0, y: action.y });
        else {
          documentHandle = await lease.page.evaluateHandle(() => document);
          mutate = () => documentHandle!.evaluate((doc, delta) => doc.defaultView!.scrollBy({ left: delta.x, top: delta.y, behavior: "instant" }), { x: action.x ?? 0, y: action.y });
        }
      } else throw new AutomationExecutionError("INVALID_INPUT");
      this.check(lease, options.signal); target?.assertCurrent();
      // No await or browser read may be added between admission and dispatch.
      options.beforeDispatch?.({ scope, action, frameId: target?.frameId, snapshotId: target?.snapshotId, ref: target?.ref });
      dispatched = true;
      dispatchStartedMonoMs = monotonicNow();
      // A headful background tab may suspend rAF and stall Playwright's
      // stability checks. Activate only this explicitly scoped task tab;
      // do not emulate focus, override its fingerprint, or choose a new tab.
      // Activation belongs to the journaled invocation: failure/cancellation
      // from here is conservatively unknown and must never trigger a retry.
      await lease.page.bringToFront();
      this.check(lease, options.signal);
      // Focus handlers may replace controls or edit values. Retain and
      // revalidate the original Node instead of re-running the locator.
      if (target) await this.snapshots.validate(target, action.op);
      this.check(lease, options.signal); target?.assertCurrent();
      await mutate();
      // Never race this promise against cancellation: the caller must keep its
      // environment lock until the actual browser invocation settles.
      return result({ status: "completed", dispatched: true, result: { url: lease.page.url() } });
    } catch (error) {
      if (dispatched) return result({ status: "outcome_unknown", dispatched: true, code: "OUTCOME_UNKNOWN" });
      return result({ status: "not_dispatched", dispatched: false,
        code: error instanceof AutomationExecutionError ? error.code : typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "EXECUTION_ERROR" });
    } finally {
      const settledMonoMs = monotonicNow();
      if (lease && navigationListener) {
        try { lease.page.off("framenavigated", navigationListener); }
        catch { navigationTrackingAvailable = false; }
      }
      if (options.onTelemetry) {
        // Read only after the browser action has settled. Failure or navigation
        // during this optional observation must never reclassify that action.
        const diagnosticStarted = monotonicNow();
        const navigation = options.collectNavigationTiming
          ? !lease ? missingNavigation("missing", "ENVIRONMENT_CHANGED")
            : !navigationTrackingAvailable ? missingNavigation("missing", "TIMING_UNAVAILABLE")
              : navigationObserved ? await readNavigationTiming(lease) : missingNavigation("not_observed", "NO_NEW_NAVIGATION")
          : missingNavigation("not_requested");
        try { options.onTelemetry({ startedAt, startedMonoMs, clockDomain: "node_performance",
          durationMs: elapsed(startedMonoMs, settledMonoMs),
          dispatchDurationMs: dispatchStartedMonoMs === undefined ? null : elapsed(dispatchStartedMonoMs, settledMonoMs),
          diagnosticDurationMs: elapsed(diagnosticStarted, monotonicNow()),
          status: outcome?.status ?? (dispatched ? "outcome_unknown" : "not_dispatched"), dispatched, navigation }); }
        catch { /* Observation cannot affect side effects or their settlement. */ }
      }
      await documentHandle?.dispose().catch(() => {});
      await target?.release().catch(() => {});
      await lease?.release();
    }
  }
  async batch(scope: PageScope, actions: BrowserAction[], options: ExecutionOptions = {}): Promise<BatchResult> {
    if (!actions.length || actions.length > 20) throw new AutomationExecutionError("INVALID_INPUT");
    const results: BatchResult["actions"] = [];
    let completed = 0;
    for (const [index, action] of actions.entries()) {
      const result = await this.execute(scope, action, options);
      results.push({ seq: index + 1, result });
      if (result.status !== "completed" || result.code) return { status: result.status === "outcome_unknown" ? "outcome_unknown" : "stopped",
        actions: results, completed, nextIndex: index, unattempted: actions.length - index - 1 };
      completed++;
    }
    return { status: "completed", actions: results, completed, nextIndex: actions.length, unattempted: 0 };
  }
  dispose() { this.snapshots.dispose(); }
}

function elapsed(start: number, end: number): number | null {
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
}

function missingNavigation(availability: NavigationTimingTelemetry["availability"], reason?: NavigationTimingTelemetry["reason"]): NavigationTimingTelemetry {
  return { availability, source: "performance_navigation", scope: "main_frame_current_document", navigationId: null,
    timeOriginMs: null, startTimeMs: null, domContentLoadedMs: null, loadMs: null, responseMs: null, ...(reason ? { reason } : {}) };
}

async function readNavigationTiming(lease: BorrowedAutomationPage): Promise<NavigationTimingTelemetry> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = Symbol("timing_timeout");
  try {
    lease.assertCurrent();
    // No URL, document text, script source, headers or frame content crosses
    // this boundary. Main-frame observation is intentionally narrow.
    const read = lease.page.evaluate(() => {
      if (typeof performance.getEntriesByType !== "function") return { supported: false as const };
      const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      if (!navigation) return { supported: true as const, present: false as const };
      return { supported: true as const, present: true as const, timeOrigin: performance.timeOrigin,
        startTime: navigation.startTime, domContentLoaded: navigation.domContentLoadedEventEnd,
        load: navigation.loadEventEnd, response: navigation.responseEnd };
    });
    const data = await Promise.race([read, new Promise<typeof timedOut>(resolve => { timeout = setTimeout(() => resolve(timedOut), 250); })]);
    if (data === timedOut) return missingNavigation("missing", "TIMING_TIMEOUT");
    lease.assertCurrent();
    if (!data?.supported) return missingNavigation("unsupported", "TIMING_UNAVAILABLE");
    if (!data.present) return missingNavigation("missing", "NO_NAVIGATION_ENTRY");
    if (!Number.isFinite(data.timeOrigin) || data.timeOrigin < 0 || !Number.isFinite(data.startTime) || data.startTime < 0)
      return missingNavigation("missing", "TIMING_UNAVAILABLE");
    const milestone = (value: number) => Number.isFinite(value) && value > 0 && value >= data.startTime ? value - data.startTime : null;
    return { availability: "available", source: "performance_navigation", scope: "main_frame_current_document",
      navigationId: `${data.timeOrigin}:${data.startTime}`, timeOriginMs: data.timeOrigin, startTimeMs: data.startTime,
      domContentLoadedMs: milestone(data.domContentLoaded), loadMs: milestone(data.load), responseMs: milestone(data.response) };
  } catch { return missingNavigation("missing", "TIMING_UNAVAILABLE"); }
  finally { if (timeout !== undefined) clearTimeout(timeout); }
}
