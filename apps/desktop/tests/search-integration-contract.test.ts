import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { profileSearchStatus, type SearchApplicationResult, type StoredSearchConfig } from "../../../packages/types/src/index";
import { applyChromiumSearchWithClient, type ChromiumSearchClient, type ChromiumSearchEntry } from "../src/main/search/chromiumSearch";

vi.mock("../src/main/engineRegistry.ts", () => ({ isChromiumEngine: (engine: string) => engine === "cloakbrowser" }));
vi.mock("../src/main/ChromiumBrowserDriver.ts", () => ({ browserDataDirForEngine: (path: string) => path }));
import { EngineRouter } from "../src/main/engineRouter";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

function launchFixture() {
  let profile = { engine: "cloakbrowser", searchProviderManaged: true, searchProvider: "google" };
  let running = false;
  let application: SearchApplicationResult | undefined;
  const applying = deferred<void>(), started = deferred<void>();
  const driver = Object.assign(new EventEmitter(), {
    launch: vi.fn(async (id: string) => {
      const captured = { ...profile };
      application = { state: "pending", requestedProvider: captured.searchProvider as "google" };
      started.resolve();
      await applying.promise;
      running = true;
      application = { state: "applied", requestedProvider: captured.searchProvider as "google", actualProvider: captured.searchProvider as "google" };
      return { id, cdpEndpoint: "http://127.0.0.1:0", pid: 1, startedAt: "fixture" };
    }),
    close: vi.fn(async (id: string) => { running = false; driver.emit("running-changed", { kind: "closed", profileId: id }); }),
    closeAll: vi.fn(async () => { running = false; }),
    isRunning: vi.fn(() => running),
    getSearchState: vi.fn(() => application ? { ...application } : undefined),
    navigate: vi.fn(async () => ({ url: "about:blank" })),
  });
  const router = new EngineRouter({
    profileManager: { get: () => ({ ...profile }) },
    engineRegistry: { get: () => ({ ensure: async () => ({ kind: "ready" }) }) },
    getDefaultEngine: () => "cloakbrowser", chromiumDriver: driver,
  } as never);
  return { router, driver, started, applying, save: (patch: Partial<typeof profile>) => { profile = { ...profile, ...patch }; },
    status: () => profileSearchStatus(profile, router.isRunning("owned"), router.getSearchState("owned")) };
}

