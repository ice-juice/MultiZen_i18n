import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(), execFile: vi.fn(), startBridge: vi.fn(), stopBridge: vi.fn(),
  children: [] as any[], sessions: [] as any[], alive: new Set<number>(), exitDuringClose: false, locale: "en-US",
}));
vi.mock("electron", () => ({ app: { getPath: () => "owned-test-data" } }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn, execFile: mocks.execFile }));
vi.mock("../src/main/cdpReadiness", () => ({ chromiumStartupBudgetMs: () => 60000, waitForCdpSessionReady: async () => {} }));
vi.mock("../src/main/extensions/ExtensionProfileGuard", () => ({ assertExtensionProfileStopped: async () => {
  if (mocks.alive.size) throw new Error("EXT_SOURCE_BUSY");
} }));
// Keep pure identity parsing and seed/geography logic; native resources and
// locale probing cannot run against this test's synthetic child process.
vi.mock("../src/main/chromiumIdentity", async importOriginal => ({
  ...await importOriginal<typeof import("../src/main/chromiumIdentity")>(),
  readChromiumIdentityVersion: async () => ({ major: 146, full: "146.0.7680.177" }),
  chromiumIdentityKernelKey: async () => "controlled-kernel",
  verifyChromiumNativeLocale: async () => {},
}));
vi.mock("../src/main/engineRegistry.ts", () => ({ isChromiumEngine: (engine: string) => engine === "cloakbrowser" }));
vi.mock("../src/main/proxyGeo", () => ({ probeProxyGeo: async () => ({ ip: "203.0.113.8", latitude: 40, longitude: -74, timezone: "America/New_York" }) }));
vi.mock("../src/main/extensions/companion", () => ({ companionDir: () => undefined }));
vi.mock("../src/main/socks5Bridge", () => ({ startBridgeForProfile: mocks.startBridge, stopBridgeForProfile: mocks.stopBridge }));
vi.mock("../src/main/search/chromiumSearch", () => ({ readChromiumSearchVersion: async () => "146.0.7680.177",
  applyChromiumSearchProvider: async () => ({ state: "applied", actualProvider: "google" }) }));
vi.mock("@multizen/cdp-driver", () => ({ CdpSession: class {
  child = mocks.children.at(-1);
  bootstrapTargets = vi.fn(async () => {});
  close = vi.fn(async () => {});
  closeBrowser = vi.fn(async () => {
    mocks.alive.delete(this.child.pid);
    if (mocks.exitDuringClose) this.child.emit("exit", 0, null);
  });
  navigate = vi.fn(async (url: string) => ({ url }));
  cdpSend = vi.fn(async (method: string) => method === "Browser.getVersion"
    ? { product: "Chrome/146.0.7680.177" }
    : method === "Runtime.evaluate" ? { result: { value: { date: mocks.locale, number: mocks.locale, language: mocks.locale } } }
    : { result: { value: this.child.pid } });
  constructor() { mocks.sessions.push(this); }
} }));

import { ChromiumBrowserDriver } from "../src/main/ChromiumBrowserDriver";
import { EngineRouter } from "../src/main/engineRouter";
import { defaultFingerprint } from "../../../packages/profile-manager/src/fingerprint";
import { ensureFingerprintIdentity } from "../../../packages/profile-manager/src/identity";

let directory: string;
let intervalSpy: ReturnType<typeof vi.spyOn>;
const fixtures: Array<ReturnType<typeof fixture>> = [];
function fixture() {
  const profile = { id: "owned-profile", dataDir: directory, name: "Lifecycle", engine: "cloakbrowser", startUrl: "about:blank",
    fingerprint: ensureFingerprintIdentity(defaultFingerprint("owned-lifecycle"), "owned-profile"), searchProviderManaged: true, searchProvider: "google",
    proxy: { type: "socks5", host: "proxy.invalid", port: 1080 } };
  mocks.locale = profile.fingerprint.locale;
  const manager = { get: () => profile, ensureFingerprintIdentity: () => profile, markOpened: vi.fn(), saveEngineFingerprintSnapshot: vi.fn() } as any;
  const registry = { get: () => ({ ensure: async () => ({ kind: "ready" }), resolveBinaryPath: () => join(directory, "chrome.exe"), getInstalledVersion: () => "146.0.7680.177" }) } as any;
  const driver = new ChromiumBrowserDriver({ profileManager: manager, engineRegistry: registry, getDefaultEngine: () => "cloakbrowser", extensionStoreRoot: directory });
  const router = new EngineRouter({ profileManager: manager, engineRegistry: registry, getDefaultEngine: () => "cloakbrowser", chromiumDriver: driver });
  const events: any[] = [];
  router.on("running-changed", change => events.push(change));
  const value = { driver, router, profile, events }; fixtures.push(value); return value;
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "multizen-chromium-lifecycle-"));
  for (const mock of [mocks.spawn, mocks.execFile, mocks.startBridge, mocks.stopBridge]) mock.mockReset();
  mocks.children.length = 0; mocks.sessions.length = 0; mocks.alive.clear(); mocks.exitDuringClose = false;
  vi.useFakeTimers(); intervalSpy = vi.spyOn(globalThis, "setInterval");
  vi.spyOn(process, "kill").mockImplementation(((pid: number, signal: number | string) => {
    if (signal === 0 && !mocks.alive.has(pid)) throw Object.assign(new Error("Gone"), { code: "ESRCH" });
    if (signal !== 0) mocks.alive.delete(pid);
    return true;
  }) as typeof process.kill);
  mocks.execFile.mockImplementation((...args: any[]) => { args.at(-1)(null, "", ""); });
  mocks.startBridge.mockResolvedValue("socks5://127.0.0.1:49123"); mocks.stopBridge.mockResolvedValue(undefined);
  mocks.spawn.mockImplementation((_path: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 100000000 + mocks.children.length,
      exitCode: null, signalCode: null, killed: false, kill: vi.fn() });
    if (args.includes("--version")) {
      void Promise.resolve().then(() => { child.stdout.emit("data", Buffer.from("Chromium 146.0.7680.177")); child.emit("close", 0); });
    } else { mocks.children.push(child); mocks.alive.add(child.pid); }
    return child;
  });
});

