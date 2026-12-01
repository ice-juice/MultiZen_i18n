import type { BrowserAction, PageSnapshot, SnapshotElement } from "../execution/types.js";
import { buildJevRuleState, RULE_QUESTION_INSTRUCTION, type JevRuleSnapshot } from "../rules/index.js";
import { JevError, type JevRequestContext, type JevTransport } from "./JevTransport.js";

export interface TaskValue { value: string; exposure: "local" | "model" }
export interface DecisionInput {
  goal: string;
  values: Record<string, TaskValue>;
  snapshot: PageSnapshot;
  history: readonly { op: string; status: string }[];
  /** Host has independently checked the task's explicit assertions. */
  expectedVerified?: false;
}
export type DecisionResult = { kind: "action"; action: BrowserAction } | { kind: "done" } | { kind: "handoff"; reason: string };
/** Actual, schema-validated probabilities. Candidate labels and input values are never included. */
export interface JevDecisionEvidence {
  question: string;
  probabilityType: "choice_probability" | "noul_probability";
  probability: number;
  runnerUpProbability?: number;
  candidateCount?: number;
  selectedIndex?: number;
  thresholdPassed: boolean;
}
export type JevDecisionContext = JevRequestContext & {
  rules: JevRuleSnapshot;
  onDecisionEvidence?(evidence: JevDecisionEvidence): void;
};
type Question = { type: "choice"; instructions: string; criteria: Record<string, string | null> } | { type: "noul"; instructions: string; criteria?: { true: string; false: string } };
const prefix = `${RULE_QUESTION_INSTRUCTION} `;
const actionDescriptions = {
  click: "Activate a button/link or other clickable non-input control. Never use click to fill, check or select a native form control.",
  fill: "Directly enter/replace a text field with a provided value. No preliminary click or Enter is needed. Use value_present and matches_value_keys to see what is already filled.",
  set_checked: "Set a checkbox/radio/switch to the task's explicit checked state. Use this rather than click for checking or unchecking.",
  select_option: "Set a native select element to a provided value. No preliminary click is needed; inspect selected options.",
  press_enter: "Submit/search by Enter only when the task asks to submit an already filled field. Do not choose for a fill-only goal.",
  scroll_down: "Only if necessary task controls are outside the current view, scroll down. Never choose if the required control is already present.",
};
const applicability: Record<keyof typeof actionDescriptions, string> = {
  click: "Activating a button or link is a next unfinished step toward task.goal.",
  fill: "Entering a supplied task.values value into an editable text field is a next unfinished step toward task.goal.",
  set_checked: "task.goal asks to check or uncheck a checkbox, select a radio choice, or enable/disable a switch represented on this page. Classify the requested kind of operation; the independent checked/target answers and host guards determine its exact target and state.",
  select_option: "Choosing a supplied value in a native select control is a next unfinished step toward task.goal.",
  press_enter: "Submitting an already filled input with Enter is a next unfinished step toward task.goal.",
  scroll_down: "Scrolling down is needed to reveal task controls that are not yet represented in page.elements.",
};

