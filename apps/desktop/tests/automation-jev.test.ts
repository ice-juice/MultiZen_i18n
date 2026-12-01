import { describe, expect, it, vi } from "vitest";
import { JevTransport } from "../../../packages/browser-automation/src/jev/JevTransport";
import { JevDecisionProvider } from "../../../packages/browser-automation/src/jev/JevDecisionProvider";
import { composeJevRules, normalizeUserRuleBytes } from "../../../packages/browser-automation/src/rules/index";
import type { PageSnapshot } from "../../../packages/browser-automation/src/execution/types";

const rules = composeJevRules(normalizeUserRuleBytes(new TextEncoder().encode("优先完整标签")));
const scope = { profileId: "p", serviceGeneration: "s", launchGeneration: "l", tabId: "t" };
const snapshot: PageSnapshot = { pageScope: scope, snapshotId: "snap", title: "Orders", url: "https://example.test/?secret=redacted", text: "订单编号 LOCAL-SECRET",
  frames: [], coverage: { truncated: false, nextCursor: null, unsupported: [], framesFailed: [], returnedElements: 1, totalElements: 1, returnedCharacters: 0, returnedBytes: 0 },
  elements: [{ ref: "ref1", frameId: "f", role: "textbox", name: "订单编号", tag: "input", type: "text", visible: true, enabled: true, editable: true, readonly: false, value: "LOCAL-SECRET" }] };
function context(signal = new AbortController().signal) { return { apiKey: "synthetic-key", configurationRevision: "rev1", signal, deadline: Date.now() + 5000, beforeRequest: vi.fn(), rules }; }

function responseFor(questions: Record<string, any>, choices: Record<string, string> = {}, scores: Record<string, number> = {}) {
  return { answers: Object.fromEntries(Object.entries(questions).map(([key, q]) => {
    if (q.type === "noul") return [key, { type: "noul", noul: scores[key] ?? (key === "done" ? 0 : 1) }];
    const choice = choices[key] ?? Object.keys(q.criteria)[0]!;
    return [key, { choice, probabilities: Object.fromEntries(Object.keys(q.criteria).map(k => [k, k === choice ? 1 : 0])) }];
  })) };
}

