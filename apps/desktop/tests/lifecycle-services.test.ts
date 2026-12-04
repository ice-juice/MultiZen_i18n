import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createServer, request, type Server as HttpServer } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { AppLifecycle } from "../src/main/AppLifecycle";
import { createMultizenMcpServer } from "../../../packages/mcp-server/src/server";
import { HttpTransport } from "../../../packages/mcp-server/src/HttpTransport";

const shared = vi.hoisted(() => ({ updater: null as any, firefox: [] as any[] }));
vi.mock("playwright-core", () => ({ firefox: {} }));
vi.mock("camoufox-js", () => ({ launchOptions: vi.fn() }));
vi.mock("electron", () => ({ app: { isPackaged: true, getVersion: () => "1.0.0" } }));
vi.mock("electron-updater", async () => {
  const { EventEmitter } = await import("node:events");
  shared.updater = Object.assign(new EventEmitter(), { setFeedURL: vi.fn(), checkForUpdates: vi.fn().mockResolvedValue(null), quitAndInstall: vi.fn(), autoDownload: true });
  return { default: { autoUpdater: shared.updater } };
});
vi.mock("../src/main/engineRegistry.ts", () => ({ isChromiumEngine: (engine: string) => engine === "cloakbrowser" }));
vi.mock("../src/main/ChromiumBrowserDriver.ts", () => ({ browserDataDirForEngine: (path: string) => path }));
vi.mock("../src/main/FirefoxBrowserDriver.ts", async () => {
  const { EventEmitter } = await import("node:events");
  return { FirefoxBrowserDriver: class extends EventEmitter {
    launch = vi.fn(async (id: string) => ({ id }));
    closeAll = vi.fn().mockResolvedValue(undefined);
    constructor() { super(); shared.firefox.push(this); }
  } };
});
import { EngineRouter } from "../src/main/engineRouter";
import { UpdaterService } from "../src/main/UpdaterService";
import { EngineUpdateService } from "../src/main/EngineUpdateService";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function tick() { await Promise.resolve(); await Promise.resolve(); }
const settings = { autoUpdate: true, engineAutoUpdate: true } as any;

function routerFixture(engine = "cloakbrowser") {
  const chromium = Object.assign(new EventEmitter(), {
    launch: vi.fn(async (id: string) => ({ id })), closeAll: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined), isRunning: vi.fn().mockReturnValue(true),
  });
  const ensure = vi.fn().mockResolvedValue({ kind: "ready" });
  const maintenance = { busy: false };
  const router = new EngineRouter({ profileManager: { get: () => ({ engine }) }, engineRegistry: { get: () => ({ ensure, isOfflineBusy: () => maintenance.busy }) }, getDefaultEngine: () => "cloakbrowser", chromiumDriver: chromium } as any);
  return { router, chromium, ensure, maintenance };
}

