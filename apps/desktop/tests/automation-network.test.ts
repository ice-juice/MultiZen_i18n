import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProfileManager } from "@multizen/profile-manager";
import type { ProfileAutomationState } from "@multizen/types";
import type { ActionResult, BrowserAction, PageScope, PageSnapshot } from "@multizen/browser-automation/execution";
import { JevTransport, type JevRequestContext } from "@multizen/browser-automation/jev";
import type { EngineRouter } from "../src/main/engineRouter";
import type { VlessRuntimeService } from "../src/main/xray/VlessRuntimeService";

const electronPorts = vi.hoisted(() => {
  const session = () => ({ fetch: vi.fn(), setProxy: vi.fn(async () => {}), closeAllConnections: vi.fn(async () => {}) });
  return { updater: session(), xray: session(), fromPartition: vi.fn(), netRequest: vi.fn(),
    bridge: { url: "http://127.0.0.1:18441", close: vi.fn(async () => {}) } };
});
vi.mock("electron", () => ({
  net: { request: electronPorts.netRequest }, session: { fromPartition: electronPorts.fromPartition },
  safeStorage: { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "fixture",
    encryptString: (value: string) => Buffer.from(`fixture:${value}`, "utf8"),
    decryptString: (value: Buffer) => value.toString("utf8").slice("fixture:".length) },
  shell: { openPath: vi.fn(async () => ""), showItemInFolder: vi.fn() },
}));
vi.mock("electron-updater", () => ({ default: { autoUpdater: { netSession: electronPorts.updater, emit: vi.fn() } } }));
vi.mock("electron-updater/out/electronHttpExecutor.js", () => ({ ElectronHttpExecutor: class {} }));
vi.mock("../src/main/socks5Bridge", () => ({ startRouteBridge: vi.fn(async () => electronPorts.bridge) }));

import { applyAppProxy, appFetch, appNetworkSession, applicationNetworkState, closeAppNetwork,
  onApplicationNetworkChanged, setAppProxyCatalogResolver, setAppXrayRuntime } from "../src/main/AppNetwork";
import { AutomationHost } from "../src/main/automation/AutomationHost";

const roots: string[] = [];
const hosts: AutomationHost[] = [];
const releases: Array<() => void> = [];
const pendingCalls: Promise<unknown>[] = [];
const ACTION: BrowserAction = { op: "click", target: { locator: { kind: "testId", value: "synthetic-button" } } };

