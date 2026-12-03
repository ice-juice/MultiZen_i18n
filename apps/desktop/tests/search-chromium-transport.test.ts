import { describe, expect, it, vi } from "vitest";
const transport = vi.hoisted(() => ({ connect: vi.fn(), version: vi.fn() }));
vi.mock("chrome-remote-interface", () => ({ default: Object.assign(transport.connect, { Version: transport.version }) }));
import { applyChromiumSearchWithConnection, connectChromiumSearchControl } from "../src/main/search/chromiumSearch";

function connection() {
  const order: string[] = [];
  const send = vi.fn(async (method: string, _params?: Record<string, unknown>, _session?: string): Promise<any> => {
    order.push(method);
    if (method === "Target.createTarget") return { targetId: "owned-target" };
    if (method === "Target.attachToTarget") return { sessionId: "owned-session" };
    if (method === "Runtime.evaluate") return { result: { value: { defaults: [{ modelIndex: 0, name: "Google", keyword: "g", url: "https://www.google.com/search?q=%s", default: true, canBeDefault: true }], actives: [], others: [] } } };
    if (method === "Page.navigate" || method === "Target.closeTarget") return {};
    throw Error(`Unexpected protocol method ${method}`);
  });
  const close = vi.fn(async () => { order.push("disconnect"); });
  return { send, close, order };
}

describe("Chromium search browser-level control scope", () => {
  it("normalizes IPv6 discovery while retaining the local browser socket and port", async () => {
    const c = connection();
    transport.version.mockResolvedValueOnce({ webSocketDebuggerUrl: "ws://[::1]:9222/devtools/browser/owned" });
    transport.connect.mockResolvedValueOnce(c);
    expect(await connectChromiumSearchControl("http://[::1]:9222")).toBe(c);
    expect(transport.version).toHaveBeenCalledWith({ host: "::1", port: 9222 });
    expect(transport.connect).toHaveBeenCalledWith({ target: "ws://[::1]:9222/devtools/browser/owned", local: true });
  });

  it("waits through an initial owned-document context switch using read-only operations", async () => {
    const c = connection(), normal = c.send.getMockImplementation()!;
    let firstRead = true;
    c.send.mockImplementation((method, params, session) => {
      if (method === "Runtime.evaluate" && firstRead) { firstRead = false; return Promise.reject(Error("Cannot find default execution context")); }
      return normal(method, params, session);
    });
    expect(await applyChromiumSearchWithConnection(c, "google")).toMatchObject({ state: "applied" });
    const evaluations = c.send.mock.calls.filter(([method]) => method === "Runtime.evaluate");
    expect(evaluations).toHaveLength(2);
    expect(evaluations.every(([, params]) => String(params!.expression).endsWith('({"action":"read"})'))).toBe(true);
  });

  it("does not retry an add whose execution context was lost after the model became ready", async () => {
    const c = connection(), normal = c.send.getMockImplementation()!;
    c.send.mockImplementation((method, params, session) => {
      if (method !== "Runtime.evaluate") return normal(method, params, session);
      if (String(params!.expression).includes('"action":"add"')) return Promise.reject(Error("Execution context was destroyed"));
      return Promise.resolve({ result: { value: { defaults: [{ modelIndex: 0, name: "No Search", keyword: "none", url: "http://%s", default: true, canBeDefault: true }], actives: [], others: [] } } });
    });
    expect(await applyChromiumSearchWithConnection(c, "google")).toMatchObject({ state: "failed", reasonCode: "SEARCH_APPLY_FAILED", actualName: "No Search" });
    expect(c.send.mock.calls.filter(([method, params]) => method === "Runtime.evaluate" && String(params!.expression).includes('"action":"add"'))).toHaveLength(1);
    expect(c.send.mock.calls.some(([method, params]) => method === "Runtime.evaluate" && String(params!.expression).includes('"action":"default"'))).toBe(false);
  });

  it("attaches only its background target and leaves browser defaults and other targets alone", async () => {
    const c = connection();
    expect(await applyChromiumSearchWithConnection(c, "google")).toMatchObject({ state: "applied", actualProvider: "google", adapterVersion: "native-settings-v2" });
    expect(c.send).toHaveBeenCalledWith("Target.createTarget", { url: "about:blank", background: true });
    expect(c.send).toHaveBeenCalledWith("Target.attachToTarget", { targetId: "owned-target", flatten: true });
    expect(c.send).toHaveBeenCalledWith("Page.navigate", { url: "chrome://settings/searchEngines" }, "owned-session");
    expect(c.send.mock.calls.filter(([method]) => method === "Runtime.evaluate").every(([, , session]) => session === "owned-session")).toBe(true);
    expect(c.send).toHaveBeenCalledWith("Target.closeTarget", { targetId: "owned-target" });
    expect(c.order.at(-2)).toBe("Target.closeTarget"); expect(c.order.at(-1)).toBe("disconnect");
    expect(c.order).not.toContain("Browser.close"); expect(c.order).not.toContain("Target.setAutoAttach");
    expect(c.close).toHaveBeenCalledTimes(1);
  });

  it("closes the owned target and disconnects when its navigation fails", async () => {
    const c = connection(), normal = c.send.getMockImplementation()!;
    c.send.mockImplementation((method, params, session) => method === "Page.navigate" ? Promise.reject(Error("navigation refused")) : normal(method, params, session));
    expect(await applyChromiumSearchWithConnection(c, "google")).toMatchObject({ state: "failed", reasonCode: "SEARCH_APPLY_FAILED" });
    expect(c.send.mock.calls.some(([method]) => method === "Runtime.evaluate")).toBe(false);
    expect(c.send).toHaveBeenCalledWith("Target.closeTarget", { targetId: "owned-target" });
    expect(c.close).toHaveBeenCalledTimes(1);
  });

  it("retains late target creation ownership after the acquisition deadline", async () => {
    vi.useFakeTimers();
    try {
      const c = connection(), normal = c.send.getMockImplementation()!;
      let resolveCreation!: (value: unknown) => void;
      c.send.mockImplementation((method, params, session) => method === "Target.createTarget" ? new Promise(resolve => { resolveCreation = resolve; }) : normal(method, params, session));
      const application = applyChromiumSearchWithConnection(c, "google");
      await vi.advanceTimersByTimeAsync(5001);
      expect(c.close).not.toHaveBeenCalled();
      resolveCreation({ targetId: "late-owned-target" });
      expect(await application).toMatchObject({ state: "failed", reasonCode: "SEARCH_NATIVE_TIMEOUT" });
      expect(c.send).toHaveBeenCalledWith("Target.closeTarget", { targetId: "late-owned-target" });
      expect(c.order).toEqual(["Target.closeTarget", "disconnect"]);
    } finally { vi.useRealTimers(); }
  });

  it.each(["http://remote.example:9222", "ws://127.0.0.1:9222/devtools/page/user", "ws://user:pass@127.0.0.1:9222/devtools/browser/x", "https://127.0.0.1:9222"])("rejects non-browser or nonlocal control endpoint %s before connecting", async endpoint => {
    await expect(connectChromiumSearchControl(endpoint)).rejects.toThrow("SEARCH_CONTROL_ENDPOINT_INVALID");
  });
});
