import { z } from "zod";
export { z } from "zod";
import { zodToJsonSchema, type JsonSchema7Type } from "zod-to-json-schema";
import { withProfileNumber } from "./ProfileSelector.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

export interface AutomationMcpGateway {
  call(name: string, args: Record<string, unknown>): Promise<unknown>;
  legacy(name: string, args: Record<string, unknown>, fallback: () => Promise<unknown>): Promise<unknown>;
}
export const AUTOMATION_TOOL_NAMES = new Set(["get_automation_status", "browser_snapshot", "browser_action", "browser_batch",
  "browser_run", "browser_job_status", "browser_job_cancel", "browser_reconcile", "automation_get_report", "automation_list_tasks",
  "automation_trace", "automation_task"]);
/** Report queries never renew a browser job lease or execute browser/model work. */
export const AUTOMATION_REPORT_TOOL_NAMES = new Set(["automation_get_report", "automation_list_tasks", "automation_trace"]);
export const LEGACY_TASK_CONTEXT_TOOL_NAMES = new Set(["navigate", "click", "type", "extract", "evaluate_js", "set_cookies",
  "activate_tab", "close_tab", "new_tab", "cdp_send"]);
export const MAX_REPORT_RESPONSE_BYTES = 128 * 1024;
const MAX_VALUE_KEYS = 100;
const MAX_EXPECTED_LEAVES = 20;
const EXPECTED_DEPTH = 3;
const MIN_SNAPSHOT_CHARS = 256;
const MAX_SNAPSHOT_CHARS = 64000;
const jsonConstraints = new WeakMap<z.ZodTypeDef, Record<string, unknown>>();
const valueKey = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);

/** Keep cross-field constraints beside their runtime check, including its
 * standard JSON Schema projection used by every nested occurrence. */
function exactlyOne<T extends z.AnyZodObject>(schema: T, keys: readonly string[]) {
  const refined = schema.refine(value => keys.filter(key => value[key] !== undefined).length === 1,
    `Supply exactly one of ${keys.join(" or ")}`);
  jsonConstraints.set(refined._def, { oneOf: keys.map(key => ({ required: [key] })) });
  return refined;
}

export const ScopeSchema = z.object({ service_generation: z.string().min(1), profile_id: z.string().min(1),
  launch_generation: z.string().min(1), tab_id: z.string().min(1) }).strict();
const reportId = z.string().min(1).max(128);
export const TaskContextSchema = z.object({ task_id: reportId, case_attempt_id: reportId.optional() }).strict();
export const TASK_CONTEXT_INPUT_SCHEMA = (() => {
  const { $schema: _dialect, ...schema } = zodToJsonSchema(TaskContextSchema, { $refStrategy: "none", target: "jsonSchema7" });
  return { ...schema, description: "Explicit reporting task returned by automation_task begin; the profile must match. Does not change execution permissions." };
})();
const locator = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("role"), role: z.string().min(1), name: z.string() }).strict(),
  z.object({ kind: z.literal("label"), value: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("testId"), value: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("css"), value: z.string().min(1) }).strict(),
]);
export const TargetSchema = z.union([
  z.object({ ref: z.string().min(1), snapshot_id: z.string().optional() }).strict(),
  z.object({ frame_id: z.string().optional(), locator }).strict(),
]);
const assertion = z.union([
  exactlyOne(z.object({ kind: z.enum(["url", "title"]), equals: z.string().optional(), contains: z.string().min(1).optional() }).strict(), ["equals", "contains"]),
  exactlyOne(z.object({ kind: z.enum(["text", "value"]), target: TargetSchema, equals: z.string().optional(), contains: z.string().min(1).optional() }).strict(), ["equals", "contains"]),
  z.object({ kind: z.enum(["checked", "visible", "enabled"]), target: TargetSchema, expected: z.boolean() }).strict(),
]);
export const ActionSchema = z.union([
  z.object({ op: z.literal("click"), target: TargetSchema, button: z.enum(["left", "right", "middle"]).optional() }).strict(),
  z.object({ op: z.literal("fill"), target: TargetSchema, text: z.string().max(65536) }).strict(),
  z.object({ op: z.literal("set_checked"), target: TargetSchema, checked: z.boolean() }).strict(),
  exactlyOne(z.object({ op: z.literal("select_option"), target: TargetSchema, value: z.string().optional(), label: z.string().optional() }).strict(), ["value", "label"]),
  z.object({ op: z.literal("press_key"), target: TargetSchema, key: z.string().min(1).max(100) }).strict(),
  z.object({ op: z.literal("scroll"), target: TargetSchema.optional(), x: z.number().finite().optional(), y: z.number().finite() }).strict(),
  z.object({ op: z.literal("wait_for"), assertion, timeout_ms: z.number().int().min(1).max(10000).optional() }).strict(),
  z.object({ op: z.literal("assert"), assertion }).strict(),
]);
const request = z.object({ page_scope: ScopeSchema, request_id: z.string().min(1).max(128)
  .describe("Generate once before sending. Reuse the same ID after a lost reply; never replay using a new ID."),
  task_context: TaskContextSchema.optional().describe("Optional explicit task association returned by automation_task begin. Never guess a task from profile or time.") });