function deferred<T>(fallback: T) {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  releases.push(() => resolve(fallback));
  return { promise, resolve };
}
function responseFor(body: RequestInit["body"], permission = 1): Response {
  const input = JSON.parse(String(body)) as { questions: Record<string, { type: "choice" | "noul"; criteria: Record<string, unknown> }> };
  return Response.json({ answers: Object.fromEntries(Object.entries(input.questions).map(([key, q]) => {
    if (q.type === "noul") return [key, { type: "noul", noul: key === "done" ? 0 : permission }];
    const choice = Object.keys(q.criteria)[0]!;
    return [key, { choice, probabilities: Object.fromEntries(Object.keys(q.criteria).map(value => [value, value === choice ? 1 : 0])) }];
  })) });
}
// A successful connection plus a deliberate independent permission refusal
// keeps network tests focused on routing and produces no browser side effect.
const successFetch = async (_url: string, options: RequestInit) => responseFor(options.body, 0);
function context(overrides: Partial<JevRequestContext> = {}): JevRequestContext {
  return { apiKey: "synthetic-network-key", configurationRevision: "fixture-configuration", signal: new AbortController().signal,
    deadline: Date.now() + 2000, beforeRequest: vi.fn(), ...overrides };
}
function xrayRoute() {
  const controller = new AbortController();
  const released = vi.fn();
  const assertRoute = vi.fn(() => controller.signal.throwIfAborted());
  const runtime = { inspect: vi.fn(() => ({ generation: `fixture-${Math.random()}`, endpoint: { type: "http", host: "127.0.0.1", port: 18442 }, signal: controller.signal })),
    acquire: vi.fn(() => ({ signal: controller.signal, assert: assertRoute, release: released })) };
  const generation = `fixture-${Math.random()}`;
  runtime.inspect.mockImplementation(() => ({ generation, endpoint: { type: "http", host: "127.0.0.1", port: 18442 }, signal: controller.signal }));
  setAppXrayRuntime(runtime as unknown as VlessRuntimeService);
  return { runtime, controller, released, assertRoute, generation };
}
async function hostFixture(key = true) {
  const root = mkdtempSync(join(tmpdir(), "multizen-jev-network-")); roots.push(root);
  const policyListeners = new Set<(profileId: string) => void>();
  const policies = new Map<string, ProfileAutomationState>([
    ["profile-a", { revision: 1, config: { schemaVersion: 1, jevEnabled: true } }],
    ["profile-b", { revision: 7, config: { schemaVersion: 1, jevEnabled: true } }],
  ]);
  const profiles = { getAutomationPolicy: (id: string) => policies.get(id) ?? { revision: 0, config: { schemaVersion: 1, jevEnabled: false } },
    onAutomationPolicyChanged: (listener: (id: string) => void) => { policyListeners.add(listener); return () => policyListeners.delete(listener); } };
  const driver = { getAutomationContext: vi.fn(() => { throw new Error("Real browser access is forbidden in the network fixture"); }) };
  const host = new AutomationHost({ userDataDir: root, profiles: profiles as unknown as ProfileManager,
    driver: driver as unknown as EngineRouter, track: async work => work() });
  hosts.push(host);
  await host.initialize();
  if (key) await host.saveKey("synthetic-network-key-a");
  let number = 0;
  const scope = (profileId = "profile-a"): PageScope => ({ serviceGeneration: host.sessions.serviceGeneration,
    profileId, launchGeneration: "launch-fixture", tabId: `tab-${profileId}` });
  const snapshot = vi.spyOn(host.executor, "snapshot").mockImplementation(async given => ({
    pageScope: given, snapshotId: `fixture-${++number}`, url: "https://fixture.invalid/", title: "Synthetic page", frames: [],
    text: "Synthetic test controls", elements: [], coverage: { truncated: false, nextCursor: null, unsupported: [], framesFailed: [],
      returnedElements: 0, totalElements: 0, returnedCharacters: 23, returnedBytes: 23 },
  }));
  const execute = vi.spyOn(host.executor, "execute").mockImplementation(async (given, action, options = {}): Promise<ActionResult> => {
    options.beforeDispatch?.({ scope: given, action }); return { status: "completed", dispatched: true };
  });
  const run = async (profileId = "profile-a", requestId = `request-${++number}`) => {
    const started = await host.service.run({ scope: scope(profileId), requestId, mode: "profile", goal: "Inspect synthetic controls", values: {},
      budget: { maxActions: 2, maxSeconds: 10, maxModelCalls: 3 } }) as { job_id: string };
    return started;
  };
  const finish = async (jobId: string, profileId = "profile-a") => {
    await host.service.drain();
    return await host.service.jobStatus(profileId, { jobId }) as Record<string, any>;
  };
  return { host, root, scope, snapshot, execute, policies, policyListeners, run, finish };
}