export class JevDecisionProvider {
  constructor(private readonly transport: Pick<JevTransport, "request">, private readonly threshold = { probability: 0.90, margin: 0.20 }) {}
  async decide(input: DecisionInput, context: JevDecisionContext): Promise<DecisionResult> {
    const emit = (evidence: JevDecisionEvidence) => {
      try { context.onDecisionEvidence?.(evidence); } catch { /* Optional recording cannot affect the decision. */ }
    };
    const choose = (question: string, answer: unknown, criteria: Record<string, unknown>) => select(answer, criteria, this.threshold,
      evidence => emit({ question, probabilityType: "choice_probability", ...evidence }));
    const probability = (question: string, answer: unknown) => {
      const value = score(answer);
      emit({ question, probabilityType: "noul_probability", probability: value, thresholdPassed: value >= this.threshold.probability });
      return value;
    };
    if (input.snapshot.coverage.truncated) return { kind: "handoff", reason: "SNAPSHOT_TRUNCATED" };
    const elements = input.snapshot.elements;
    const redact = (text: string): string => {
      for (const [key, value] of Object.entries(input.values)) {
        if (value.exposure === "local" && value.value) text = text.split(value.value).join(`[value:${key}]`);
      }
      return text;
    };
    if (elements.length > 200) {
      const groups: { id: string; elements: SnapshotElement[] }[] = [];
      for (let i = 0; i < elements.length; i += 100) groups.push({ id: `group_${groups.length}`, elements: elements.slice(i, i + 100) });
      if (groups.length > 50) return { kind: "handoff", reason: "SNAPSHOT_TRUNCATED" };
      const criteria = Object.fromEntries(groups.map(group => [group.id, null]));
      const response = await this.transport.request(buildJevRuleState(context.rules,
        { goal: redact(input.goal), input_values: Object.keys(input.values), history: input.history.slice(-20) },
        { title: redact(input.snapshot.title), groups: groups.map(g => ({ id: g.id,
          controls: g.elements.map(e => ({ role: e.role, name: redact(e.name), enabled: e.enabled, checked: e.checked })) })) }), {
        group: { type: "choice", instructions: prefix + "Choose the group containing the control needed for the next task step. Groups cover the complete observed candidate list; do not assume missing groups are absent.", criteria },
      }, context);
      let groupId: string;
      try { groupId = choose("group", response.answers.group, criteria); } catch (error) { return handoff(error); }
      const chosen = groups.find(g => g.id === groupId)!;
      return this.decide({ ...input, snapshot: { ...input.snapshot, elements: chosen.elements,
        coverage: { ...input.snapshot.coverage, returnedElements: chosen.elements.length } } }, context);
    }
    const targets: Record<string, SnapshotElement[]> = {
      click: elements.filter(e => e.visible && e.enabled && !e.editable && e.tag !== "select" && !["checkbox", "radio", "switch"].includes(e.role)),
      fill: elements.filter(e => e.visible && e.enabled && e.editable && !e.readonly && e.tag !== "select"),
      set_checked: elements.filter(e => e.visible && e.enabled && (["checkbox", "radio"].includes(e.type) || e.role === "switch")),
      select_option: elements.filter(e => e.visible && e.enabled && e.tag === "select"),
      press_enter: elements.filter(e => e.visible && e.enabled && e.editable && !!e.value),
    };
    const valueKeys = Object.keys(input.values);
    const possibleActions = Object.fromEntries(Object.entries(actionDescriptions).filter(([op]) =>
      (op !== "scroll_down" || elements.length === 0) &&
      (!(op in targets) || (targets[op]!.length > 0 && (!["fill", "select_option"].includes(op) || valueKeys.length > 0)))));
    if (!Object.keys(possibleActions).length) return { kind: "handoff", reason: valueKeys.length ? "UNSUPPORTED_CAPABILITY" : "INPUT_REQUIRED" };
    const questions: Record<string, Question> = {
      action: { type: "choice", instructions: prefix + "Among these concrete operations, select the operation relevant to the next unfinished task step. This classification does not authorize execution: independent can_act_<op> questions and host validation decide whether to proceed. Local values are available, only their contents are hidden. Native form actions need no preliminary click.", criteria: possibleActions },
      checked: { type: "choice", instructions: prefix + "If setting a checkbox, what explicit checked state does the task require?", criteria: { true: "checked", false: "unchecked" } },
    };
    for (const op of Object.keys(possibleActions)) questions[`can_act_${op}`] = { type: "noul", instructions:
      `${applicability[op as keyof typeof actionDescriptions]} Judge task intent and current field state. Supplied-value tokens represent actual strings held by the host, not missing inputs. Host execution checks separately enforce the protected rules.`,
      criteria: { true: "The user's goal calls for this kind of step, and the observed controls and supplied inputs support it.",
        false: "This kind of step is unrelated, already completed, or lacks a matching control or provided input." } };
    if (questions.can_act_set_checked) questions.can_act_set_checked = {
      type: "noul",
      instructions: "仅判断 task.goal 所要求的操作类别：该任务明确要求勾选/取消勾选当前页面的复选框或改变单选/开关状态。具体目标、期望状态和执行前置条件由其他独立问题及宿主分别核查；只读或明确禁止修改的任务不符合本命题。",
      criteria: { true: "该任务明确要求改变当前页面复选框、单选或开关状态。", false: "该任务没有要求改变这类控件，或明确禁止修改。" },
    };
    if (input.expectedVerified !== false) questions.done = { type: "noul", instructions: prefix + "Does the current observable page already show the complete task.goal has been achieved? This only suggests stopping for independent host verification." };
    for (const [op, candidates] of Object.entries(targets)) {
      if (!candidates.length) continue;
      if (candidates.length > 240) return { kind: "handoff", reason: "SNAPSHOT_TRUNCATED" };
      questions[`target_${op}`] = { type: "choice", instructions: prefix + `If the next action is ${op}, choose its target ref. Do not assume another question's answer.`,
        criteria: Object.fromEntries(candidates.map(e => [e.ref, null])) };
    }
    if (valueKeys.length) questions.value = { type: "choice", instructions: prefix + "If filling or selecting, choose the provided value key. Do not generate content.",
      criteria: Object.fromEntries(valueKeys.map(k => [k, input.values[k]!.exposure === "model" ? input.values[k]!.value : `Value supplied locally for ${k}; select its key, never invent its content.`])) };
    // Never send local paths, query strings, cookies, input values or profile metadata.
    const page = {
      title: redact(input.snapshot.title), text: redact(input.snapshot.text),
      elements: elements.map(e => ({ ref: e.ref, frame: e.frameId, role: e.role, name: redact(e.name), tag: e.tag, type: e.type,
        visible: e.visible, enabled: e.enabled, editable: e.editable, checked: e.checked,
        value_present: !!e.value,
        value: e.value === "" ? "" : e.value === undefined ? undefined
          : valueKeys.some(k => input.values[k]!.value === e.value) ? `[value:${valueKeys.find(k => input.values[k]!.value === e.value)!}]` : "[existing value]",
        matches_value_keys: valueKeys.filter(k => e.value !== undefined && input.values[k]!.value === e.value),
        selected: e.selected?.map(redact),
        options: e.options?.map(o => ({ label: redact(o.label), value: redact(o.value), disabled: o.disabled })) })),
      coverage: input.snapshot.coverage,
    };
    const task = { goal: redact(input.goal), values: Object.fromEntries(valueKeys.map(k => [k,
      input.values[k]!.exposure === "model" ? input.values[k]!.value : `[value:${k}]`])),
      value_availability: Object.fromEntries(valueKeys.map(k => [k, { available: true, source: "host_provided" }])),
      host_checks: { environment_opted_in: true, task_scope_bound: true, inputs_resolved: true, factory_guards_enforced_at_dispatch: true },
      expected_verified: input.expectedVerified, history: input.history.slice(-20) };
    const state = buildJevRuleState(context.rules, task, page);
    const response = await this.transport.request(state, questions, context);
    let chosen: string;
    try { chosen = choose("action", response.answers.action, possibleActions); }
    catch (error) { return handoff(error); }
    let canAct: number, done: number;
    try { canAct = probability(`can_act_${chosen}`, response.answers[`can_act_${chosen}`]); done = questions.done ? probability("done", response.answers.done) : 0; }
    catch (error) { return handoff(error); }
    if (done >= this.threshold.probability) return canAct >= this.threshold.probability
      ? { kind: "handoff", reason: "CONTRADICTORY_DECISION" } : { kind: "done" };
    if (canAct < this.threshold.probability) return { kind: "handoff", reason: "AMBIGUOUS_TARGET" };
    if (chosen === "scroll_down") return { kind: "action", action: { op: "scroll", y: 600 } };
    const targetQuestion = questions[`target_${chosen}`];
    if (!targetQuestion || targetQuestion.type !== "choice") return { kind: "handoff", reason: "UNSUPPORTED_CAPABILITY" };
    let ref: string;
    try { ref = choose(`target_${chosen}`, response.answers[`target_${chosen}`], targetQuestion.criteria); }
    catch (error) { return handoff(error); }
    const target = { ref, snapshotId: input.snapshot.snapshotId };
    if (chosen === "click") return { kind: "action", action: { op: "click", target } };
    if (chosen === "press_enter") return { kind: "action", action: { op: "press_key", target, key: "Enter" } };
    if (chosen === "set_checked") {
      try { return { kind: "action", action: { op: "set_checked", target, checked: choose("checked", response.answers.checked, { true: "checked", false: "unchecked" }) === "true" } }; }
      catch (error) { return handoff(error); }
    }
    if (!questions.value || questions.value.type !== "choice") return { kind: "handoff", reason: "INPUT_REQUIRED" };
    let value: string;
    try { value = input.values[choose("value", response.answers.value, questions.value.criteria)]!.value; }
    catch (error) { return handoff(error); }
    if (chosen === "fill") return { kind: "action", action: { op: "fill", target, text: value } };
    const element = elements.find(e => e.ref === ref)!;
    const matches = element.options?.filter(o => !o.disabled && (o.value === value || o.label === value)) ?? [];
    if (matches.length !== 1) return { kind: "handoff", reason: "INPUT_REQUIRED" };
    return { kind: "action", action: { op: "select_option", target, value: matches[0]!.value } };
  }
}

