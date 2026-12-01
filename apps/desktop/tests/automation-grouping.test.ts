import { afterEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright-core";
import type { ActionResult, AutomationPageProvider, ExecutionOptions, PageScope, PageSnapshot, SnapshotElement, SnapshotOptions } from "@multizen/browser-automation/execution";
import { JevDecisionProvider, JevTransport, type JevRequestContext } from "@multizen/browser-automation/jev";
import { composeJevRules, normalizeUserRuleBytes } from "@multizen/browser-automation/rules";
import { AutomationJournal } from "../src/main/automation/AutomationJournal";
import { AutomationService } from "../src/main/automation/AutomationService";

const SCOPE: PageScope = { serviceGeneration: "group-service", profileId: "group-profile", launchGeneration: "group-launch", tabId: "group-tab" };
const RULES = composeJevRules(normalizeUserRuleBytes(Buffer.from("保留全部候选；歧义时交接。")));
type Question = { type: "choice"; criteria: Record<string, unknown> } | { type: "noul" };
type Sent = { state: any; questions: Record<string, Question> };
function criteria(question: Question | undefined): Record<string, unknown> {
  if (question?.type !== "choice") throw new Error("Expected a choice question in this fixture");
  return question.criteria;
}
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

function controls(count = 300): SnapshotElement[] {
  return Array.from({ length: count }, (_, i) => ({ ref: `ref-${i + 1}`, frameId: "main-frame", role: "button", name: `Synthetic control ${i + 1}`,
    tag: "button", type: "", visible: true, enabled: true, editable: false, readonly: false }));
}
function snapshot(elements = controls(), overrides: Partial<PageSnapshot> = {}): PageSnapshot {
  return { pageScope: SCOPE, snapshotId: "complete-snapshot", url: "https://fixture.invalid/start", title: "Synthetic controls", text: "Synthetic page",
    frames: [{ frameId: "main-frame", documentGeneration: "same-document", url: "https://fixture.invalid/start" }], elements,
    coverage: { truncated: false, nextCursor: null, unsupported: [], framesFailed: [], returnedElements: elements.length, totalElements: elements.length,
      returnedCharacters: 20, returnedBytes: 20 }, ...overrides };
}
function answers(questions: Sent["questions"], selections: Record<string, string>) {
  return { answers: Object.fromEntries(Object.entries(questions).map(([key, question]) => {
    if (question.type === "noul") return [key, { type: "noul", noul: key === "done" ? 0 : 1 }];
    const choice = selections[key] ?? Object.keys(question.criteria)[0]!;
    return [key, { choice, probabilities: Object.fromEntries(Object.keys(question.criteria).map(id => [id, id === choice ? 1 : 0])) }];
  })) };
}
function decisionFixture(targetNumber = 300, groupAnswer?: (payload: Sent, groupId: string) => unknown) {
  const calls: Sent[] = [];
  const fetch = vi.fn(async (_url: string, options: RequestInit) => {
    const payload = JSON.parse(String(options.body)) as Sent; calls.push(payload);
    if (payload.questions.group) {
      const group = payload.state.page.groups.find((item: any) => item.controls.some((control: any) => control.name === `Synthetic control ${targetNumber}`));
      expect(group).toBeDefined();
      return Response.json(groupAnswer?.(payload, group.id) ?? answers(payload.questions, { group: group.id }));
    }
    return Response.json(answers(payload.questions, { action: "click", target_click: `ref-${targetNumber}` }));
  });
  const provider = new JevDecisionProvider(new JevTransport(fetch));
  const context: JevRequestContext & { rules: typeof RULES } = { apiKey: "synthetic-grouping-key", configurationRevision: "group-config",
    credentialRevision: "group-credential", signal: new AbortController().signal, deadline: Date.now() + 3000,
    beforeRequest: vi.fn(), rules: RULES };
  return { calls, fetch, provider, context };
}

describe("candidate grouping uses the complete observed candidate set", () => {
  it.each([1, 150, 300])("selects control %s from its complete group without dropping other groups", async target => {
    const fixture = decisionFixture(target);
    const complete = snapshot();
    const result = await fixture.provider.decide({ goal: `Click Synthetic control ${target}`, values: {}, history: [], snapshot: complete }, fixture.context);
    expect(result).toEqual({ kind: "action", action: { op: "click", target: { ref: `ref-${target}`, snapshotId: complete.snapshotId } } });
    expect(fixture.calls).toHaveLength(2);
    const groups = fixture.calls[0]!.state.page.groups as Array<{ id: string; controls: Array<{ name: string }> }>;
    expect(groups.flatMap(group => group.controls.map(control => control.name))).toEqual(complete.elements.map(element => element.name));
    expect(new Set(groups.flatMap(group => group.controls.map(control => control.name))).size).toBe(300);
    expect(Object.keys(criteria(fixture.calls[0]!.questions.group))).toEqual(groups.map(group => group.id));
    const selected = groups.find(group => group.controls.some(control => control.name === `Synthetic control ${target}`))!;
    expect(fixture.calls[1]!.state.page.elements.map((element: any) => element.name)).toEqual(selected.controls.map(control => control.name));
    expect(Object.keys(criteria(fixture.calls[1]!.questions.target_click))).toHaveLength(selected.controls.length);
    expect(fixture.context.beforeRequest).toHaveBeenCalledTimes(2);
    for (const call of fixture.calls) expect(call.state.rules.id).toBe(RULES.id);
  });

  it("low confidence in a group stops before target selection and does not try another group", async () => {
    const fixture = decisionFixture(300, (payload, chosen) => {
      const ids = Object.keys(criteria(payload.questions.group));
      const other = ids.find(id => id !== chosen)!;
      return { answers: { group: { choice: chosen, probabilities: Object.fromEntries(ids.map(id => [id, id === chosen ? .55 : id === other ? .45 : 0])) } } };
    });
    expect(await fixture.provider.decide({ goal: "Click Synthetic control 300", values: {}, history: [], snapshot: snapshot() }, fixture.context))
      .toEqual({ kind: "handoff", reason: "AMBIGUOUS_TARGET" });
    expect(fixture.fetch).toHaveBeenCalledOnce();
    expect(fixture.calls[0]!.questions).not.toHaveProperty("action");
  });

  it("an incomplete snapshot cannot be misrepresented as a complete grouped page", async () => {
    const fixture = decisionFixture();
    const incomplete = snapshot(controls().slice(0, 200));
    incomplete.coverage = { ...incomplete.coverage, truncated: true, totalElements: 300, nextCursor: "tail-cursor" };
    expect(await fixture.provider.decide({ goal: "Click Synthetic control 300", values: {}, history: [], snapshot: incomplete }, fixture.context))
      .toEqual({ kind: "handoff", reason: "SNAPSHOT_TRUNCATED" });
    expect(fixture.fetch).not.toHaveBeenCalled();
  });
});

async function groupedJob(maxModelCalls: number, changedSnapshotOnTail = false) {
  const fixture = decisionFixture();
  const journal = new AutomationJournal(SCOPE.serviceGeneration, ":memory:");
  const all = controls(); let currentUrl = "https://fixture.invalid/start";
  const page = { url: () => currentUrl } as Page;
  const pages: AutomationPageProvider = { listPages: async () => [], borrow: async scope => ({ scope, page,
    signal: new AbortController().signal, assertCurrent: () => {}, release: async () => {} }) };
  const observe = vi.fn(async (_scope: PageScope, options: SnapshotOptions = {}) => {
    const tail = options.cursor === "tail-cursor";
    const observed = snapshot(tail ? all.slice(200) : all.slice(0, 200), { url: currentUrl,
      snapshotId: tail && changedSnapshotOnTail ? "different-snapshot" : "paged-snapshot" });
    observed.coverage = { ...observed.coverage, truncated: !tail, nextCursor: tail ? null : "tail-cursor", totalElements: 300 };
    return observed;
  });
  const execute = vi.fn(async (scope: PageScope, action: any, options: ExecutionOptions = {}): Promise<ActionResult> => {
    expect(action.target).toEqual({ ref: "ref-300", snapshotId: "paged-snapshot" });
    options.beforeDispatch?.({ scope, action }); currentUrl = "https://fixture.invalid/done";
    return { status: "completed", dispatched: true };
  });
  const service = new AutomationService({ pages, executor: { snapshot: observe, execute, assert: vi.fn() }, journal,
    policy: () => ({ effectiveMode: "jev" }), track: async work => work(),
    prepareDecision: async () => ({ revision: "group-config", rulesSnapshotId: RULES.id, signal: fixture.context.signal,
      assertCurrent: () => {}, decide: (input, context) => fixture.provider.decide(input, { ...fixture.context, ...context }) }),
  });
  cleanups.push(async () => { service.beginShutdown(); await service.drain(); journal.close(); });
  const started = await service.run({ scope: SCOPE, requestId: `group-budget-${maxModelCalls}`, mode: "profile", values: {},
    goal: "Click Synthetic control 300", expected: { type: "url_path_prefix", value: "/done" },
    budget: { maxActions: 1, maxSeconds: 10, maxModelCalls } }) as { job_id: string };
  await service.drain();
  const result = await service.jobStatus(SCOPE.profileId, { jobId: started.job_id }) as Record<string, any>;
  return { fixture, journal, service, observe, execute, result, jobId: started.job_id };
}

describe("host observation and grouping share one model-call budget", () => {
  it("collects the tail cursor before grouping and reaches the final control in two model calls", async () => {
    const run = await groupedJob(2);
    expect(run.result.state).toBe("succeeded");
    expect(run.result.jev_calls).toBe(2);
    expect(run.execute).toHaveBeenCalledOnce();
    expect(run.fixture.fetch).toHaveBeenCalledTimes(2);
    expect(run.observe.mock.calls[1]?.[1]).toMatchObject({ cursor: "tail-cursor" });
    expect(run.fixture.calls[0]!.state.page.groups.flatMap((group: any) => group.controls)).toHaveLength(300);
    expect(run.journal.actions(run.jobId)).toHaveLength(1);
  });

  it("a one-call budget allows group selection but blocks target inference before any browser effect", async () => {
    const run = await groupedJob(1);
    expect(run.result).toMatchObject({ state: "needs_host", reason: "BUDGET_EXCEEDED", jev_calls: 1 });
    expect(run.fixture.fetch).toHaveBeenCalledOnce();
    expect(run.execute).not.toHaveBeenCalled();
    expect(run.journal.actions(run.jobId)).toHaveLength(0);
  });

  it("a tail page from another snapshot is rejected before grouping or execution", async () => {
    const run = await groupedJob(2, true);
    expect(run.result).toMatchObject({ state: "needs_host", reason: "STALE_PAGE", jev_calls: 0 });
    expect(run.fixture.fetch).not.toHaveBeenCalled();
    expect(run.execute).not.toHaveBeenCalled();
  });
});
