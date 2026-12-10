import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  launch: vi.fn(), options: vi.fn(), prepare: vi.fn(), adopted: vi.fn(), assertPath: vi.fn(), startBridge: vi.fn(), stopBridge: vi.fn(), stopped: vi.fn(),
}));
vi.mock("playwright-core", () => ({ firefox: { launchPersistentContext: mocks.launch } }));
// Native identity/resource verification has its own acceptance suite. These
// lifecycle fixtures have a controlled browser, not an installed Gecko binary.
vi.mock("../src/main/camoufoxIdentity", () => ({
  prepareCamoufoxIdentityLaunch: async (profile: any) => ({ options: await mocks.options(), needsSave: false,
    snapshot: { schemaVersion: 1, identityRevision: profile.fingerprint.identity.revision, kernelIdentity: "controlled-kernel", config: {} } }),
  verifyCamoufoxIdentity: async () => {}, describeCamoufoxIdentityKernel: async () => ({ identity: "controlled-kernel" }),
}));
vi.mock("../src/main/extensions/ExtensionProfileGuard", () => ({ assertExtensionProfileStopped: mocks.stopped }));
vi.mock("../src/main/search/camoufoxSearch", () => ({ prepareCamoufoxSearch: mocks.prepare, resolveAdoptedCamoufoxSearchCandidate: mocks.adopted, assertCamoufoxSearchLaunchPath: mocks.assertPath }));
vi.mock("../src/main/socks5Bridge", () => ({ startBridgeForProfile: mocks.startBridge, stopBridgeForProfile: mocks.stopBridge }));
vi.mock("@multizen/browser-automation/execution", () => ({ AutomationExecutionError: class extends Error {} }));
import { FirefoxBrowserDriver } from "../src/main/FirefoxBrowserDriver";
import { defaultFingerprint } from "../../../packages/profile-manager/src/fingerprint";
import { ensureFingerprintIdentity } from "../../../packages/profile-manager/src/identity";

let directory: string;

class ControlledContext extends EventEmitter {
  closed = false;
  page = { goto: vi.fn(async () => {}), isClosed: () => this.closed };
  pages = vi.fn(() => this.closed ? [] : [this.page]);
  newPage = vi.fn(async () => { if (this.closed) throw new Error("CONTEXT_CLOSED"); return this.page; });
  close = vi.fn(async () => { if (!this.closed) this.externalClose(); });
  externalClose(): void { this.closed = true; this.emit("close"); }
}

function fixture(context: ControlledContext) {
  const changes: unknown[] = [];
  const profile = { id: "lifecycle-profile", dataDir: directory, startUrl: "about:blank", searchProvider: "google", searchProviderManaged: true,
    fingerprint: ensureFingerprintIdentity(defaultFingerprint("controlled-firefox-lifecycle"), "lifecycle-profile"),
    proxy: { type: "socks5", host: "proxy.invalid", port: 1080 } };
  const driver = new FirefoxBrowserDriver({
    profileManager: { get: () => profile, ensureFingerprintIdentity: () => profile, markOpened: vi.fn(), saveEngineFingerprintSnapshot: vi.fn() } as any,
    browserDataDir: () => join(directory, "firefox"),
    onSearchStateChanged: (_id, result) => changes.push(result),
  });
  mocks.stopped.mockImplementation(async () => { if (mocks.launch.mock.calls.length && !context.closed) throw new Error("EXT_SOURCE_BUSY"); });
  mocks.launch.mockResolvedValue(context);
  return { driver, profile, changes };
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "multizen-firefox-lifecycle-"));
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.options.mockResolvedValue({ executablePath: "owned-engine/camoufox.exe", env: {}, args: [] });
  mocks.startBridge.mockResolvedValue("socks5://127.0.0.1:49123");
  mocks.stopBridge.mockResolvedValue(undefined);
});
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

