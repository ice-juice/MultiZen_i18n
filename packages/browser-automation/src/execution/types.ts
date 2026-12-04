import type { BrowserContext, ElementHandle, Frame, Page } from "playwright-core";

export interface PageScope {
  serviceGeneration: string;
  profileId: string;
  launchGeneration: string;
  tabId: string;
}
export interface RuntimePageSummary { scope: PageScope; url: string; title: string; }
export interface BorrowedAutomationPage {
  readonly scope: PageScope;
  readonly page: Page;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  release(): Promise<void>;
}
export interface AutomationPageProvider {
  listPages(profileId: string): Promise<RuntimePageSummary[]>;
  borrow(scope: PageScope): Promise<BorrowedAutomationPage>;
}
/** A driver-owned context, never closed by a consumer. */
export interface AutomationContextBinding {
  readonly profileId: string;
  readonly launchGeneration: string;
  readonly context: BrowserContext;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  tabId(page: Page): Promise<string>;
}
export interface AutomationContextSource {
  getAutomationContext(profileId: string): Promise<AutomationContextBinding>;
}
export type AutomationErrorCode = "ENVIRONMENT_CHANGED" | "TAB_REQUIRED" | "TAB_NOT_FOUND" |
  "STALE_REF" | "STALE_CURSOR" | "TARGET_NOT_FOUND" | "TARGET_AMBIGUOUS" |
  "TARGET_CHANGED" | "TARGET_NOT_ACTIONABLE" | "TARGET_COVERED" | "INVALID_INPUT" |
  "CANCELLED" | "WAIT_TIMEOUT" | "ASSERTION_FAILED" | "OUTCOME_UNKNOWN" | "EXECUTION_ERROR";
export class AutomationExecutionError extends Error {
  constructor(readonly code: AutomationErrorCode, message: string = code) { super(message); this.name = "AutomationExecutionError"; }
}
export type ElementTarget = { ref: string; snapshotId?: string } | {
  frameId?: string;
  locator: { kind: "role"; role: string; name: string } |
    { kind: "label" | "testId" | "css"; value: string };
};
export interface ElementState {
  role: string; name: string; tag: string; type: string;
  visible: boolean; enabled: boolean; editable: boolean; readonly: boolean;
  value?: string; checked?: boolean; selected?: string[];
  options?: Array<{ value: string; label: string; disabled: boolean }>;
}
export interface SnapshotElement extends ElementState { ref: string; frameId: string; }
export interface SnapshotOptions {
  frameId?: string; query?: string; scope?: string; cursor?: string;
  maxElements?: number; maxChars?: number;
}
export interface PageSnapshot {
  pageScope: PageScope; snapshotId: string; url: string; title: string;
  /** Read-only main-document identity; unavailable is never an empty successful read. */
  document?: { status: "available"; uri: string; location: string; readyState: "loading" | "interactive" | "complete" }
    | { status: "unavailable"; reason: "READ_FAILED" | "READ_TIMEOUT" | "INVALID_METADATA" };
  frames: Array<{ frameId: string; documentGeneration: string; url: string }>;
  elements: SnapshotElement[]; text: string;
  coverage: { truncated: boolean; nextCursor: string | null; unsupported: string[]; framesFailed: string[];
    readFailures?: Array<{ frameId?: string; phase: "document_handle" | "dom_collection" | "dom_metadata" | "element_handle" | "title"; reason: "READ_TIMEOUT" | "READ_FAILED" }>;
    returnedElements: number; totalElements: number; returnedCharacters: number; returnedBytes: number };
}
export type PageAssertion = { kind: "url" | "title"; equals?: string; contains?: string } |
  { kind: "text" | "value"; target: ElementTarget; equals?: string; contains?: string } |
  { kind: "checked" | "visible" | "enabled"; target: ElementTarget; expected: boolean };
export type BrowserAction =
  | { op: "click"; target: ElementTarget; button?: "left" | "right" | "middle" }
  | { op: "fill"; target: ElementTarget; text: string }
  | { op: "set_checked"; target: ElementTarget; checked: boolean }
  | { op: "select_option"; target: ElementTarget; value?: string; label?: string }
  | { op: "press_key"; target: ElementTarget; key: string }
  | { op: "scroll"; target?: ElementTarget; x?: number; y: number }
  | { op: "wait_for"; assertion: PageAssertion; timeoutMs?: number }
  | { op: "assert"; assertion: PageAssertion };
export interface DispatchInfo { scope: PageScope; action: BrowserAction; frameId?: string; snapshotId?: string; ref?: string; }
export interface NavigationTimingTelemetry {
  availability: "available" | "not_requested" | "not_observed" | "unsupported" | "missing";
  /** Observes the current main document; it does not prove this action caused a navigation. */
  source: "performance_navigation";
  scope: "main_frame_current_document";
  navigationId: string | null;
  timeOriginMs: number | null;
  startTimeMs: number | null;
  domContentLoadedMs: number | null;
  loadMs: number | null;
  responseMs: number | null;
  reason?: "NO_NEW_NAVIGATION" | "NO_NAVIGATION_ENTRY" | "TIMING_UNAVAILABLE" | "TIMING_TIMEOUT" | "ENVIRONMENT_CHANGED";
}
export interface ExecutionTelemetry {
  startedAt: number;
  startedMonoMs: number;
  clockDomain: "node_performance";
  /** Executor work through outcome settlement, excluding optional diagnostic reads. */
  durationMs: number | null;
  dispatchDurationMs: number | null;
  diagnosticDurationMs: number | null;
  status: ActionResult["status"];
  dispatched: boolean;
  navigation: NavigationTimingTelemetry;
}
export interface ExecutionOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Synchronous admission + durable journal boundary; throwing means not dispatched. */
  beforeDispatch?: (info: DispatchInfo) => void;
  /** Metadata-only, best effort callback. Never changes the execution result. */
  onTelemetry?: (event: ExecutionTelemetry) => void;
  /** Off by default. Uses the existing DOM evaluation channel, not a new CDP domain. */
  collectNavigationTiming?: boolean;
}
export interface ActionResult {
  status: "not_dispatched" | "completed" | "outcome_unknown";
  code?: string;
  dispatched: boolean;
  assertion?: { passed: boolean };
  result?: { url?: string; changed?: boolean };
}
export interface BatchResult {
  status: "completed" | "stopped" | "outcome_unknown";
  actions: Array<{ seq: number; result: ActionResult }>;
  completed: number; nextIndex: number; unattempted: number;
}
export interface ResolvedElement {
  handle: ElementHandle<HTMLElement | SVGElement>;
  frame: Frame; frameId: string; expected: ElementState;
  snapshotId?: string; ref?: string;
  assertCurrent(): void;
  assertValueUnchanged?(): Promise<void>;
  release(): Promise<void>;
}