afterEach(async () => {
  for (const { router } of fixtures.splice(0)) await router.closeAll();
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

describe("Chromium generation ownership through the real driver and router (controlled process lifecycle)", () => {
  it("keeps a relaunched profile bound when the old child exit arrives late", async () => {
    const { router, driver, profile, events } = fixture();
    await router.launch(profile.id); const old = mocks.children[0];
    await router.close(profile.id); expect(mocks.stopBridge).toHaveBeenCalledTimes(1);
    const current = await router.launch(profile.id); events.length = 0;
    old.emit("exit", 1, null);
    expect(router.isRunning(profile.id)).toBe(true); expect(driver.isRunning(profile.id)).toBe(true);
    expect((await router.launch(profile.id)).pid).toBe(current.pid);
    await router.navigate(profile.id, "https://example.invalid/current");
    expect(mocks.sessions[1].navigate).toHaveBeenCalledWith("https://example.invalid/current");
    expect(mocks.sessions[1].close).not.toHaveBeenCalled();
    expect(mocks.stopBridge).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
  });

  it("ignores an old in-flight zero-window poll after close and relaunch", async () => {
    const { router, profile, events } = fixture();
    await router.launch(profile.id);
    const poll = intervalSpy.mock.calls.at(-1)![0] as () => Promise<void>;
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => [] }); vi.stubGlobal("fetch", fetch);
    vi.setSystemTime(Date.now() + 3000); await poll();
    let release!: (value: unknown) => void;
    fetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    vi.setSystemTime(Date.now() + 2000); const pendingPoll = poll();
    await router.close(profile.id); await router.launch(profile.id); events.length = 0;
    release({ ok: true, json: async () => [] }); await pendingPoll;
    expect(router.isRunning(profile.id)).toBe(true);
    expect(mocks.sessions[0].closeBrowser).toHaveBeenCalledTimes(1);
    expect(mocks.sessions[1].closeBrowser).not.toHaveBeenCalled();
    expect(mocks.stopBridge).toHaveBeenCalledTimes(1); expect(events).toEqual([]);
    await router.navigate(profile.id, "https://example.invalid/still-bound");
  });

  it("releases the current unexpected exit once and clears its router binding", async () => {
    const { router, profile, events } = fixture(); await router.launch(profile.id); events.length = 0;
    const closed = new Promise<void>(resolve => router.on("running-changed", event => { if (event.kind === "closed") resolve(); }));
    mocks.alive.delete(mocks.children[0].pid); mocks.children[0].emit("exit", 0, null);
    mocks.children[0].emit("exit", 0, null);
    // Native exit verification is asynchronous. The owner remains occupied
    // until that confirmation and the bridge cleanup have both finished.
    expect(router.isRunning(profile.id)).toBe(true);
    await closed;
    expect(router.isRunning(profile.id)).toBe(false);
    expect(mocks.stopBridge).toHaveBeenCalledExactlyOnceWith(profile.id);
    expect(events.filter(event => event.kind === "closed")).toEqual([{ kind: "closed", profileId: profile.id, reason: "external-exit" }]);
    await router.close(profile.id); expect(mocks.stopBridge).toHaveBeenCalledTimes(1);
  });

  it("lets explicit close own bridge release when child exit occurs during shutdown", async () => {
    mocks.exitDuringClose = true;
    const { router, profile, events } = fixture(); await router.launch(profile.id); events.length = 0;
    await router.close(profile.id);
    expect(mocks.stopBridge).toHaveBeenCalledExactlyOnceWith(profile.id);
    expect(events.filter(event => event.kind === "closed")).toEqual([{ kind: "closed", profileId: profile.id, reason: "user-close" }]);
    expect(router.isRunning(profile.id)).toBe(false);
  });
});
