import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({ exposed: new Map<string, any>(), invoke: vi.fn() }));
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: (name: string, api: unknown) => bridge.exposed.set(name, api) },
  ipcRenderer: { invoke: bridge.invoke, on: vi.fn(), off: vi.fn(), send: vi.fn() },
}));
import "../src/preload/index";

beforeEach(() => bridge.invoke.mockReset());

describe("desktop report query bridge", () => {
  it("forwards report IDs and section selection without rewriting snake-case data", async () => {
    const api = [...bridge.exposed.values()].find(value => value?.automation?.getReport);
    expect(api).toBeDefined();
    const input = { report_id: "report_example", include: ["summary", "decisions"], detail_limit: 2 };
    const report = { report_id: "report_example", decisions: { items: [{ decision_id: "decision_1", action_op: "click" }] } };
    bridge.invoke.mockResolvedValue(report);
    expect(await api.automation.getReport(input)).toEqual(report);
    expect(bridge.invoke).toHaveBeenCalledWith("automation:reports:get", input);
  });

  it("supports empty task search and exact continuation parameters", async () => {
    const api = [...bridge.exposed.values()].find(value => value?.automation?.getReport);
    bridge.invoke.mockResolvedValue({ tasks: [] });
    await api.automation.listTasks();
    expect(bridge.invoke).toHaveBeenLastCalledWith("automation:reports:list", {});
    const continuation = { snapshot_id: "report_example", event_types: ["decision"], cursor: "opaque_cursor", limit: 50 };
    await api.automation.trace(continuation);
    expect(bridge.invoke).toHaveBeenLastCalledWith("automation:reports:trace", continuation);
  });

  it("preserves machine error codes and removes diagnostic text from UI errors", async () => {
    const api = [...bridge.exposed.values()].find(value => value?.automation?.getReport);
    bridge.invoke.mockResolvedValue({ __multizenUiError: true, errorCode: "REPORT_NOT_FOUND", message: "SENSITIVE_DIAGNOSTIC_NOT_FOR_UI" });
    const error = await api.automation.getReport({ task_id: "missing" }).catch((value: Error) => value);
    expect(error).toMatchObject({ errorCode: "REPORT_NOT_FOUND" });
    expect(error.message).not.toContain("SENSITIVE_DIAGNOSTIC_NOT_FOR_UI");
  });
});