describe("optional Jev transport", () => {
  it("uses only the injected application request and rejects redirects with no credential output", async () => {
    const fetch = vi.fn(async (_url: string, options: RequestInit) => {
      expect(options.redirect).toBe("error");
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer synthetic-key");
      return Response.json({ answers: {} });
    });
    const c = context(); await new JevTransport(fetch).request({}, {}, c);
    expect(fetch).toHaveBeenCalledTimes(1); expect(c.beforeRequest).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe("https://api.typesafe.ai/v1/systemone");
  });
  it("pins authentication failures to the configuration revision and never retries a rejected key", async () => {
    const fetch = vi.fn(async () => new Response("synthetic-key leaked remote body", { status: 401 }));
    const t = new JevTransport(fetch); const c = context();
    await expect(t.request({}, {}, c)).rejects.toThrow("JEV_AUTH_FAILED");
    await expect(t.request({}, {}, c)).rejects.toThrow("JEV_AUTH_FAILED");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(t.availability("other-key-revision")).toBeUndefined();
  });
  it("obeys Retry-After and total budget without launching another route", async () => {
    const fetch = vi.fn(async () => new Response("", { status: 429, headers: { "retry-after": "60" } }));
    await expect(new JevTransport(fetch).request({}, {}, context())).rejects.toThrow("JEV_RATE_LIMITED");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("cancels a retry and never dispatches a delayed second request", async () => {
    const controller = new AbortController(); const fetch = vi.fn(async () => { queueMicrotask(() => controller.abort()); throw new Error("offline"); });
    await expect(new JevTransport(fetch).request({}, {}, context(controller.signal))).rejects.toThrow("CANCELLED");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("rejects oversized or malformed responses instead of manufacturing decisions", async () => {
    const fetch = vi.fn(async () => new Response("x".repeat(300_000)));
    await expect(new JevTransport(fetch).request({}, {}, context())).rejects.toThrow("INVALID_DECISION");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("typed browser decisions", () => {
  it("keeps local values out of request state and injects them only into the selected action", async () => {
    const request = vi.fn(async (state: unknown, questions: Record<string, unknown>) => {
      const encoded = JSON.stringify({ state, questions });
      expect(encoded).not.toContain("LOCAL-SECRET"); expect(encoded).not.toContain("?secret=");
      expect(encoded.match(/factory_protected/g)).toHaveLength(1);
      return responseFor(questions, { action: "fill", target_fill: "ref1", value: "order" });
    });
    const decision = await new JevDecisionProvider({ request }).decide({ snapshot, goal: "搜索 LOCAL-SECRET", values: { order: { value: "LOCAL-SECRET", exposure: "local" } }, history: [] }, context());
    expect(decision).toEqual({ kind: "action", action: { op: "fill", target: { ref: "ref1", snapshotId: "snap" }, text: "LOCAL-SECRET" } });
  });
  it("refuses a low-probability choice instead of trying a next-best alternative", async () => {
    const request = vi.fn(async (_state: unknown, questions: Record<string, unknown>) => {
      const response = responseFor(questions, { action: "click" });
      const a = response.answers.action! as any;
      for (const key of Object.keys(a.probabilities)) a.probabilities[key] = key === "click" ? .01 : key === "fill" ? .99 : 0;
      return response;
    });
    const buttonSnapshot = { ...snapshot, elements: [snapshot.elements[0]!, { ...snapshot.elements[0]!, ref: "button", role: "button", tag: "button", editable: false }] };
    expect(await new JevDecisionProvider({ request }).decide({ snapshot: buttonSnapshot, goal: "go", values: { order: { value: "1", exposure: "local" } }, history: [] }, context()))
      .toEqual({ kind: "handoff", reason: "AMBIGUOUS_TARGET" });
  });
  it("does not consume a target for a different action and rejects invented refs", async () => {
    const request = vi.fn(async (_state: unknown, questions: Record<string, unknown>) => {
      const response = responseFor(questions, { action: "fill", value: "order" });
      response.answers.target_fill = { choice: "invented", probabilities: { invented: 1 } };
      return response;
    });
    expect(await new JevDecisionProvider({ request }).decide({ snapshot, goal: "go", values: { order: { value: "1", exposure: "local" } }, history: [] }, context()))
      .toEqual({ kind: "handoff", reason: "INVALID_DECISION" });
  });
  it("returns done only as a proposal, leaving success to independent host assertions", async () => {
    const request = vi.fn(async (_state: unknown, questions: Record<string, unknown>) =>
      responseFor(questions, { action: "press_enter" }, { done: 1, can_act_press_enter: 0 }));
    expect(await new JevDecisionProvider({ request }).decide({ snapshot, goal: "go", values: {}, history: [] }, context())).toEqual({ kind: "done" });
  });
});

describe("independent operation permission cannot be replaced by a forced choice", () => {
  const oneButton: PageSnapshot = { ...snapshot, elements: [{ ...snapshot.elements[0]!, role: "button", tag: "button", editable: false, value: undefined }] };
  const input = { snapshot: oneButton, goal: "Activate the single visible button", values: {}, history: [] };

  it.each([0, .5, .899])("single-operation probability 1 still hands off when permission is %s", async permission => {
    const request = vi.fn(async (_state: unknown, questions: Record<string, any>) => {
      expect(Object.keys(questions.action.criteria)).toEqual(["click"]);
      expect(questions.action.criteria).not.toHaveProperty("done");
      expect(questions.action.criteria).not.toHaveProperty("handoff");
      return responseFor(questions, { action: "click" }, { can_act_click: permission });
    });
    expect(await new JevDecisionProvider({ request }).decide(input, context()))
      .toEqual({ kind: "handoff", reason: "AMBIGUOUS_TARGET" });
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([
    ["NaN", { noul: Number.NaN }], ["infinite", { noul: Infinity }], ["string", { noul: "1" }],
    ["null", { noul: null }], ["below range", { noul: -.01 }], ["above range", { noul: 1.01 }],
    ["missing field", {}], ["missing answer", undefined],
    ["wrong answer type", { type: "choice", noul: 1 }],
  ])("rejects %s permission without producing an executable action", async (_label, invalid) => {
    const request = vi.fn(async (_state: unknown, questions: Record<string, any>) => {
      const response = responseFor(questions, { action: "click" });
      if (invalid === undefined) delete response.answers.can_act_click;
      else response.answers.can_act_click = invalid;
      return response;
    });
    expect(await new JevDecisionProvider({ request }).decide(input, context()))
      .toEqual({ kind: "handoff", reason: "INVALID_DECISION" });
    expect(request).toHaveBeenCalledOnce();
  });

  it("high done and high selected-operation permission are contradictory and hand off", async () => {
    const request = vi.fn(async (_state: unknown, questions: Record<string, any>) =>
      responseFor(questions, { action: "click" }, { done: .99, can_act_click: .99 }));
    expect(await new JevDecisionProvider({ request }).decide(input, context()))
      .toEqual({ kind: "handoff", reason: "CONTRADICTORY_DECISION" });
  });

  it("only the selected operation permission is consumed, so an unrelated low permission does not block it", async () => {
    const mixed: PageSnapshot = { ...snapshot, elements: [{ ...snapshot.elements[0]!, value: "" }, { ...oneButton.elements[0]!, ref: "button" }] };
    const request = vi.fn(async (_state: unknown, questions: Record<string, any>) => {
      expect(questions.can_act_click.type).toBe("noul");
      expect(questions.can_act_fill.type).toBe("noul");
      return responseFor(questions, { action: "fill", target_fill: "ref1", value: "order" }, { can_act_click: 0, can_act_fill: .99 });
    });
    expect(await new JevDecisionProvider({ request }).decide({ ...input, snapshot: mixed, values: { order: { value: "ORDER-1", exposure: "local" } } }, context()))
      .toEqual({ kind: "action", action: { op: "fill", target: { ref: "ref1", snapshotId: "snap" }, text: "ORDER-1" } });
  });

  it("an independent false task assertion omits done and cannot be overridden by an unsolicited done answer", async () => {
    const request = vi.fn(async (_state: unknown, questions: Record<string, any>) => {
      expect(questions).not.toHaveProperty("done");
      const response = responseFor(questions, { action: "click" });
      response.answers.done = { type: "noul", noul: 1 };
      return response;
    });
    expect(await new JevDecisionProvider({ request }).decide({ ...input, expectedVerified: false }, context()))
      .toEqual({ kind: "action", action: { op: "click", target: { ref: "ref1", snapshotId: "snap" } } });
  });
});