export const GetAutomationStatusSchema = z.object({ profile_id: z.string().min(1) }).strict();
export const SnapshotSchema = z.object({ profile_id: z.string().min(1), tab_id: z.string().optional(), page_scope: ScopeSchema.optional(),
  frame_id: z.string().optional(), query: z.string().max(2048).optional(), scope: z.string().max(2048).optional(),
  cursor: z.string().optional(), max_elements: z.number().int().min(1).max(1000).optional(), max_chars: z.number().int().min(MIN_SNAPSHOT_CHARS).max(MAX_SNAPSHOT_CHARS).optional(),
  task_context: TaskContextSchema.optional() }).strict();
export const SingleActionSchema = request.extend({ action: ActionSchema }).strict();
export const BatchSchema = request.extend({ actions: z.array(ActionSchema).min(1).max(20) }).strict();
const expectedFrame = { frame_id: z.string().min(1).optional(), exact: z.literal(true).optional() };
const expectedTarget = z.union([
  z.object({ ...expectedFrame, role: z.string().min(1), name: z.string() }).strict(),
  z.object({ ...expectedFrame, test_id: z.string().min(1) }).strict(),
  z.object({ ...expectedFrame, label: z.string().min(1) }).strict(),
  z.object({ ...expectedFrame, css: z.string().min(1) }).strict(),
]);
const expectedLeaf = z.union([
  exactlyOne(z.object({ type: z.literal("url_path_prefix"), value: z.string().min(1).optional(), value_key: valueKey.optional() }).strict(), ["value", "value_key"]),
  z.object({ type: z.literal("visible"), target: expectedTarget }).strict(),
  exactlyOne(z.object({ type: z.enum(["text_equals", "value_equals"]), target: expectedTarget, value: z.string().optional(), value_key: valueKey.optional() }).strict(), ["value", "value_key"]),
  z.object({ type: z.literal("checked"), target: expectedTarget, value: z.boolean() }).strict(),
  z.object({ type: z.literal("count"), target: expectedTarget, value: z.number().int().nonnegative() }).strict(),
]);
function expectation(depth: number): z.ZodTypeAny {
  if (depth === 0) return expectedLeaf;
  // all/any share one child-array schema instead of duplicating its entire
  // recursive subtree. Exactly one key preserves the existing wire shape.
  const group = z.record(z.enum(["all", "any"]), z.array(expectation(depth - 1)).min(1).max(MAX_EXPECTED_LEAVES))
    .refine(value => Object.keys(value).length === 1, "Supply exactly one all or any array");
  jsonConstraints.set(group._def, { minProperties: 1, maxProperties: 1 });
  return z.union([expectedLeaf, group]);
}
export const RunSchema = request.extend({ goal: z.string().min(1).max(8192), mode: z.enum(["profile", "standard"]).default("profile"),
  values: z.record(valueKey,
    z.object({ value: z.string().max(65536), exposure: z.enum(["local", "model"]).default("local") }).strict()).default({})
    .describe(`At most ${MAX_VALUE_KEYS} named values. Names stay unchanged; local values are not sent to Jev.`),
  expected: expectation(EXPECTED_DEPTH).optional()
    .describe(`Independent verification of the actual task result. Nested all/any has maximum depth ${EXPECTED_DEPTH} and at most ${MAX_EXPECTED_LEAVES} leaf assertions across the entire tree (aggregate limit checked at runtime). Use target.frame_id for an iframe. Every value_key must exist in values; this cross-field lookup is checked at runtime. A URL prefix must be nonempty, including when referenced by key.`),
  budget: z.object({ max_actions: z.number().int().min(1).max(50).default(20), max_seconds: z.number().min(1).max(120).default(60),
    max_model_calls: z.number().int().min(1).max(60).default(24) }).strict().default({}),
}).strict().superRefine((input, ctx) => {
  if (Object.keys(input.values).length > MAX_VALUE_KEYS)
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid value keys" });
  let leaves = 0;
  function visit(expected: unknown, path: Array<string | number>): void {
    if (!expected || typeof expected !== "object") return;
    const item = expected as Record<string, unknown>;
    if (Array.isArray(item.all)) { item.all.forEach((child, index) => visit(child, [...path, "all", index])); return; }
    if (Array.isArray(item.any)) { item.any.forEach((child, index) => visit(child, [...path, "any", index])); return; }
    leaves++;
    if (typeof item.value_key === "string") {
      if (!Object.hasOwn(input.values, item.value_key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, "value_key"], message: "Expected value_key must name a provided value" });
      else if (item.type === "url_path_prefix" && input.values[item.value_key]!.value.length === 0)
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, "value_key"], message: "Expected URL prefix must not be empty" });
    }
  }
  visit(input.expected, ["expected"]);
  if (leaves > MAX_EXPECTED_LEAVES) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Too many assertions" });
});
export const JobStatusSchema = z.object({ profile_id: z.string().min(1), job_id: z.string().min(1).optional(), request_id: z.string().min(1).max(128).optional(),
  after_sequence: z.number().int().nonnegative().optional(), wait_ms: z.number().int().min(0).max(10000).optional() }).strict()
  .refine(input => input.job_id !== undefined || input.request_id !== undefined, "Supply job_id or request_id");