describe("Firefox search initialization cleanup (controlled lifecycle, no real network)", () => {
  it("rejects an overlong executable before browser spawn and preserves its error code while releasing the bridge", async () => {
    const context = new ControlledContext(); const { driver, profile } = fixture(context);
    mocks.prepare.mockResolvedValue({ result: { state: "pending" }, finish: vi.fn() });
    mocks.assertPath.mockImplementation(() => { throw Object.assign(new Error("SEARCH_CANDIDATE_PATH_TOO_LONG"), { errorCode: "SEARCH_CANDIDATE_PATH_TOO_LONG" }); });
    await expect(driver.launch(profile.id)).rejects.toMatchObject({ errorCode: "SEARCH_CANDIDATE_PATH_TOO_LONG" });
    expect(mocks.launch).not.toHaveBeenCalled();
    expect(mocks.stopBridge).toHaveBeenCalledExactlyOnceWith(profile.id);
    expect(driver.isRunning(profile.id)).toBe(false);
    expect(driver.getSearchState(profile.id)).toMatchObject({ state: "failed", reasonCode: "SEARCH_CANDIDATE_PATH_TOO_LONG" });
  });

  it("aborts a pending search confirmation on external close and awaits bridge release", async () => {
    const context = new ControlledContext();
    const { driver, profile, changes } = fixture(context);
    let sawSignal: AbortSignal | undefined;
    let entered!: () => void;
    const finishEntered = new Promise<void>(resolve => { entered = resolve; });
    mocks.prepare.mockResolvedValue({ result: { state: "pending" }, finish: ({ signal }: { signal: AbortSignal }) => {
      sawSignal = signal; entered();
      return new Promise(resolve => signal.addEventListener("abort", () => resolve({ state: "failed", reasonCode: "SEARCH_BROWSER_CLOSED" }), { once: true }));
    } });
    let releaseBridge!: () => void;
    mocks.stopBridge.mockImplementation(() => new Promise<void>(resolve => { releaseBridge = resolve; }));
    let settled = false;
    const launch = driver.launch(profile.id);
    void launch.then(() => { settled = true; }, () => { settled = true; });
    await finishEntered;
    expect(sawSignal?.aborted).toBe(false);
    context.externalClose();
    await vi.waitFor(() => expect(mocks.stopBridge).toHaveBeenCalledExactlyOnceWith(profile.id));
    expect(sawSignal?.aborted).toBe(true);
    expect(context.close).toHaveBeenCalledTimes(1);
    expect(driver.isRunning(profile.id)).toBe(false);
    expect(settled).toBe(false);
    releaseBridge();
    await expect(launch).rejects.toThrow("SEARCH_BROWSER_CLOSED");
    expect(context.listenerCount("close")).toBe(0);
    expect(context.newPage).not.toHaveBeenCalled();
    expect(changes.at(-1)).toMatchObject({ state: "failed", reasonCode: "SEARCH_BROWSER_INITIALIZATION_FAILED" });
  });

  it("closes the spawned context and bridge when native confirmation throws", async () => {
    const context = new ControlledContext(); const { driver, profile } = fixture(context);
    mocks.prepare.mockResolvedValue({ result: { state: "pending" }, finish: async () => { throw new Error("STATUS_READ_FAILED"); } });
    await expect(driver.launch(profile.id)).rejects.toThrow("STATUS_READ_FAILED");
    expect(context.close).toHaveBeenCalledTimes(1);
    expect(mocks.stopBridge).toHaveBeenCalledExactlyOnceWith(profile.id);
    expect(driver.isRunning(profile.id)).toBe(false);
    expect(context.listenerCount("close")).toBe(0);
  });

  it("cleans up when the initial page cannot be created after confirmation", async () => {
    const context = new ControlledContext(); const { driver, profile } = fixture(context);
    context.pages.mockReturnValue([]);
    context.newPage.mockRejectedValue(new Error("PAGE_CREATION_FAILED"));
    mocks.prepare.mockResolvedValue({ result: { state: "pending" }, finish: async () => ({ state: "applied", actualProvider: "google" }) });
    await expect(driver.launch(profile.id)).rejects.toThrow("PAGE_CREATION_FAILED");
    expect(context.close).toHaveBeenCalledTimes(1);
    expect(mocks.stopBridge).toHaveBeenCalledExactlyOnceWith(profile.id);
    expect(driver.isRunning(profile.id)).toBe(false);
    expect(driver.getSearchState(profile.id)?.state).toBe("failed");
  });

  it("reports cleanup if the startup page closes during navigation", async () => {
    const context = new ControlledContext(); const { driver, profile } = fixture(context);
    context.page.goto.mockImplementation(async () => { context.externalClose(); });
    mocks.prepare.mockResolvedValue({ result: { state: "pending" }, finish: async () => ({ state: "applied", actualProvider: "google" }) });
    await expect(driver.launch(profile.id)).rejects.toThrow("Browser closed during startup");
    expect(context.close).toHaveBeenCalledTimes(1);
    expect(mocks.stopBridge).toHaveBeenCalledExactlyOnceWith(profile.id);
    expect(driver.isRunning(profile.id)).toBe(false);
    expect(context.listenerCount("close")).toBe(0);
  });
});