describe("EngineRouter shutdown boundary", () => {
  beforeEach(() => { shared.firefox.length = 0; });
  it("counts pending launches and close cleanup as engine use for offline import", async () => {
    const { router, chromium } = routerFixture(); const started = deferred<any>();
    chromium.launch.mockReturnValueOnce(started.promise);
    const launch = router.launch("owned"); await tick();
    expect(router.isEngineInUse("cloakbrowser")).toBe(true); expect(router.isEngineInUse("camoufox")).toBe(false);
    started.resolve({ id: "owned" }); await launch;
    const stopped = deferred();
    chromium.close.mockImplementationOnce(async () => { chromium.emit("running-changed", { kind: "closed", profileId: "owned" }); await stopped.promise; });
    const close = router.close("owned"); await tick();
    expect(router.isEngineInUse("cloakbrowser")).toBe(true);
    stopped.resolve(); await close; expect(router.isEngineInUse("cloakbrowser")).toBe(false);
  });
  it("rejects a new launch synchronously while an offline kernel operation owns the engine", async () => {
    const { router, chromium, maintenance } = routerFixture(); maintenance.busy = true;
    await expect(router.launch("owned")).rejects.toMatchObject({ errorCode: "KERNEL_BUSY" });
    expect(chromium.launch).not.toHaveBeenCalled(); expect(router.isEngineInUse("cloakbrowser")).toBe(false);
  });
  it("holds a restart until the previous close and route release finish", async () => {
    const { router, chromium } = routerFixture();
    const stopping = deferred();
    await router.launch("same");
    chromium.close.mockImplementationOnce(async () => {
      chromium.emit("running-changed", { kind: "closed", profileId: "same" });
      await stopping.promise;
    });
    const closed = router.close("same"); await tick();
    const restarted = router.launch("same");
    expect(router.close("same")).toBe(closed);
    expect(chromium.launch).toHaveBeenCalledTimes(1);
    stopping.resolve(); await closed; await restarted;
    expect(chromium.launch).toHaveBeenCalledTimes(2);
    expect(router.isRunning("same")).toBe(true);
  });
  it("a close accepted during launch waits for and closes that exact launch", async () => {
    const { router, chromium } = routerFixture(); const starting = deferred<any>();
    chromium.launch.mockReturnValueOnce(starting.promise);
    const launch = router.launch("same"); await tick();
    const close = router.close("same"); await tick();
    expect(chromium.close).not.toHaveBeenCalled();
    starting.resolve({ id: "same" }); await launch; await close;
    expect(chromium.close).toHaveBeenCalledExactlyOnceWith("same");
    expect(router.isRunning("same")).toBe(false);
  });
  it("waits for an already-running launch before driver cleanup and blocks any later launch", async () => {
    const { router, chromium } = routerFixture();
    const started = deferred();
    const pending = deferred<any>();
    chromium.launch.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
    const launch = router.launch("first");
    await started.promise;
    const close = router.closeAll();
    expect(router.closeAll()).toBe(close);
    await expect(router.launch("later")).rejects.toThrow("shutting down");
    expect(chromium.closeAll).not.toHaveBeenCalled();
    pending.resolve({ id: "first" });
    await launch;
    await close;
    expect(chromium.closeAll).toHaveBeenCalledTimes(1);
    expect(router.isRunning("first")).toBe(false);
  });
  it("does not start a browser when shutdown wins during binary resolution", async () => {
    const { router, ensure, chromium } = routerFixture();
    const pending = deferred<any>();
    ensure.mockReturnValueOnce(pending.promise);
    const launch = router.launch("first");
    const rejected = expect(launch).rejects.toThrow("shutting down");
    const close = router.closeAll();
    pending.resolve({ kind: "ready" });
    await rejected;
    await close;
    expect(chromium.launch).not.toHaveBeenCalled();
    expect(chromium.closeAll).toHaveBeenCalledTimes(1);
  });
  it("deduplicates accepted launches and still cleans drivers after a launch rejection", async () => {
    const { router, chromium } = routerFixture();
    const pending = deferred<any>();
    chromium.launch.mockReturnValueOnce(pending.promise);
    const launch = router.launch("same");
    expect(router.launch("same")).toBe(launch);
    await tick();
    await tick();
    const rejected = expect(launch).rejects.toThrow("launch failed");
    const close = router.closeAll();
    pending.reject(new Error("launch failed"));
    await rejected;
    await close;
    expect(chromium.launch).toHaveBeenCalledTimes(1);
    expect(chromium.closeAll).toHaveBeenCalledTimes(1);
  });
  it("constructs only one Firefox driver for concurrent profiles and cleans it even if Chromium fails", async () => {
    const { router, chromium } = routerFixture("camoufox");
    await Promise.all([router.launch("one"), router.launch("two")]);
    expect(shared.firefox).toHaveLength(1);
    chromium.closeAll.mockRejectedValueOnce(new Error("chromium close failed"));
    await expect(router.closeAll()).rejects.toBeInstanceOf(AggregateError);
    expect(shared.firefox[0].closeAll).toHaveBeenCalledTimes(1);
    expect(chromium.closeAll).toHaveBeenCalledTimes(1);
  });
});

