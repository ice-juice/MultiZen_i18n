import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import type { Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import type { ProfileManager } from "@multizen/profile-manager";
import type { Profile, VlessNode, XrayCapabilities, XrayInstance } from "@multizen/types";
import { SocksClient } from "socks";
import { networkError } from "@multizen/types";
import { VlessRuntimeService } from "../src/main/xray/VlessRuntimeService";
import { ProfileNetworkService } from "../src/main/ProfileNetworkService";
import { echoFixture, proxyFixture } from "./fixtures/networkServers";
import { xrayConfig } from "../src/main/xray/config";
import type { VerifiedXrayAssets } from "../src/main/xray/XrayAssetVerifier";
import type { OwnedXrayProcess, XrayBuildContext, XrayConfigurationBuilder, XrayOperationOptions, XrayProcessCompletion } from "../src/main/xray/XrayProcessAdapter";
import { assertInstanceState, assertRefusedEnableState } from "../../../scripts/xray-cross-platform/m6/compatibility/disabled/runtime-contract.mjs";

const node: VlessNode = { id: "node", revision: 1, name: "Controlled TLS", type: "vless", host: "127.0.0.1", port: 443,
  uuid: "a6e30136-b46b-486f-b650-59f3c3bb9b0e", createdAt: "", updatedAt: "",
  vless: { version: 1, transport: "tcp", security: "tls", serverName: "controlled.test", fingerprint: "chrome", alpn: [], flow: "" } };
const consumer = { id: "profile", name: "Environment", kind: "environment" as const };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }

function fixture(options: { windows?: boolean; legacy?: boolean; startupTimeoutMs?: number; cleanupTimeoutMs?: number; instances?: number } = {}) {
  const windows = !!options.windows;
  const assets: VerifiedXrayAssets = { platformKey: windows ? "win32-x64" : "linux-x64", version: "26.11.9", corePath: "/fixture/xray", hostPath: "/fixture/xray-host",
    entryProtocol: windows ? "socks5" : "http", hostProtocolVersion: windows ? 1 : 2, manifestSchemaVersion: options.legacy ? 1 : 2,
    coreSha256: "a".repeat(64), hostSha256: "b".repeat(64), integrity: true };
  const capability: XrayCapabilities = { platformKey: assets.platformKey, availability: "supported" };
  const rows = Array.from({ length: options.instances ?? 1 }, (_, index): XrayInstance => ({ id: "instance" + index, name: "Shared " + index, proxyId: "node", revision: 1, enabled: false }));
  let currentNode = structuredClone(node);
  const encryption = vi.fn();
  const setEnabled = vi.fn((id: string, enabled: boolean) => { const row = rows.find(item => item.id === id); if (!row) throw Error("not found"); row.enabled = enabled; });
  const profiles = { xrayInstances: { list: () => rows.map(row => ({ ...row })), get: (id: string) => ({ ...rows.find(row => row.id === id)! }), setEnabled },
    proxies: { vless: { get: () => ({ ...currentNode }), resolve: () => currentNode, checkEncryption: encryption } } } as unknown as ProfileManager;
  const handles: Array<{ handle: OwnedXrayProcess; controller: AbortController; closed: ReturnType<typeof deferred<XrayProcessCompletion>> }> = [];
  const contexts: XrayBuildContext[] = [];
  const context = (mode: "check" | "serve", generation = randomUUID()): XrayBuildContext => ({ mode, generation, entryProtocol: assets.entryProtocol,
    ...(windows ? { port: 19000 + handles.length } : { udsPath: "/tmp/mzx-" + generation.replaceAll("-", "") + "/core.sock" }) });
  const configurations: unknown[] = [];
  const checkConfiguration = vi.fn(async (_assets: VerifiedXrayAssets, builder: XrayConfigurationBuilder, _options?: XrayOperationOptions) => {
    if (options.legacy) throw Object.assign(networkError("XRAY_HOST_CAPABILITY_UNAVAILABLE"), { legacyLimited: true });
    const prepared = context("check"); contexts.push(prepared); configurations.push(await builder(prepared));
  });
  const startOwned = vi.fn(async (_assets: VerifiedXrayAssets, builder: XrayConfigurationBuilder, operation?: XrayOperationOptions): Promise<OwnedXrayProcess> => {
    const prepared = context("serve", operation?.generation); contexts.push(prepared); configurations.push(await builder(prepared));
    const controller = new AbortController(), closed = deferred<XrayProcessCompletion>();
    const handle: OwnedXrayProcess = { generation: prepared.generation,
      endpoint: { type: assets.entryProtocol, host: "127.0.0.1", port: 19000 + handles.length }, corePid: 100 + handles.length,
      signal: controller.signal, closed: closed.promise, legacyLimited: !!options.legacy };
    handles.push({ handle, controller, closed });
    return handle;
  });
  const finish = (handle: OwnedXrayProcess, cleanupConfirmed = true, reason = "STOP_REQUESTED") => {
    const item = handles.find(value => value.handle === handle)!;
    const completion: XrayProcessCompletion = { generation: handle.generation, cleanupConfirmed, reason, exitCode: 0, retryable: false, legacyLimited: !!options.legacy };
    item.controller.abort(); item.closed.resolve(completion); return completion;
  };
  const stopOwned = vi.fn(async (handle: OwnedXrayProcess, _options?: { deadline?: number }) => finish(handle));
  const verify = vi.fn(async () => assets), loopback = vi.fn(async () => {}), changed = vi.fn();
  const runtime = new VlessRuntimeService(profiles, "/fixture", changed, { adapter: { checkConfiguration, startOwned, stopOwned },
    verify, capabilities: () => ({ ...capability }), loopback,
    startupTimeoutMs: options.startupTimeoutMs ?? 30000, cleanupTimeoutMs: options.cleanupTimeoutMs ?? 5000 });
  return { runtime, assets, capability, profiles, rows, encryption, setEnabled, handles, finish, checkConfiguration, startOwned, stopOwned,
    verify, loopback, changed, configurations, contexts, updateNode: (update: Partial<VlessNode>) => { currentNode = { ...currentNode, ...update }; } };
}