export const JobCancelSchema = z.object({ profile_id: z.string().min(1), job_id: z.string().min(1) }).strict();
export const ReconcileSchema = z.object({ page_scope: ScopeSchema, action_id: z.string().min(1), snapshot_id: z.string().min(1),
  conclusion: z.enum(["confirmed_applied", "confirmed_not_applied", "continue_from_current"]), evidence: z.string().min(1).max(2048) }).strict();

export const ReportSectionSchema = z.enum(["summary", "timings", "analysis", "decisions", "actions", "feedback", "usage"]);
export const GetReportSchema = exactlyOne(z.object({
  task_id: reportId.optional(), operation_id: reportId.optional(), job_id: reportId.optional(), report_id: reportId.optional(),
  profile_id: reportId.optional().describe("Optional consistency filter. Does not create a new authorization scope."),
  include: z.array(ReportSectionSchema).min(1).max(7).default(["summary", "timings", "analysis", "decisions"]),
  detail_limit: z.number().int().min(1).max(200).default(50),
}).strict(), ["task_id", "operation_id", "job_id", "report_id"]);

export const ReportEventTypeSchema = z.enum(["span", "decision", "request", "action", "verification", "feedback"]);
export const ReportTraceSchema = exactlyOne(z.object({
  snapshot_id: reportId.optional(), report_id: reportId.optional(), task_id: reportId.optional(), operation_id: reportId.optional(),
  profile_id: reportId.optional(), event_types: z.array(ReportEventTypeSchema).min(1).max(6).optional(),
  decision_id: reportId.optional(), cursor: z.string().min(1).max(4096).optional(),
  limit: z.number().int().min(1).max(200).default(50),
}).strict(), ["snapshot_id", "report_id", "task_id", "operation_id"]);

export const ListAutomationTasksSchema = z.object({
  profile_id: reportId.optional(), from: z.string().datetime({ offset: true }).optional(), to: z.string().datetime({ offset: true }).optional(),
  state: z.enum(["running", "cancelling", "succeeded", "needs_host", "outcome_unknown", "cancelled", "failed", "interrupted", "aborted"]).optional(),
  mode: z.enum(["standard", "jev", "mixed"]).optional(), cursor: z.string().min(1).max(4096).optional(),
  limit: z.number().int().min(1).max(200).default(50),
}).strict();