describe("updater disposal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    shared.updater.removeAllListeners();
    shared.updater.checkForUpdates.mockReset().mockResolvedValue(null);
    shared.updater.quitAndInstall.mockReset();
  });
  afterEach(() => { vi.useRealTimers(); });
  it("clears app startup/interval timers idempotently and prevents later manual/settings checks", async () => {
    const updater = new UpdaterService({ getSettings: () => settings });
    updater.init(); updater.init();
    expect(vi.getTimerCount()).toBe(2);
    updater.dispose(); updater.dispose(); updater.init();
    expect(vi.getTimerCount()).toBe(0);
    updater.onSettingsChanged();
    await updater.checkForUpdates({ manual: true });
    await vi.advanceTimersByTimeAsync(8 * 60 * 60 * 1000);
    expect(shared.updater.checkForUpdates).not.toHaveBeenCalled();
  });
  it("keeps a started download honest and preserves update installation error observation after dispose", async () => {
    const updater = new UpdaterService({ getSettings: () => settings });
    updater.init();
    shared.updater.emit("download-progress", { percent: 31, bytesPerSecond: 100 });
    updater.dispose();
    expect(updater.getStatus().kind).toBe("downloading");
    expect(shared.updater.autoDownload).toBe(false);
    const onError = vi.fn();
    updater.installAndRestart({ onError });
    expect(shared.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    const error = new Error("installer failed");
    shared.updater.emit("error", error);
    shared.updater.emit("error", new Error("later diagnostic"));
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
  });
  it("reports a synchronous installer failure once, retaining throw semantics without a callback", () => {
    const updater = new UpdaterService({ getSettings: () => settings });
    const error = new Error("install failed");
    shared.updater.quitAndInstall.mockImplementation(() => { throw error; });
    const onError = vi.fn();
    updater.installAndRestart({ onError });
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(() => updater.installAndRestart()).toThrow(error);
  });
  function engineFixture() {
    const bootstrap = {
      isDevSystem: vi.fn().mockReturnValue(false), getInstalledVersion: () => "1.0.0",
      resolveLatestVersion: vi.fn().mockResolvedValue({ version: "2.0.0", manifest: {} }),
      stageVersion: vi.fn().mockResolvedValue("2.0.0"),
    };
    return { bootstrap, updater: new EngineUpdateService({ bootstrap, getSettings: () => settings } as any) };
  }
  it("clears engine startup/interval timers and prevents new stages after a pending lookup settles", async () => {
    const { bootstrap, updater } = engineFixture();
    const lookup = deferred<any>();
    bootstrap.resolveLatestVersion.mockReturnValueOnce(lookup.promise);
    updater.init(); updater.init();
    expect(vi.getTimerCount()).toBe(2);
    const pending = updater.updateNow();
    updater.dispose(); updater.dispose();
    expect(vi.getTimerCount()).toBe(0);
    lookup.resolve({ version: "2.0.0", manifest: {} });
    await pending;
    await updater.updateNow();
    updater.onSettingsChanged();
    updater.init();
    await vi.advanceTimersByTimeAsync(12 * 60 * 60 * 1000);
    expect(bootstrap.resolveLatestVersion).toHaveBeenCalledTimes(1);
    expect(bootstrap.stageVersion).not.toHaveBeenCalled();
    expect(updater.getStatus().kind).not.toBe("staged");
  });
  it("does not pretend a started engine download completed at disposal", async () => {
    const { bootstrap, updater } = engineFixture();
    const stage = deferred<string>();
    bootstrap.stageVersion.mockImplementationOnce((_manifest: unknown, progress: (bytes: number, total: number) => void) => {
      progress(40, 100); return stage.promise;
    });
    const pending = updater.updateNow();
    await tick();
    expect(updater.getStatus().kind).toBe("downloading");
    updater.dispose();
    expect(updater.getStatus().kind).toBe("downloading");
    stage.resolve("2.0.0");
    await pending;
    expect(updater.getStatus()).toEqual({ kind: "staged", version: "2.0.0" });
  });
  it("invalidates an old update lookup after an offline import instead of staging an obsolete version", async () => {
    const { bootstrap, updater } = engineFixture(); const lookup = deferred<any>();
    bootstrap.resolveLatestVersion.mockReturnValueOnce(lookup.promise);
    const checking = updater.updateNow(); updater.onOfflineInstalled();
    lookup.resolve({ version: "2.0.0", manifest: {} }); await checking;
    expect(bootstrap.stageVersion).not.toHaveBeenCalled(); expect(updater.getStatus()).toEqual({ kind: "idle" });
  });
});