beforeEach(async () => {
  electronPorts.updater.fetch.mockReset().mockImplementation(successFetch);
  electronPorts.xray.fetch.mockReset().mockImplementation(successFetch);
  electronPorts.updater.setProxy.mockReset().mockResolvedValue(undefined);
  electronPorts.xray.setProxy.mockReset().mockResolvedValue(undefined);
  electronPorts.updater.closeAllConnections.mockClear(); electronPorts.xray.closeAllConnections.mockClear();
  electronPorts.fromPartition.mockReset().mockReturnValue(electronPorts.xray);
  await applyAppProxy({ appProxyMode: "direct", appProxyUrl: "" });
});
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  await Promise.allSettled(pendingCalls.splice(0));
  for (const host of hosts.splice(0)) { host.beginShutdown(); try { await host.drain(); } finally { host.close(); } }
  await closeAppNetwork();
  await applyAppProxy({ appProxyMode: "direct", appProxyUrl: "" });
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("D07 actual AppNetwork and AutomationHost with Electron session ports", () => {
  it.each(["system", "direct", "manual", "catalog"] as const)("Jev work and explicit connection test share the application %s route", async mode => {
    setAppProxyCatalogResolver(() => ({ type: "http", host: "127.0.0.1", port: 18889 }));
    await applyAppProxy({ appProxyMode: mode, appProxyUrl: mode === "manual" ? "socks5://127.0.0.1:18888" : "", appProxyId: "catalog-fixture" });
    const fixture = await hostFixture();
    const test = await fixture.host.test();
    expect(test.credential.lastTest?.status).toBe("passed");
    const job = await fixture.run();
    expect((await fixture.finish(job.job_id)).reason).toBe("AMBIGUOUS_TARGET");
    expect(fixture.execute).not.toHaveBeenCalled();
    expect(appNetworkSession()).toBe(electronPorts.updater);
    expect(electronPorts.updater.fetch).toHaveBeenCalledTimes(2);
    for (const [url, options] of electronPorts.updater.fetch.mock.calls) {
      expect(url).toBe("https://api.typesafe.ai/v1/systemone");
      expect(options).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
      expect(options).not.toHaveProperty("proxy");
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer synthetic-network-key-a");
    }
    expect(electronPorts.xray.fetch).not.toHaveBeenCalled();
  });

  it("Jev test and work borrow the selected Xray session and release both body leases", async () => {
    const route = xrayRoute();
    await applyAppProxy({ appProxyMode: "xray", appProxyUrl: "", appXrayInstanceId: "xray-fixture" });
    const fixture = await hostFixture();
    await fixture.host.test();
    const job = await fixture.run(); await fixture.finish(job.job_id);
    expect(appNetworkSession()).toBe(electronPorts.xray);
    expect(electronPorts.xray.fetch).toHaveBeenCalledTimes(2);
    expect(electronPorts.updater.fetch).not.toHaveBeenCalled();
    expect(route.runtime.acquire).toHaveBeenCalledTimes(2);
    expect(route.released).toHaveBeenCalledTimes(2);
  });

  it("missing key and disabled profile use ordinary tools without any application fetch", async () => {
    const fixture = await hostFixture(false);
    const job = await fixture.run();
    expect((await fixture.finish(job.job_id)).reason).toBe("JEV_KEY_MISSING");
    await fixture.host.service.actions(fixture.scope(), "ordinary", [ACTION]);
    fixture.policies.get("profile-a")!.config.jevEnabled = false;
    const disabled = await fixture.run();
    expect((await fixture.finish(disabled.job_id)).reason).toBe("PROFILE_DISABLED");
    expect(fixture.execute).toHaveBeenCalledOnce();
    expect(electronPorts.updater.fetch).not.toHaveBeenCalled();
    expect(electronPorts.xray.fetch).not.toHaveBeenCalled();
  });

  it("network revision aborts Jev work while an ordinary batch and an unrelated consumer continue", async () => {
    const ordinary = deferred<ActionResult>({ status: "completed", dispatched: true });
    const unrelated = deferred(new Response("download-completed"));
    let modelSignal: AbortSignal | undefined;
    electronPorts.updater.fetch.mockImplementation((url, options: RequestInit) => {
      if (url === "https://fixture.invalid/download") return unrelated.promise;
      modelSignal = options.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => modelSignal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    });
    const fixture = await hostFixture();
    fixture.execute.mockImplementation(async (scope, action, options = {}) => { options.beforeDispatch?.({ scope, action }); return ordinary.promise; });
    const ordinaryResult = fixture.host.service.actions(fixture.scope("profile-b"), "ordinary-during-switch", [ACTION]);
    const download = appFetch("https://fixture.invalid/download");
    pendingCalls.push(ordinaryResult, download);
    const job = await fixture.run();
    await vi.waitFor(() => expect(modelSignal).toBeDefined());
    const before = applicationNetworkState();
    await applyAppProxy({ appProxyMode: "manual", appProxyUrl: "http://127.0.0.1:18888" });
    expect(before.signal.aborted).toBe(true);
    expect(applicationNetworkState().revision).not.toBe(before.revision);
    expect(modelSignal?.aborted).toBe(true);
    expect(await fixture.host.service.jobStatus("profile-a", { jobId: job.job_id, waitMs: 1000 }))
      .toMatchObject({ reason: "POLICY_CHANGED", state: "needs_host" });
    expect(fixture.host.service.locks.isBusy("profile-b")).toBe(true);
    expect(electronPorts.updater.closeAllConnections).not.toHaveBeenCalled();
    ordinary.resolve({ status: "completed", dispatched: true });
    expect(await ordinaryResult).toMatchObject({ state: "succeeded" });
    unrelated.resolve(new Response("download-completed"));
    expect(await (await download).text()).toBe("download-completed");
  });

  it("network change invalidates an in-flight connection test without a late passed status", async () => {
    let signal: AbortSignal | undefined;
    electronPorts.updater.fetch.mockImplementation((_url, options: RequestInit) => {
      signal = options.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    });
    const fixture = await hostFixture();
    const testing = fixture.host.test();
    await vi.waitFor(() => expect(signal).toBeDefined());
    await applyAppProxy({ appProxyMode: "system", appProxyUrl: "" });
    expect(signal?.aborted).toBe(true);
    expect((await testing).credential.lastTest?.status).toBe("failed");
    expect(electronPorts.updater.fetch).toHaveBeenCalledOnce();
  });

  it("one credential's 401 stops other profile revisions and survives network revision changes", async () => {
    electronPorts.updater.fetch.mockResolvedValue(new Response("synthetic auth failure", { status: 401 }));
    const fixture = await hostFixture();
    const first = await fixture.run();
    expect((await fixture.finish(first.job_id)).reason).toBe("JEV_AUTH_FAILED");
    const second = await fixture.run("profile-b");
    await fixture.finish(second.job_id, "profile-b");
    expect(electronPorts.updater.fetch).toHaveBeenCalledOnce();
    await applyAppProxy({ appProxyMode: "system", appProxyUrl: "" });
    const afterSwitch = await fixture.run(); await fixture.finish(afterSwitch.job_id);
    expect(electronPorts.updater.fetch).toHaveBeenCalledOnce();
    await fixture.host.saveKey("synthetic-network-key-b");
    electronPorts.updater.fetch.mockImplementation(successFetch);
    const recovered = await fixture.run();
    expect((await fixture.finish(recovered.job_id)).reason).toBe("AMBIGUOUS_TARGET");
    expect(fixture.execute).not.toHaveBeenCalled();
    expect(electronPorts.updater.fetch).toHaveBeenCalledTimes(2);
  });

  it("connection test auth failure blocks all profiles and key rotation restores requests", async () => {
    electronPorts.updater.fetch.mockResolvedValueOnce(new Response("not credential text", { status: 401 }));
    const fixture = await hostFixture();
    expect((await fixture.host.test()).credential.lastTest).toMatchObject({ status: "failed", reasonCode: "JEV_AUTH_FAILED" });
    for (const id of ["profile-a", "profile-b"]) expect(fixture.host.policy(id).effectiveMode).toBe("standard");
    await fixture.host.saveKey("synthetic-network-key-b");
    expect(fixture.host.policy("profile-b").effectiveMode).toBe("jev");
    expect((await fixture.host.test()).credential.lastTest?.status).toBe("passed");
    expect(electronPorts.updater.fetch).toHaveBeenCalledTimes(2);
  });

  it("revoked Xray generation invalidates the network signal and prevents a direct fallback", async () => {
    const route = xrayRoute();
    await applyAppProxy({ appProxyMode: "xray", appProxyUrl: "", appXrayInstanceId: "xray-fixture" });
    const network = applicationNetworkState();
    route.controller.abort();
    expect(network.signal.aborted).toBe(true);
    expect(applicationNetworkState().available).toBe(false);
    await expect(appFetch("https://fixture.invalid/no-fallback")).rejects.toMatchObject({ errorCode: "XRAY_NOT_READY" });
    expect(electronPorts.updater.fetch).not.toHaveBeenCalled();
    expect(electronPorts.xray.fetch).not.toHaveBeenCalled();
  });

  it("listener failure cannot interrupt proxy reconfiguration and unsubscribe detaches consumers", async () => {
    const listener = vi.fn(() => { throw new Error("fixture listener"); });
    const unsubscribe = onApplicationNetworkChanged(listener);
    try {
      const old = applicationNetworkState();
      await applyAppProxy({ appProxyMode: "direct", appProxyUrl: "" });
      expect(old.signal.aborted).toBe(true);
      expect(applicationNetworkState().available).toBe(true);
      expect(listener).toHaveBeenCalledTimes(2);
      unsubscribe();
      await applyAppProxy({ appProxyMode: "system", appProxyUrl: "" });
      expect(listener).toHaveBeenCalledTimes(2);
    } finally { unsubscribe(); }
  });
});