export const AutomationTaskSchema = z.object({
  action: z.enum(["begin", "finish", "abort"]), profile_id: reportId,
  request_id: z.string().min(1).max(128), task_id: reportId.optional(),
  client_timing: z.object({ duration_ms: z.number().finite().nonnegative().max(31_536_000_000), scope: z.literal("client_end_to_end") }).strict().optional(),
  declared_result: z.enum(["succeeded", "failed", "cancelled"]).optional(),
}).strict().superRefine((input, ctx) => {
  if ((input.action === "begin") !== (input.task_id === undefined))
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["task_id"], message: "Begin omits task_id; finish and abort require task_id" });
  if (input.action !== "finish" && (input.client_timing !== undefined || input.declared_result !== undefined))
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Client timing and declared result belong only to finish" });
});
jsonConstraints.set(AutomationTaskSchema._def, {
  allOf: [
    { if: { properties: { action: { const: "begin" } } }, then: { not: { required: ["task_id"] } }, else: { required: ["task_id"] } },
    { if: { properties: { action: { enum: ["begin", "abort"] } } }, then: { not: { anyOf: [{ required: ["client_timing"] }, { required: ["declared_result"] }] } } },
  ],
});

/** Same source of truth as gateway parsing. Inline finite schemas are accepted
 * by older MCP clients without resolving external definitions or references. */
export const AUTOMATION_SCHEMAS = {
  get_automation_status: GetAutomationStatusSchema,
  browser_snapshot: SnapshotSchema,
  browser_action: SingleActionSchema,
  browser_batch: BatchSchema,
  browser_run: RunSchema,
  browser_job_status: JobStatusSchema,
  browser_job_cancel: JobCancelSchema,
  browser_reconcile: ReconcileSchema,
  automation_get_report: GetReportSchema,
  automation_list_tasks: ListAutomationTasksSchema,
  automation_trace: ReportTraceSchema,
  automation_task: AutomationTaskSchema,
};
type AutomationToolName = keyof typeof AUTOMATION_SCHEMAS;

/** Factor identical property schemas out of strict object unions. Each branch
 * retains its required fields, differing constraints and allowed property names,
 * so this changes representation only and avoids repeating target schemas. */
function compactObjectUnion(schema: JsonSchema7Type | undefined): JsonSchema7Type | undefined {
  if (!schema || typeof schema !== "object" || !("anyOf" in schema) || !Array.isArray(schema.anyOf)) return schema;
  const branches = schema.anyOf as Array<Record<string, unknown>>;
  if (branches.length < 2 || branches.some(branch => !branch || branch.type !== "object" || branch.additionalProperties !== false || !branch.properties)) return schema;
  const alternatives = new Map<string, unknown[]>();
  for (const branch of branches) for (const [key, value] of Object.entries(branch.properties as Record<string, unknown>)) {
    const entries = alternatives.get(key) ?? [];
    if (!entries.some(entry => JSON.stringify(entry) === JSON.stringify(value))) entries.push(value);
    alternatives.set(key, entries);
  }
  const properties = Object.fromEntries([...alternatives].map(([key, values]) => [key, values.length === 1 ? values[0]
    : values.every(value => value && typeof value === "object" && "const" in value)
      ? { enum: values.map(value => (value as { const: unknown }).const) } : {}]));
  const compacted = {
    ...schema, type: "object", properties, additionalProperties: false,
    anyOf: branches.map(branch => {
      const { type: _type, properties: oldProperties, additionalProperties: _additional, ...rest } = branch;
      const entries = Object.entries(oldProperties as Record<string, unknown>);
      const different = Object.fromEntries(entries.filter(([key]) => alternatives.get(key)!.length > 1));
      return { ...rest, ...(Object.keys(different).length ? { properties: different } : {}),
        propertyNames: { enum: entries.map(([key]) => key) } };
    }),
  } as JsonSchema7Type;
  return JSON.stringify(compacted).length < JSON.stringify(schema).length ? compacted : schema;
}