const token = "lifecycle-test-only";
const transports: HttpTransport[] = [];
function serverOf(transport: HttpTransport) { return (transport as unknown as { server: HttpServer }).server; }
async function httpFixture(tool: () => Promise<void> = async () => {}) {
  const transport = new HttpTransport({ port: 0, authToken: token });
  transports.push(transport);
  await transport.start(() => {
    const mcp = new McpServer({ name: "lifecycle-test", version: "1" }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(CallToolRequestSchema, async () => { await tool(); return { content: [{ type: "text", text: "done" }] }; });
    return mcp;
  });
  return { transport, port: (serverOf(transport).address() as AddressInfo).port };
}
function post(port: number, url = "/mcp", id = 1, body?: unknown) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: url, method: "POST", headers: {
      host: "127.0.0.1:0", authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream",
    } }, (res) => { let body = ""; res.setEncoding("utf8"); res.on("data", c => { body += c; }); res.on("end", () => resolve({ status: res.statusCode!, body })); });
    req.on("error", reject);
    req.end(JSON.stringify(body ?? { jsonrpc: "2.0", id, method: "tools/call", params: { name: "hold", arguments: {} } }));
  });
}
afterEach(async () => { for (const transport of transports.splice(0)) await transport.stop({ graceMs: 50 }); });

describe("HTTP shutdown admission and drain", () => {
  it("rejects new posts but waits for an accepted real SDK tool call before drain completes", async () => {
    const entered = deferred(); const release = deferred();
    const { transport, port } = await httpFixture(async () => { entered.resolve(); await release.promise; });
    const requestResult = post(port);
    await entered.promise;
    transport.beginShutdown();
    let drained = false;
    const draining = transport.drain().then(() => { drained = true; });
    expect((await post(port, "/mcp", 2)).status).toBe(503);
    expect((await post(port, "/messages", 3)).status).toBe(503);
    expect(drained).toBe(false);
    release.resolve();
    expect((await requestResult).status).toBe(200);
    await draining;
    expect(drained).toBe(true);
  });
  it("waits for legacy SSE tool completion even after the POST has already returned 202", async () => {
    const entered = deferred(); const release = deferred();
    const { transport, port } = await httpFixture(async () => { entered.resolve(); await release.promise; });
    let stream!: ReturnType<typeof request>;
    await new Promise<void>((resolve, reject) => {
      stream = request({ host: "127.0.0.1", port, path: "/sse", headers: { host: "127.0.0.1:0", authorization: `Bearer ${token}` } }, res => {
        res.on("data", () => resolve()); res.on("error", reject);
      });
      stream.on("error", reject); stream.end();
    });
    expect((await post(port, "/messages", 1)).status).toBe(202);
    await entered.promise;
    let drained = false;
    const draining = transport.drain().then(() => { drained = true; });
    await tick();
    expect(drained).toBe(false);
    release.resolve();
    await draining;
    expect(drained).toBe(true);
    stream.destroy();
  });
  it("bounds teardown of a stalled owned socket, is idempotent, and leaves another server alive", async () => {
    const { transport, port } = await httpFixture();
    const other = createServer((_req, res) => res.end("untouched"));
    await new Promise<void>(resolve => other.listen(0, "127.0.0.1", resolve));
    const socket = createConnection({ host: "127.0.0.1", port });
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    socket.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:0\r\nAuthorization: Bearer ${token}\r\nContent-Length: 100\r\nContent-Type: application/json\r\n\r\n{`);
    try {
      const stop = transport.stop({ graceMs: 30 });
      expect(transport.stop()).toBe(stop);
      await stop;
      await vi.waitFor(() => expect(serverOf(transport).listening).toBe(false));
      expect(other.listening).toBe(true);
      const response = await fetch(`http://127.0.0.1:${(other.address() as AddressInfo).port}`);
      expect(await response.text()).toBe("untouched");
    } finally {
      socket.destroy();
      other.closeAllConnections();
      await new Promise<void>(resolve => other.close(() => resolve()));
    }
  });
});


