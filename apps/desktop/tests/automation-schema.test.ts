import { describe, expect, it } from "vitest";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { AUTOMATION_SCHEMAS, AUTOMATION_TOOLS, RunSchema } from "../../../packages/mcp-server/src/automation";

type ToolName = keyof typeof AUTOMATION_SCHEMAS;
const validator = new AjvJsonSchemaValidator();
const validators = Object.fromEntries(AUTOMATION_TOOLS.map(tool => [tool.name, validator.getValidator(tool.inputSchema)]));
const scope = { service_generation: "s", profile_id: "p", launch_generation: "l", tab_id: "t" };
const request = { page_scope: scope, request_id: "request" };
const run = { ...request, goal: "Find the fixture" };
const leaf = { type: "text_equals", target: { role: "status", name: "Result" }, value: "Found" };

function both(name: ToolName, input: unknown, accepted: boolean) {
  expect(validators[name]!(input).valid, `${name}: advertised JSON Schema`).toBe(accepted);
  expect(AUTOMATION_SCHEMAS[name].safeParse(input).success, `${name}: runtime Zod schema`).toBe(accepted);
}

describe("advertised MCP automation schemas match input validation", () => {
  it("compiles every advertised schema with the SDK validator and needs no references", () => {
    expect(AUTOMATION_TOOLS.map(tool => tool.name).sort()).toEqual(Object.keys(AUTOMATION_SCHEMAS).sort());
    function inspect(value: unknown) {
      if (!value || typeof value !== "object") return;
      for (const [name, child] of Object.entries(value)) {
        expect(["$ref", "$defs", "definitions", "$schema"]).not.toContain(name);
        inspect(child);
      }
    }
    for (const tool of AUTOMATION_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
      inspect(tool.inputSchema);
    }
  });

  const validActions = [
    { op: "click", target: { ref: "r1", snapshot_id: "snap-1" } },
    { op: "fill", target: { locator: { kind: "label", value: "Name" } }, text: "Jane" },
    { op: "set_checked", target: { frame_id: "frame-2", locator: { kind: "role", role: "checkbox", name: "Agree" } }, checked: true },
    { op: "select_option", target: { locator: { kind: "css", value: "select" } }, value: "one" },
    { op: "press_key", target: { locator: { kind: "testId", value: "search" } }, key: "Enter" },
    { op: "scroll", y: 200 },
    { op: "wait_for", assertion: { kind: "text", target: { ref: "r2" }, contains: "done" }, timeout_ms: 10000 },
    { op: "assert", assertion: { kind: "enabled", target: { ref: "r3" }, expected: false } },
  ];
  it.each(validActions)("accepts a complete $op action", action => both("browser_action", { ...request, action }, true));

  it.each([
    { op: "click" },
    { op: "fill", target: {}, text: "x" },
    { op: "fill", target: { ref: "r" } },
    { op: "click", target: { ref: "r" }, text: "extra" },
    { op: "click", target: { ref: "r", locator: { kind: "css", value: "button" } } },
    { op: "click", target: { locator: { kind: "role", role: "button" } } },
    { op: "set_checked", target: { ref: "r" }, checked: "true" },
    { op: "wait_for", assertion: { kind: "enabled", target: { ref: "r" } } },
    { op: "wait_for", assertion: { kind: "title", equals: "x" }, timeout_ms: 10001 },
    { op: "press_key", target: { ref: "r" }, key: "x".repeat(101) },
    { op: "fill", target: { ref: "r" }, text: "x".repeat(65537) },
  ])("rejects incomplete, extra or oversized action fields", action => both("browser_action", { ...request, action }, false));

  it("enforces all scope fields and request identifiers", () => {
    for (const field of Object.keys(scope)) {
      const invalid = { ...scope }; delete invalid[field as keyof typeof invalid];
      both("browser_action", { ...request, page_scope: invalid, action: validActions[0] }, false);
    }
    both("browser_action", { ...request, request_id: "", action: validActions[0] }, false);
    both("browser_action", { ...request, request_id: "x".repeat(129), action: validActions[0] }, false);
    both("browser_batch", { ...request, actions: [] }, false);
    both("browser_batch", { ...request, actions: Array.from({ length: 20 }, () => validActions[0]) }, true);
    both("browser_batch", { ...request, actions: Array.from({ length: 21 }, () => validActions[0]) }, false);
  });

  it("requires exactly one select value or label, including valid empty option values", () => {
    const action = { op: "select_option", target: { ref: "r" } };
    both("browser_action", { ...request, action }, false);
    both("browser_action", { ...request, action: { ...action, value: "one", label: "One" } }, false);
    both("browser_action", { ...request, action: { ...action, value: "" } }, true);
    both("browser_action", { ...request, action: { ...action, label: "One" } }, true);
  });

  it.each(["url", "title", "text", "value"])("requires exactly one meaningful comparator for %s", kind => {
    const base = { kind, ...(["text", "value"].includes(kind) ? { target: { ref: "r" } } : {}) };
    const input = (comparison: Record<string, unknown>) => ({ ...request, action: { op: "assert", assertion: { ...base, ...comparison } } });
    both("browser_action", input({}), false);
    both("browser_action", input({ equals: "x", contains: "x" }), false);
    both("browser_action", input({ contains: "" }), false);
    both("browser_action", input({ contains: "done" }), true);
    both("browser_action", input({ equals: "" }), true);
  });

  it("preserves branch restrictions when shared target schemas are compacted", () => {
    const candidates = { target: { ref: "r" }, text: "x", checked: true, value: "x", label: "x", key: "Enter",
      x: 2, y: 4, button: "left", timeout_ms: 10, assertion: { kind: "title", equals: "x" }, extra: true };
    for (const action of validActions) for (const [key, value] of Object.entries(candidates)) {
      if (Object.hasOwn(action, key)) continue;
      const input = { ...request, action: { ...action, [key]: value } };
      both("browser_action", input, AUTOMATION_SCHEMAS.browser_action.safeParse(input).success);
    }
  });

  it("expresses the runtime snapshot character bounds", () => {
    for (const [max_chars, accepted] of [[255, false], [256, true], [64000, true], [64001, false]] as const)
      both("browser_snapshot", { profile_id: "p", max_chars }, accepted);
    both("browser_snapshot", { profile_id: "p", max_elements: 1000 }, true);
    both("browser_snapshot", { profile_id: "p", max_elements: 1001 }, false);
    both("browser_snapshot", { profile_id: "p", query: "x".repeat(2049) }, false);
  });

  it("defines finite expected trees, frame selectors and rejects unrecognized assertions", () => {
    both("browser_run", { ...run, expected: { nonsense: true } }, false);
    both("browser_run", { ...run, expected: { all: [] } }, false);
    both("browser_run", { ...run, expected: { all: [leaf], any: [leaf] } }, false);
    both("browser_run", { ...run, expected: { ...leaf, target: { ...leaf.target, frame_id: "frame-2" } } }, true);
    both("browser_run", { ...run, expected: { all: [{ any: [{ all: [leaf] }] }] } }, true);
    both("browser_run", { ...run, expected: { all: [{ any: [{ all: [{ any: [leaf] }] }] }] } }, false);
    both("browser_run", { ...run, expected: { all: Array.from({ length: 21 }, () => leaf) } }, false);
  });

  it("documents and enforces the aggregate assertion limit beyond JSON Schema's local array limits", () => {
    const expected = { all: [{ any: Array.from({ length: 10 }, () => leaf) }, { any: Array.from({ length: 11 }, () => leaf) }] };
    expect(RunSchema.safeParse({ ...run, expected }).success).toBe(false);
    const schema = AUTOMATION_TOOLS.find(tool => tool.name === "browser_run")!.inputSchema;
    expect((schema.properties!.expected as { description: string }).description).toContain("20 leaf assertions across the entire tree");
    expect((schema.properties!.expected as { description: string }).description).toContain("aggregate limit checked at runtime");
  });

  it("requires the target and typed value appropriate to each expected assertion", () => {
    const target = { css: "#result" };
    for (const type of ["visible", "text_equals", "value_equals", "checked", "count"])
      both("browser_run", { ...run, expected: { type } }, false);
    for (const type of ["text_equals", "value_equals", "checked", "count"])
      both("browser_run", { ...run, expected: { type, target } }, false);
    both("browser_run", { ...run, expected: { type: "visible", target } }, true);
    both("browser_run", { ...run, expected: { type: "visible", target, value: true } }, false);
    both("browser_run", { ...run, expected: { type: "checked", target, value: false } }, true);
    both("browser_run", { ...run, expected: { type: "checked", target, value: "false" } }, false);
    both("browser_run", { ...run, expected: { type: "count", target, value: 0 } }, true);
    both("browser_run", { ...run, expected: { type: "count", target, value: -1 } }, false);
    both("browser_run", { ...run, expected: { type: "count", target, value: 1.5 } }, false);
    both("browser_run", { ...run, expected: { type: "count", target, value: "1" } }, false);
    both("browser_run", { ...run, expected: { type: "text_equals", target, value: "" } }, true);
    both("browser_run", { ...run, expected: { type: "value_equals", target, value: "" } }, true);
    both("browser_run", { ...run, expected: { type: "url_path_prefix", value: "" } }, false);
    both("browser_run", { ...run, expected: { type: "url_path_prefix", value: "/" } }, true);
    both("browser_run", { ...run, expected: { type: "url_path_prefix", target, value: "/" } }, false);
  });

  it("accepts one expected locator with optional frame and exact:true but rejects ambiguity", () => {
    const locators = [{ role: "status", name: "" }, { test_id: "result" }, { label: "Result" }, { css: "#result" }];
    for (const target of locators) {
      both("browser_run", { ...run, expected: { type: "visible", target } }, true);
      both("browser_run", { ...run, expected: { type: "visible", target: { ...target, exact: true, frame_id: "frame-2" } } }, true);
      both("browser_run", { ...run, expected: { type: "visible", target: { ...target, exact: false } } }, false);
      both("browser_run", { ...run, expected: { type: "visible", target: { ...target, frame_id: "" } } }, false);
      for (const other of locators) if (other !== target)
        both("browser_run", { ...run, expected: { type: "visible", target: { ...target, ...other } } }, false);
    }
    for (const target of [{}, { role: "status" }, { name: "Result" }, { frame_id: "f" }, { css: "" }, { test_id: "" }, { label: "" }])
      both("browser_run", { ...run, expected: { type: "visible", target } }, false);
  });

  it("validates value references in every nested expected branch without changing caller keys", () => {
    const values = { first_name: { value: "" }, result_path: { value: "/" } };
    const referenced = { type: "value_equals", target: { label: "First name" }, value_key: "first_name" };
    both("browser_run", { ...run, values, expected: referenced }, true);
    both("browser_run", { ...run, values, expected: { ...referenced, value: "" } }, false);
    both("browser_run", { ...run, values, expected: { type: "url_path_prefix", value_key: "result_path" } }, true);
    const missing = { all: [{ any: [referenced, { ...referenced, value_key: "not_provided" }] }] };
    const result = RunSchema.safeParse({ ...run, values, expected: missing });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: ["expected", "all", 0, "any", 1, "value_key"] }),
    ]));
    expect(RunSchema.safeParse({ ...run, values, expected: { ...referenced, value_key: "toString" } }).success).toBe(false);
    expect(RunSchema.safeParse({ ...run, values, expected: { type: "url_path_prefix", value_key: "first_name" } }).success).toBe(false);
    const description = AUTOMATION_TOOLS.find(tool => tool.name === "browser_run")!.inputSchema.properties!.expected as { description: string };
    expect(description.description).toContain("Every value_key must exist in values");
  });

  it("enforces value names, count, fields and sizes without converting caller-owned keys", () => {
    const values = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`value_${i}`, { value: "x" }]));
    both("browser_run", { ...run, values }, true);
    both("browser_run", { ...run, values: { ...values, one_extra: { value: "x" } } }, false);
    both("browser_run", { ...run, values: { "invalid.key": { value: "x" } } }, false);
    both("browser_run", { ...run, values: { name: { value: "x", arbitrary: true } } }, false);
    both("browser_run", { ...run, values: { name: { value: "x".repeat(65537) } } }, false);
    const parsed = RunSchema.parse({ ...run, values: { first_name: { value: "x" } } });
    expect(parsed.values).toEqual({ first_name: { value: "x", exposure: "local" } });
    expect(parsed.budget).toEqual({ max_actions: 20, max_seconds: 60, max_model_calls: 24 });
  });

  it("advertises all budget bounds, defaults and goal length", () => {
    both("browser_run", run, true);
    both("browser_run", { ...run, goal: "" }, false);
    both("browser_run", { ...run, goal: "x".repeat(8193) }, false);
    for (const [field, maximum] of [["max_actions", 50], ["max_seconds", 120], ["max_model_calls", 60]] as const) {
      both("browser_run", { ...run, budget: { [field]: 0 } }, false);
      both("browser_run", { ...run, budget: { [field]: maximum } }, true);
      both("browser_run", { ...run, budget: { [field]: maximum + 1 } }, false);
    }
    both("browser_run", { ...run, budget: { extra: 1 } }, false);
  });

  it("requires a nonempty job ID or request ID in both schemas", () => {
    both("browser_job_status", { profile_id: "p" }, false);
    both("browser_job_status", { profile_id: "p", job_id: "" }, false);
    both("browser_job_status", { profile_id: "p", request_id: "" }, false);
    both("browser_job_status", { profile_id: "p", job_id: "j" }, true);
    both("browser_job_status", { profile_id: "p", request_id: "r" }, true);
    both("browser_job_status", { profile_id: "p", job_id: "j", request_id: "r", wait_ms: 10000 }, true);
    both("browser_job_status", { profile_id: "p", job_id: "j", wait_ms: 10001 }, false);
    both("browser_job_status", { profile_id: "p", job_id: "j", after_sequence: -1 }, false);
  });
});