describe("search launch and saved-choice integration contract", () => {
  it("reports adopted candidate failures before driver creation and scopes them to that engine", async () => {
    const f = launchFixture();
    let engine = "camoufox";
    const profile = { searchProviderManaged: true, searchProvider: "bing", dataDir: "owned-test-profile" };
    const ensure = vi.fn();
    const router = new EngineRouter({
      profileManager: { get: () => ({ ...profile, engine }) },
      engineRegistry: { get: () => ({ ensure, resolveAdoptedSearchCandidate: async () => { throw Error("SEARCH_CANDIDATE_HASH_MISMATCH"); } }) },
      getDefaultEngine: () => "cloakbrowser", chromiumDriver: f.driver,
    } as never);
    const changed = vi.fn(); router.on("search-changed", changed);
    await expect(router.launch("owned")).rejects.toThrow("SEARCH_CANDIDATE_HASH_MISMATCH");
    expect(ensure).not.toHaveBeenCalled(); expect(f.driver.launch).not.toHaveBeenCalled();
    expect(router.isRunning("owned")).toBe(false);
    expect(profileSearchStatus(profile, false, router.getSearchState("owned"))).toMatchObject({
      application: { state: "pending", requestedProvider: "bing" },
      lastAttempt: { state: "failed", requestedProvider: "bing", reasonCode: "SEARCH_CANDIDATE_HASH_MISMATCH" },
    });
    expect(changed).toHaveBeenCalledTimes(1);
    engine = "cloakbrowser";
    expect(router.getSearchState("owned")).toBeUndefined();
  });

  it("clears a failed attempt after a successful retry", async () => {
    const f = launchFixture();
    f.driver.launch.mockRejectedValueOnce(new Error("SEARCH_NATIVE_INITIALIZATION_FAILED"));
    await expect(f.router.launch("owned")).rejects.toThrow("SEARCH_NATIVE_INITIALIZATION_FAILED");
    expect(f.status().lastAttempt?.reasonCode).toBe("SEARCH_NATIVE_INITIALIZATION_FAILED");
    const next = f.router.launch("owned"); await f.started.promise; f.applying.resolve(); await next;
    expect(f.status().lastAttempt).toBeUndefined();
    expect(f.status().application.state).toBe("applied");
    await f.router.close("owned");
    expect(f.status().lastAttempt).toBeUndefined();
  });

  it("holds duplicate launch and automation routing until search initialization finishes", async () => {
    const f = launchFixture();
    const launch = f.router.launch("owned"); await f.started.promise;
    expect(f.router.launch("owned")).toBe(launch);
    expect(f.router.isLaunching("owned")).toBe(true);
    expect(f.router.isRunning("owned")).toBe(false);
    expect(() => f.router.navigate("owned", "https://example.invalid")).toThrow("not running");
    expect(f.driver.navigate).not.toHaveBeenCalled();
    f.applying.resolve(); await launch;
    expect(f.router.isLaunching("owned")).toBe(false);
    expect(f.router.isRunning("owned")).toBe(true);
    expect(f.status().application).toMatchObject({ state: "applied", actualProvider: "google" });
    await f.router.close("owned");
    expect(f.router.isLaunching("owned")).toBe(false);
  });

  it("a saved choice during initialization does not rewrite the launch observation", async () => {
    const f = launchFixture(); const launch = f.router.launch("owned"); await f.started.promise;
    f.save({ searchProvider: "bing" });
    f.applying.resolve(); await launch;
    expect(f.status()).toMatchObject({ savedProvider: "bing", managed: true, isRunning: true, appliesOnNextLaunch: true,
      application: { state: "applied", requestedProvider: "google", actualProvider: "google" } });
    await f.router.close("owned");
    expect(f.status()).toMatchObject({ savedProvider: "bing", isRunning: false, application: { state: "pending", requestedProvider: "bing" } });
  });

  it("cancelling management during startup retains that launch's actual value and is unmanaged after stop", async () => {
    const f = launchFixture(); const launch = f.router.launch("owned"); await f.started.promise;
    f.save({ searchProviderManaged: false, searchProvider: "" });
    f.applying.resolve(); await launch;
    expect(f.status()).toMatchObject({ managed: false, appliesOnNextLaunch: true, application: { state: "applied", actualProvider: "google" } });
    await f.router.close("owned");
    expect(f.status()).toMatchObject({ managed: false, isRunning: false, appliesOnNextLaunch: false, application: { state: "unmanaged" } });
  });

  it("a running environment keeps its bound driver's search observation even if stored engine metadata changes", async () => {
    const f = launchFixture(); const launch = f.router.launch("owned"); await f.started.promise; f.applying.resolve(); await launch;
    f.save({ engine: "camoufox", searchProvider: "bing" });
    expect(f.router.getSearchState("owned")).toMatchObject({ actualProvider: "google" });
    expect(f.status().appliesOnNextLaunch).toBe(true);
    await f.router.close("owned");
    expect(f.driver.close).toHaveBeenCalledExactlyOnceWith("owned");
  });

  it("close accepted during search initialization waits for exactly that launch and leaves no running binding", async () => {
    const f = launchFixture(); const launch = f.router.launch("owned"); await f.started.promise;
    const close = f.router.close("owned"); await Promise.resolve();
    expect(f.router.isLaunching("owned")).toBe(true);
    expect(f.driver.close).not.toHaveBeenCalled();
    f.applying.resolve(); await launch; await close;
    expect(f.router.isLaunching("owned")).toBe(false);
    expect(f.driver.close).toHaveBeenCalledExactlyOnceWith("owned");
    expect(f.router.isRunning("owned")).toBe(false);
    expect(f.status().application.state).toBe("pending");
  });

  it("a lost write acknowledgement is not replayed and never becomes a claimed end-to-end success", async () => {
    const items: ChromiumSearchEntry[] = [{ id: 1, modelIndex: 0, name: "Original", keyword: "original", url: "https://original.invalid/?q=%s", default: true, canBeDefault: true }];
    const client: ChromiumSearchClient = {
      read: async () => ({ defaults: items.map(value => ({ ...value })), actives: [], others: [] }),
      add: vi.fn(async input => { items.push({ ...input, id: 2, modelIndex: 1, default: false, canBeDefault: true }); throw Error("lost ack"); }),
      setDefault: vi.fn(async () => { throw Error("must not run in this attempt"); }),
    };
    const application = await applyChromiumSearchWithClient(client, "google");
    const saved: StoredSearchConfig = { searchProviderManaged: true, searchProvider: "google" };
    const status = profileSearchStatus(saved, true, application);
    expect(status.application).toMatchObject({ state: "failed", actualName: "Original", capability: "configuration-proven" });
    expect(client.add).toHaveBeenCalledTimes(1); expect(client.setDefault).not.toHaveBeenCalled();
    expect(status.application.actualProvider).toBeUndefined();
    expect(status.application.capability).not.toBe("end-to-end-proven");
    expect(saved.searchProvider).toBe("google");
  });
});