describe("driver multi-profile close completion", () => {
  it.each(["ChromiumBrowserDriver", "FirefoxBrowserDriver"] as const)("%s waits for every close even when another rejects", async (name) => {
    const module = name === "ChromiumBrowserDriver"
      ? await vi.importActual<typeof import("../src/main/ChromiumBrowserDriver")>("../src/main/ChromiumBrowserDriver")
      : await vi.importActual<typeof import("../src/main/FirefoxBrowserDriver")>("../src/main/FirefoxBrowserDriver");
    const Driver = (module as any)[name];
    const last = deferred();
    const close = vi.fn((id: string) => id === "bad" ? Promise.reject(new Error("close failed")) : last.promise);
    // Exercise the actual prototype method with inert driver state, never
    // construct a driver or launch/terminate a real browser process.
    const closing = Driver.prototype.closeAll.call({ running: new Map([["bad", {}], ["pending", {}]]), close }) as Promise<void>;
    let settled = false;
    const checked = closing.catch((error: unknown) => { settled = true; return error; });
    await tick();
    expect(close.mock.calls.map(([id]) => id)).toEqual(["bad", "pending"]);
    expect(settled).toBe(false);
    last.resolve();
    const error = await checked;
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toHaveLength(1);
  });
});


describe("actual MCP tool operation accounting after cancellation", () => {
  it.each(["cancel", "disconnect", "streamable-disconnect"])("keeps the store open until a %s tool really settles, then drains without a response", async (mode) => {
    const entered = deferred(); const release = deferred();
    const closeStore = vi.fn(); const forceExit = vi.fn(); const reportFailure = vi.fn();
    const transport = new HttpTransport({ port: 0, authToken: token, operationsExternallyTracked: true });
    transports.push(transport);
    const lifecycle = new AppLifecycle({
      beginShutdown: () => transport.beginShutdown(), drainServices: () => transport.drain(),
      closeBrowsers: async () => {}, stopTransport: () => transport.stop({ graceMs: 50 }),
      closeStore, destroyTray: vi.fn(), finish: vi.fn(), forceExit, reportFailure,
      onSlowShutdown: async () => "force", timeoutMs: 1000,
    });
    const runOperation = vi.fn(<T>(operation: () => Promise<T>) => lifecycle.run(operation));
    await transport.start(() => createMultizenMcpServer({
      profileManager: {} as any,
      browserDriver: { isRunning: () => true, navigate: async () => {
        entered.resolve(); await release.promise;
        expect(closeStore).not.toHaveBeenCalled();
        return { url: "https://example.test" };
      } } as any,
      runOperation,
    }).server);
    const port = (serverOf(transport).address() as AddressInfo).port;
    const body = { jsonrpc: "2.0", id: 42, method: "tools/call", params: { name: "navigate", arguments: { profile_id: "p", url: "https://example.test" } } };
    let stream!: ReturnType<typeof request>;
    if (mode === "streamable-disconnect") {
      stream = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: {
        host: "127.0.0.1:0", authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream",
      } }, response => response.resume());
      stream.on("error", () => {});
      stream.end(JSON.stringify(body));
    } else {
      await new Promise<void>((resolve, reject) => {
        stream = request({ host: "127.0.0.1", port, path: "/sse", headers: { host: "127.0.0.1:0", authorization: `Bearer ${token}` } }, res => {
          res.on("data", () => resolve()); res.on("error", () => {});
        });
        stream.on("error", reject); stream.end();
      });
      expect((await post(port, "/messages", 42, body)).status).toBe(202);
    }
    await entered.promise;
    expect(runOperation).toHaveBeenCalledTimes(1);
    if (mode === "cancel") {
      expect((await post(port, "/messages", 43, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 42, reason: "fixture" } })).status).toBe(202);
    } else {
      stream.destroy();
    }
    const quitting = lifecycle.requestQuit();
    await tick();
    expect(closeStore).not.toHaveBeenCalled();
    release.resolve();
    await quitting;
    expect(closeStore).toHaveBeenCalledTimes(1);
    expect(forceExit).not.toHaveBeenCalled();
    expect(reportFailure).not.toHaveBeenCalled();
    stream.destroy();
  });
});