describe("Xray runtime integration", () => {
  it.each([false, true])("keeps the actual endpoint and independent shared leases (Windows=%s)", async windows => {
    const f = fixture({ windows });
    await f.runtime.enable("instance0");
    const a = f.runtime.acquire("instance0", consumer), b = f.runtime.acquire("instance0", { ...consumer, id: "second" });
    expect(a.endpoint.type).toBe(windows ? "socks5" : "http");
    expect(b.endpoint).toEqual(a.endpoint);
    expect(f.runtime.states()[0]).toMatchObject({ status: "ready", enabled: true });
    expect(f.runtime.states()[0]!.consumers).toHaveLength(2);
    await expect(f.runtime.disable("instance0")).rejects.toMatchObject({ errorCode: "XRAY_IN_USE" });
    await expect(f.runtime.restart("instance0")).rejects.toMatchObject({ errorCode: "XRAY_IN_USE" });
    a.release(); a.release(); b.assert(); b.release();
    expect(f.runtime.states()[0]!.consumers).toHaveLength(0);
    expect(f.stopOwned).not.toHaveBeenCalled();
    expect(f.runtime.states()[0]!.status).toBe("ready");
    await f.runtime.disable("instance0");
    expect(f.rows[0]!.enabled).toBe(false);
    expect(f.runtime.hasOwnedResources("instance0")).toBe(false);
  });

  it("builds only private HTTP UDS on POSIX and keeps check/serve node snapshots identical", async () => {
    const f = fixture();
    const original = f.checkConfiguration.getMockImplementation()!;
    f.checkConfiguration.mockImplementation(async (...args) => { await original(...args); f.updateNode({ revision: 2, uuid: "b6e30136-b46b-486f-b650-59f3c3bb9b0e" }); });
    await f.runtime.enable("instance0");
    const [check, serve] = f.configurations as Array<{ inbounds: Array<Record<string, unknown>>; outbounds: unknown }>;
    expect(check!.inbounds[0]).toEqual({ protocol: "http", listen: f.contexts[0]!.udsPath + ",0600", settings: { allowTransparent: false } });
    expect(serve!.inbounds[0]).not.toHaveProperty("port");
    expect(check!.outbounds).toEqual(serve!.outbounds);
    expect(f.runtime.states()[0]).toMatchObject({ nodeRevision: 1, pending: true });
    await f.runtime.disable("instance0");
  });

  it.each(["disabled", "unsupported"] as const)("fails closed for %s without changing enabled restore intent or launching", async availability => {
    const f = fixture(); f.capability.availability = availability; f.rows[0]!.enabled = true;
    const errorCode = availability === "disabled" ? "XRAY_PLATFORM_DISABLED" : "XRAY_PLATFORM_UNSUPPORTED";
    await expect(f.runtime.preflight()).rejects.toMatchObject({ errorCode });
    await expect(f.runtime.enable("instance0")).rejects.toMatchObject({ errorCode });
    const callback = vi.fn(); await expect(f.runtime.testDraft(node, callback)).rejects.toMatchObject({ errorCode });
    await f.runtime.restore();
    expect(f.rows[0]!.enabled).toBe(true);
    expect(f.runtime.states()[0]).toMatchObject({ status: "failed", errorCode });
    expect(f.verify).not.toHaveBeenCalled(); expect(f.startOwned).not.toHaveBeenCalled(); expect(callback).not.toHaveBeenCalled();
  });

  it("blocks inspect, acquire and existing lease assertions when the release is disabled", async () => {
    const f = fixture(); await f.runtime.enable("instance0");
    const lease = f.runtime.acquire("instance0", consumer);
    f.capability.availability = "disabled";
    for (const action of [() => f.runtime.inspect("instance0"), () => f.runtime.acquire("instance0", consumer), lease.assert])
      expect(action).toThrowError(expect.objectContaining({ errorCode: "XRAY_PLATFORM_DISABLED" }));
    lease.release(); await f.runtime.disable("instance0");
  });

  it.each([false, true])("records a refused enable of false intent only after the attempt without launching or persisting (Windows=%s)", async windows => {
    const f = fixture({ windows, instances: 2 }); f.capability.availability = "disabled"; f.rows[0]!.enabled = true;
    const saved = structuredClone(f.rows), ids = { enabledId: "instance0", disabledId: "instance1" };
    await f.runtime.restore();
    expect(f.runtime.states()[0]).toMatchObject({ enabled: true, status: "failed", errorCode: "XRAY_PLATFORM_DISABLED" });
    expect(f.runtime.states()[1]).toMatchObject({ enabled: false, status: "stopped", errorCode: undefined, consumers: [] });
    assertInstanceState({ instances: f.runtime.states() }, ids, true);
    await expect(f.runtime.enable("instance1")).rejects.toMatchObject({ errorCode: "XRAY_PLATFORM_DISABLED" });
    expect(assertRefusedEnableState({ instances: f.runtime.states() }, ids)).toEqual({ id: "instance1", enabled: false,
      status: "failed", errorCode: "XRAY_PLATFORM_DISABLED", pid: null, port: null, generation: null, consumers: [] });
    expect(f.rows).toEqual(saved); expect(f.setEnabled).not.toHaveBeenCalled();
    for (const id of ["instance0", "instance1"]) expect(f.runtime.hasOwnedResources(id)).toBe(false);
    expect(f.verify).not.toHaveBeenCalled(); expect(f.encryption).not.toHaveBeenCalled(); expect(f.loopback).not.toHaveBeenCalled();
    expect(f.checkConfiguration).not.toHaveBeenCalled(); expect(f.startOwned).not.toHaveBeenCalled();
    await f.runtime.closeAll(); expect(f.rows).toEqual(saved);
  });

  it("preserves specific secret and asset errors without exposing their raw messages", async () => {
    const f = fixture();
    f.encryption.mockImplementationOnce(() => { throw Object.assign(Error("raw secret material"), { errorCode: "PROXY_SECRET_UNAVAILABLE" }); });
    await expect(f.runtime.preflight()).rejects.toMatchObject({ message: "PROXY_SECRET_UNAVAILABLE", errorCode: "PROXY_SECRET_UNAVAILABLE" });
    f.verify.mockRejectedValueOnce(Object.assign(Error("private path"), { errorCode: "XRAY_INTEGRITY_FAILED" }));
    await expect(f.runtime.enable("instance0")).rejects.toMatchObject({ message: "XRAY_INTEGRITY_FAILED", errorCode: "XRAY_INTEGRITY_FAILED" });
    expect(f.startOwned).not.toHaveBeenCalled();
  });

  it("rejects missing or invalid assets before accessing OS encryption and preserves the asset error", async () => {
    for (const errorCode of ["XRAY_ASSET_MISSING", "XRAY_INTEGRITY_FAILED", "XRAY_ARCH_MISMATCH"]) {
      const f = fixture();
      f.encryption.mockImplementation(() => { throw networkError("PROXY_SECRET_UNAVAILABLE"); });
      if (errorCode === "XRAY_ARCH_MISMATCH") f.assets.platformKey = "darwin-arm64";
      else f.verify.mockRejectedValue(Object.assign(Error("private resource details"), { errorCode }));
      await expect(f.runtime.preflight()).rejects.toMatchObject({ message: errorCode, errorCode });
      await expect(f.runtime.enable("instance0")).rejects.toMatchObject({ message: errorCode, errorCode });
      expect(f.encryption).not.toHaveBeenCalled();
      expect(f.loopback).not.toHaveBeenCalled();
      expect(f.checkConfiguration).not.toHaveBeenCalled();expect(f.startOwned).not.toHaveBeenCalled();
      expect(f.rows[0]!.enabled).toBe(false);
    }
  });

  it("still rejects valid assets when OS encryption is unavailable, for both preflight and enable", async () => {
    const f = fixture();
    f.encryption.mockImplementation(() => { throw Object.assign(Error("private encryption details"), { errorCode: "PROXY_SECRET_UNAVAILABLE" }); });
    await expect(f.runtime.preflight()).rejects.toMatchObject({ message: "PROXY_SECRET_UNAVAILABLE", errorCode: "PROXY_SECRET_UNAVAILABLE" });
    await expect(f.runtime.enable("instance0")).rejects.toMatchObject({ message: "PROXY_SECRET_UNAVAILABLE", errorCode: "PROXY_SECRET_UNAVAILABLE" });
    expect(f.verify).toHaveBeenCalledTimes(2);expect(f.encryption).toHaveBeenCalledTimes(2);
    expect(f.loopback).not.toHaveBeenCalled();expect(f.checkConfiguration).not.toHaveBeenCalled();expect(f.startOwned).not.toHaveBeenCalled();
    expect(f.rows[0]!.enabled).toBe(false);expect(f.runtime.hasOwnedResources("instance0")).toBe(false);
  });

  it("preflight reports the canonical platform and does not claim public route readiness", async () => {
    const f = fixture();
    await expect(f.runtime.preflight()).resolves.toEqual({ version: "26.11.9", platform: "linux-x64", integrity: true, loopback: true, storage: true });
    expect(f.checkConfiguration).not.toHaveBeenCalled(); expect(f.startOwned).not.toHaveBeenCalled();
  });
  it("starts the loopback preflight budget after an OS storage authorization delay", async () => {
    const f = fixture();
    let now = 1000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      f.encryption.mockImplementation(() => { now += 15000; });
      await expect(f.runtime.preflight()).resolves.toMatchObject({ integrity: true, loopback: true, storage: true });
      expect(f.encryption).toHaveBeenCalledOnce();
      expect(f.loopback).toHaveBeenCalledOnce();
      expect(f.startOwned).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });
  it("still rejects denied storage after a long authorization wait without testing loopback", async () => {
    const f = fixture(); let now = 1000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      f.encryption.mockImplementation(() => { now += 15000; throw networkError("PROXY_SECRET_UNAVAILABLE"); });
      await expect(f.runtime.preflight()).rejects.toMatchObject({ errorCode: "PROXY_SECRET_UNAVAILABLE" });
      expect(f.loopback).not.toHaveBeenCalled(); expect(f.startOwned).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });
  it("does not renew the absolute instance startup budget after storage authorization", async () => {
    const f = fixture({ startupTimeoutMs: 30 }); let now = 1000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      f.encryption.mockImplementation(() => { now += 50; });
      await expect(f.runtime.enable("instance0")).rejects.toMatchObject({ errorCode: "XRAY_LOOPBACK_FAILED" });
      expect(f.loopback).not.toHaveBeenCalled(); expect(f.checkConfiguration).not.toHaveBeenCalled();
      expect(f.startOwned).not.toHaveBeenCalled(); expect(f.rows[0].enabled).toBe(false);
    } finally { clock.mockRestore(); }
  });
  it("bounds preflight resource verification and local I/O independently without retries", async () => {
    vi.useFakeTimers();
    try {
      const resources = fixture(); resources.verify.mockImplementation(() => new Promise<never>(() => {}));
      const resourceResult = resources.runtime.preflight().catch(error => error);
      await vi.advanceTimersByTimeAsync(10001);
      expect(await resourceResult).toMatchObject({ errorCode: "XRAY_PREFLIGHT_TIMEOUT" });
      expect(resources.encryption).not.toHaveBeenCalled(); expect(resources.loopback).not.toHaveBeenCalled();
      expect(resources.verify).toHaveBeenCalledOnce();
      const local = fixture(); local.loopback.mockImplementation(() => new Promise<never>(() => {}));
      const localResult = local.runtime.preflight().catch(error => error);
      await vi.advanceTimersByTimeAsync(2001);
      expect(await localResult).toMatchObject({ errorCode: "XRAY_LOOPBACK_FAILED" });
      expect(local.encryption).toHaveBeenCalledOnce(); expect(local.loopback).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it("reports real loopback failures distinctly without exposing their raw message", async () => {
    const f = fixture();
    f.loopback.mockRejectedValue(Error("private OS diagnostic"));
    await expect(f.runtime.preflight()).rejects.toMatchObject({ message: "XRAY_LOOPBACK_FAILED", errorCode: "XRAY_LOOPBACK_FAILED" });
    expect(f.startOwned).not.toHaveBeenCalled();
  });

  it("permits explicit legacy Windows serve but never invents an independent configuration check", async () => {
    const f = fixture({ windows: true, legacy: true });
    await f.runtime.enable("instance0");
    expect(f.checkConfiguration).toHaveBeenCalledOnce(); expect(f.startOwned).toHaveBeenCalledOnce();
    expect(f.handles[0]!.handle.legacyLimited).toBe(true);
    await f.runtime.disable("instance0");
  });

  it("does not bypass missing check capability for a new-schema host", async () => {
    const f = fixture({ windows: true });
    f.checkConfiguration.mockRejectedValueOnce(Object.assign(networkError("XRAY_HOST_CAPABILITY_UNAVAILABLE"), { legacyLimited: true }));
    await expect(f.runtime.enable("instance0")).rejects.toMatchObject({ errorCode: "XRAY_HOST_CAPABILITY_UNAVAILABLE" });
    expect(f.startOwned).not.toHaveBeenCalled();
  });

  it("retries only confirmed port conflicts with unique generations and one absolute budget", async () => {
    const f = fixture();
    const retry = { generation: randomUUID(), cleanupConfirmed: true, reason: "PORT_BIND_CONFLICT", exitCode: 9, retryable: true, legacyLimited: false };
    f.startOwned.mockRejectedValueOnce(Object.assign(networkError("XRAY_START_FAILED"), { completion: retry }));
    await f.runtime.enable("instance0");
    expect(f.startOwned).toHaveBeenCalledTimes(2);
    const first = f.startOwned.mock.calls[0]![2]!, second = f.startOwned.mock.calls[1]![2]!;
    expect(first.generation).not.toBe(second.generation);
    expect(first.deadline).toBe(second.deadline); expect(first.deadline).toBe(f.checkConfiguration.mock.calls[0]![2]!.deadline);
    await f.runtime.disable("instance0");
  });

  it.each([
    { cleanupConfirmed: false, reason: "PORT_BIND_CONFLICT", exitCode: 9, retryable: true },
    { cleanupConfirmed: true, reason: "STARTUP_TIMEOUT", exitCode: 9, retryable: true },
    { cleanupConfirmed: true, reason: "CONFIG_INVALID", exitCode: 8, retryable: false },
  ])("does not retry an unsafe completion %o", async completion => {
    const f = fixture();
    f.startOwned.mockRejectedValue(Object.assign(networkError("XRAY_START_FAILED"), { completion: { ...completion, generation: randomUUID(), legacyLimited: false } }));
    await expect(f.runtime.enable("instance0")).rejects.toBeDefined();
    expect(f.startOwned).toHaveBeenCalledOnce();
    if (!completion.cleanupConfirmed) {
      expect(f.runtime.hasOwnedResources("instance0")).toBe(true);
      expect(f.runtime.states()[0]).toMatchObject({ status: "failed", errorCode: "XRAY_CLEANUP_FAILED" });
      await expect(f.runtime.enable("instance0")).rejects.toMatchObject({ errorCode: "XRAY_CLEANUP_FAILED" });
      await expect(f.runtime.disable("instance0")).rejects.toMatchObject({ errorCode: "XRAY_CLEANUP_FAILED" });
      expect(f.setEnabled).not.toHaveBeenCalled();
    }
  });

  it("caps port-conflict retries at five", async () => {
    const f = fixture();
    f.startOwned.mockRejectedValue(Object.assign(networkError("XRAY_START_FAILED"), { completion: { generation: randomUUID(), cleanupConfirmed: true, reason: "PORT_BIND_CONFLICT", exitCode: 9, retryable: true } }));
    await expect(f.runtime.enable("instance0")).rejects.toMatchObject({ errorCode: "XRAY_START_FAILED" });
    expect(f.startOwned).toHaveBeenCalledTimes(5);
  });

  it("invalidates all leases on native failure and does not let old releases change a new generation", async () => {
    const f = fixture(); await f.runtime.enable("instance0");
    const old = f.runtime.acquire("instance0", consumer), generation = old.generation;
    f.finish(f.handles[0]!.handle, true, "CORE_EXITED");
    expect(old.signal.aborted).toBe(true);
    expect(old.assert).toThrowError(expect.objectContaining({ errorCode: "XRAY_GENERATION_EXPIRED" }));
    await Promise.resolve();
    expect(f.runtime.states()[0]).toMatchObject({ status: "failed", errorCode: "XRAY_CRASHED", enabled: true });
    await f.runtime.enable("instance0");
    const current = f.runtime.acquire("instance0", consumer);
    expect(current.generation).not.toBe(generation);
    old.release(); expect(f.runtime.states()[0]!.consumers).toHaveLength(1); current.assert();
    current.release(); await f.runtime.disable("instance0");
  });

  it("retains a failed cleanup handle and enabled intent, blocking replacement and deletion", async () => {
    const f = fixture(); await f.runtime.enable("instance0");
    f.stopOwned.mockImplementationOnce(async handle => { const completion = f.finish(handle, false, "XRAY_CLEANUP_FAILED"); throw Object.assign(networkError("XRAY_CLEANUP_FAILED"), { completion }); });
    await expect(f.runtime.disable("instance0")).rejects.toMatchObject({ errorCode: "XRAY_CLEANUP_FAILED" });
    expect(f.runtime.states()[0]).toMatchObject({ status: "failed", enabled: true, generation: f.handles[0]!.handle.generation, errorCode: "XRAY_CLEANUP_FAILED" });
    expect(f.runtime.hasOwnedResources("instance0")).toBe(true);
    await expect(f.runtime.restart("instance0")).rejects.toMatchObject({ errorCode: "XRAY_CLEANUP_FAILED" });
    await expect(f.runtime.closeAll()).rejects.toMatchObject({ errorCode: "XRAY_CLEANUP_FAILED" });
    expect(f.startOwned).toHaveBeenCalledOnce();
  });

  it("includes asset verification in the startup budget", async () => {
    const f = fixture({ startupTimeoutMs: 40 });
    f.verify.mockImplementation(() => new Promise<never>(() => {}));
    const start = performance.now();
    await expect(f.runtime.enable("instance0")).rejects.toMatchObject({ errorCode: "XRAY_START_TIMEOUT" });
    expect(performance.now() - start).toBeLessThan(300);
    expect(f.checkConfiguration).not.toHaveBeenCalled();
  });

  it("cancels a stuck preflight and queued starts during closeAll without launching later", async () => {
    const f = fixture({ instances: 3, cleanupTimeoutMs: 100 });
    f.verify.mockImplementation(() => new Promise<never>(() => {}));
    const starts = f.rows.map(row => f.runtime.enable(row.id).catch(error => error));
    await vi.waitFor(() => expect(f.verify).toHaveBeenCalledTimes(2));
    await f.runtime.closeAll(); await Promise.all(starts);
    expect(f.startOwned).not.toHaveBeenCalled();
    expect(f.rows.every(row => !f.runtime.hasOwnedResources(row.id))).toBe(true);
  });

  it("keeps completed shutdown idempotent after its original deadline passes", async () => {
    const f = fixture({ cleanupTimeoutMs: 20 });
    await f.runtime.enable("instance0"); await f.runtime.closeAll();
    await new Promise(resolve => setTimeout(resolve, 30));
    await expect(f.runtime.closeAll()).resolves.toBeUndefined();
    expect(f.stopOwned).toHaveBeenCalledOnce();
  });

  it("restores enabled instances and draft tests remain isolated from persisted instances", async () => {
    const f = fixture(); f.rows[0]!.enabled = true;
    await f.runtime.restore();
    const running = f.runtime.inspect("instance0").generation;
    const value = await f.runtime.testDraft(node, async id => {
      expect(id).toMatch(/^draft_/);
      const lease = f.runtime.acquire(id, { ...consumer, kind: "test" }); lease.release(); return "tested";
    });
    expect(value).toBe("tested"); expect(f.runtime.inspect("instance0").generation).toBe(running);
    expect(f.setEnabled.mock.calls.every(call => call[0] === "instance0")).toBe(true);
    await f.runtime.closeAll(); expect(f.rows[0]!.enabled).toBe(true);
  });

  it.each(["xray", "chain", "app"] as const)("routes a real SOCKS bridge through the runtime's HTTP endpoint in %s mode and fails closed on generation loss", async mode => {
    const target = await echoFixture();
    const exit = await proxyFixture("socks5", { route: request => request.host === "target.invalid" ? { host: "127.0.0.1", port: target.port } : null });
    const entry = await proxyFixture("http", { route: request => mode === "chain"
      ? request.host === "exit.invalid" ? { host: "127.0.0.1", port: exit.port } : null
      : request.host === "target.invalid" ? { host: "127.0.0.1", port: target.port } : null });
    const f = fixture(), original = f.startOwned.getMockImplementation()!;
    f.startOwned.mockImplementation(async (...args) => { const handle = await original(...args); handle.endpoint.port = entry.port; return handle; });
    Object.assign(f.profiles.proxies, { get: () => ({ id: "exit", name: "Exit", type: "socks5", host: "exit.invalid", port: 1080, revision: 1, hasAuth: false }),
      resolve: () => ({ type: "socks5", host: "exit.invalid", port: 1080 }) });
    const routes = new ProfileNetworkService({ profiles: f.profiles, xray: f.runtime, getApplicationRoute: () => ({ mode: "xray", instanceId: "instance0" }) });
    let socket: Socket | undefined;
    try {
      await f.runtime.enable("instance0");
      const network = mode === "chain" ? { version: 1, mode, upstream: { source: "xray", instanceId: "instance0" }, exitProxyId: "exit" }
        : mode === "xray" ? { version: 1, mode, instanceId: "instance0" } : { version: 1, mode };
      const profile = { id: "profile", name: "Profile", network } as Profile;
      const prepared = await routes.prepare(profile);
      expect(prepared.hops[0]!.type).toBe("http");
      socket = (await SocksClient.createConnection({ proxy: { host: "127.0.0.1", port: prepared.bridge!.port, type: 5 }, command: "connect",
        destination: { host: "target.invalid", port: 443 } })).socket;
      const response = once(socket, "data"); socket.write("RUNTIME_HTTP_CHAIN"); socket.resume();
      expect((await response)[0].toString()).toBe("RUNTIME_HTTP_CHAIN");
      expect(entry.attempts).toEqual([{ host: mode === "chain" ? "exit.invalid" : "target.invalid", port: mode === "chain" ? 1080 : 443 }]);
      expect(f.runtime.states()[0]!.consumers).toHaveLength(1);
      const closed = once(socket, "close"); f.finish(f.handles[0]!.handle, true, "CORE_EXITED"); await closed;
      expect(() => routes.resolve(profile)).toThrowError(expect.objectContaining({ errorCode: "XRAY_NOT_READY" }));
      await vi.waitFor(() => expect(target.connections.size).toBe(0));
    } finally {
      socket?.destroy(); await routes.closeAll(); await f.runtime.closeAll();
      await entry.close(); await exit.close(); await target.close();
    }
  });
});

it("preserves VLESS transport, TLS and credential fields when selecting the private entry", () => {
  const socks = xrayConfig(node, 12345) as { outbounds: unknown; inbounds: unknown[] };
  const http = xrayConfig(node, { entryProtocol: "http", udsPath: "/tmp/mzx-test/core.sock" }) as typeof socks;
  expect(socks.outbounds).toEqual(http.outbounds);
  expect(socks.inbounds).toEqual([{ protocol: "socks", listen: "127.0.0.1", port: 12345, settings: { auth: "noauth", udp: false } }]);
  expect(http.inbounds).toEqual([{ protocol: "http", listen: "/tmp/mzx-test/core.sock,0600", settings: { allowTransparent: false } }]);
});