function inputSchema(name: AutomationToolName): Tool["inputSchema"] {
  const json = zodToJsonSchema(AUTOMATION_SCHEMAS[name], { $refStrategy: "none", target: "jsonSchema7",
    postProcess: (schema, definition) => compactObjectUnion(schema && typeof schema === "object" && jsonConstraints.has(definition)
      ? { ...schema, ...jsonConstraints.get(definition) } : schema),
  });
  const { $schema: _dialect, ...schema } = json;
  // Zod refinements are arbitrary functions; project representable ones here.
  if (name === "browser_run") {
    const properties = (schema as { properties: Record<string, Record<string, unknown>> }).properties;
    properties.values!.maxProperties = MAX_VALUE_KEYS;
  }
  if (name === "browser_job_status") Object.assign(schema, { anyOf: [{ required: ["job_id"] }, { required: ["request_id"] }] });
  return withProfileNumber(schema as Tool["inputSchema"]);
}
const makeTool = (name: AutomationToolName, description: string): Tool => ({ name, description, inputSchema: inputSchema(name),
  ...(AUTOMATION_REPORT_TOOL_NAMES.has(name) ? { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }
    : name === "automation_task" ? { annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } } : {}),
});
export const AUTOMATION_TOOLS: Tool[] = [
  makeTool("get_automation_status", "Read saved/effective per-profile automation status and current pages. No model request. Ordinary tools always work without Jev."),
  makeTool("browser_snapshot", "Read compact semantic controls with exact node refs; includes iframe/shadow coverage and truncation. Never calls Jev. Use returned page_scope and refs for actions."),
  makeTool("browser_action", "Execute one deterministic Playwright action without Jev. Bind to a fresh ref or a strict unique locator. If outcome_unknown, observe and reconcile; do not retry the action."),
  makeTool("browser_batch", "Execute known steps sequentially without Jev; stops at first failure or uncertainty. Not a transaction; never replay completed steps."),
  makeTool("browser_run", "Delegate a bounded goal to optional Jev using the profile setting. Disabled/missing key returns needs_host: continue on the same page with ordinary tools. Cannot enable Jev. Use sufficient independent expected assertions."),
  makeTool("browser_job_status", "Query or long-poll a host-owned job; supply job_id or original request_id. Renews a 30s client lease. Prefer wait_ms=10000; normal HTTP response close does not cancel jobs. Unknown effects require fresh observation and reconciliation."),
  makeTool("browser_job_cancel", "Stop accepting further actions. An already dispatched action must settle before the job releases its writer. Never closes the browser."),
  makeTool("browser_reconcile", "After outcome_unknown, inspect a NEW snapshot acquired after that action. Attest what was independently observed to clear the writer block. This never replays an action or resumes a finished job."),
  makeTool("automation_get_report", "Read one automation's timing, analysis, decisions and optional action/usage/feedback records. Supply exactly one task, operation, job or report ID. A report ID pins its snapshot. Works without Jev or a running browser. Missing data is explicit; does not replay actions, call a model or renew job leases."),
  makeTool("automation_list_tasks", "Find recorded automations by profile, time, state or actual mode. Use returned IDs with automation_get_report. Read-only and paginated; never guesses which concurrent task the user meant."),
  makeTool("automation_trace", "Read more events or a decision from a recorded report snapshot. Follow the returned continuation arguments exactly for stable pagination. No live page access, browser execution, model request or job-lease renewal."),
  makeTool("automation_task", "Begin or finish an explicitly correlated automation task. Pass returned task_id in task_context of browser tools. Finish records the caller's declared result/timing separately from independent verification. Abort only closes the reporting context, never cancels or replays browser actions. Reuse request_id on retry."),
];

/** Protocol-only renaming. Values and rule text are not parsed or interpolated. */
export function toAutomationWire(value: unknown): any {
  if (Array.isArray(value)) return value.map(toAutomationWire);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`), toAutomationWire(item)]));
  return value;
}
export function fromAutomationWire(value: unknown): any {
  if (Array.isArray(value)) return value.map(fromAutomationWire);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), fromAutomationWire(item)]));
  return value;
}