describe("D07 AppNetwork streamed response and Jev cancellation ownership", () => {
  it.each(["completed", "auth_failure", "malformed", "fetch_error"] as const)("releases Xray leases on %s", async outcome => {
    const route = xrayRoute();
    await applyAppProxy({ appProxyMode: "xray", appProxyUrl: "", appXrayInstanceId: "xray-fixture" });
    if (outcome === "completed") electronPorts.xray.fetch.mockResolvedValueOnce(Response.json({ answers: {} }));
    if (outcome === "auth_failure") electronPorts.xray.fetch.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    if (outcome === "malformed") electronPorts.xray.fetch.mockResolvedValueOnce(new Response("not-json"));
    if (outcome === "fetch_error") electronPorts.xray.fetch.mockRejectedValue(new Error("synthetic offline"));
    const request = new JevTransport(appFetch).request({}, {}, context({ deadline: Date.now() + 80 }));
    if (outcome === "completed") await expect(request).resolves.toEqual({ answers: {} });
    else await expect(request).rejects.toBeDefined();
    expect(route.released.mock.calls.length).toBe(route.runtime.acquire.mock.calls.length);
    expect(route.released).toHaveBeenCalledOnce();
  });

  it("response-body timeout cancels the stream and releases the borrowed Xray lease", async () => {
    const route = xrayRoute();
    await applyAppProxy({ appProxyMode: "xray", appProxyUrl: "", appXrayInstanceId: "xray-fixture" });
    const cancel = vi.fn();
    electronPorts.xray.fetch.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"answers":')); }, cancel,
    })));
    await expect(new JevTransport(appFetch, { requestTimeoutMs: 30 }).request({}, {}, context({ deadline: Date.now() + 80 })))
      .rejects.toMatchObject({ code: "JEV_NETWORK_UNAVAILABLE" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(route.released).toHaveBeenCalledOnce();
    expect(route.runtime.acquire).toHaveBeenCalledOnce();
  });

  it("caller cancellation during the body does not retry or retain a network lease", async () => {
    const route = xrayRoute();
    await applyAppProxy({ appProxyMode: "xray", appProxyUrl: "", appXrayInstanceId: "xray-fixture" });
    const cancel = vi.fn();
    electronPorts.xray.fetch.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"answers":')); }, cancel,
    })));
    const controller = new AbortController();
    const request = new JevTransport(appFetch).request({}, {}, context({ signal: controller.signal }));
    await vi.waitFor(() => expect(route.assertRoute.mock.calls.length).toBeGreaterThanOrEqual(2));
    controller.abort();
    await expect(request).rejects.toMatchObject({ code: "CANCELLED" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(route.released).toHaveBeenCalledOnce();
    expect(route.runtime.acquire).toHaveBeenCalledOnce();
  });
});