function handoff(error: unknown): DecisionResult { return { kind: "handoff", reason: error instanceof JevError ? error.code : "INVALID_DECISION" }; }
function score(answer: unknown): number {
  if (answer && typeof answer === "object" && "type" in answer && answer.type !== "noul") throw new JevError("INVALID_DECISION");
  const value = answer && typeof answer === "object" && !Array.isArray(answer) ? (answer as { noul?: unknown }).noul : undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) throw new JevError("INVALID_DECISION");
  return value;
}
function select(answer: unknown, criteria: Record<string, unknown>, threshold: { probability: number; margin: number },
  observed?: (value: Omit<JevDecisionEvidence, "question" | "probabilityType">) => void): string {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) throw new JevError("INVALID_DECISION");
  if ("type" in answer && answer.type !== "choice") throw new JevError("INVALID_DECISION");
  const { choice, probabilities } = answer as { choice?: unknown; probabilities?: unknown };
  if (typeof choice !== "string" || !Object.hasOwn(criteria, choice) || !probabilities || typeof probabilities !== "object" || Array.isArray(probabilities)) throw new JevError("INVALID_DECISION");
  const entries = Object.entries(probabilities);
  if (entries.length !== Object.keys(criteria).length || entries.some(([key, value]) => !Object.hasOwn(criteria, key) || typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)) throw new JevError("INVALID_DECISION");
  const values = probabilities as Record<string, number>;
  const sum = Object.values(values).reduce((a, b) => a + b, 0);
  if (Math.abs(sum - 1) > 0.02) throw new JevError("INVALID_DECISION");
  const p = values[choice]!;
  const runnerUp = Math.max(0, ...entries.filter(([key]) => key !== choice).map(([, value]) => value as number));
  const passed = p >= threshold.probability && p - runnerUp >= threshold.margin;
  observed?.({ probability: p, runnerUpProbability: runnerUp, candidateCount: entries.length,
    selectedIndex: Object.keys(criteria).indexOf(choice), thresholdPassed: passed });
  if (!passed) throw new JevError("AMBIGUOUS_TARGET");
  return choice;
}
