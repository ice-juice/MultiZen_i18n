import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UpdaterService } from "../src/main/UpdaterService";
import { APPLICATION_LATEST_RELEASE_API, APPLICATION_RELEASE_SOURCE } from "../src/shared/releaseSource";

const shared = vi.hoisted(() => ({ packaged: true, fetch: vi.fn(), network: vi.fn(), updater: null as any }));
vi.mock("electron", () => ({ app: { get isPackaged() { return shared.packaged; }, getVersion: () => "1.0.0" } }));
vi.mock("electron-updater", async () => {
  const { EventEmitter } = await import("node:events");
  shared.updater = Object.assign(new EventEmitter(), { setFeedURL: vi.fn(), checkForUpdates: vi.fn(), quitAndInstall: vi.fn() });
  return { default: { autoUpdater: shared.updater } };
});
vi.mock("../src/main/AppNetwork", () => ({ appFetch: shared.fetch, withUpdaterNetwork: shared.network }));

let service: UpdaterService;
let settings: { autoUpdate: boolean };
function create(platform: NodeJS.Platform = "win32", arch = "x64") {
  service = new UpdaterService({ getSettings: () => settings as never, platform, arch });
  service.init(); return service;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
beforeEach(() => {
  vi.clearAllMocks(); shared.packaged = true; settings = { autoUpdate: true };
  shared.updater.removeAllListeners();
  shared.fetch.mockImplementation(async () => new Response(null, { status: 200 }));
  shared.network.mockImplementation(async (run: () => Promise<unknown>) => run());
  shared.updater.checkForUpdates.mockImplementation(async () => {
    shared.updater.emit("update-not-available");
    return { updateInfo: { version: "1.0.0" } };
  });
});
afterEach(() => { service?.dispose(); vi.useRealTimers(); vi.unstubAllEnvs(); });

it("pins the public repository and stable channel before any network operation", async () => {
  create();
  expect(shared.updater.setFeedURL).toHaveBeenCalledExactlyOnceWith(APPLICATION_RELEASE_SOURCE);
  expect(shared.updater.channel).toBe("latest");
  expect(shared.updater.allowPrerelease).toBe(false);
  expect(shared.updater.allowDowngrade).toBe(false);
  expect(shared.updater.autoDownload).toBe(true);
  await service.checkForUpdates({ manual: true });
  expect(shared.fetch).toHaveBeenCalledExactlyOnceWith(APPLICATION_LATEST_RELEASE_API, expect.objectContaining({ cache: "no-store", signal: expect.any(AbortSignal) }));
  expect(service.getStatus()).toEqual({ kind: "up-to-date", version: "1.0.0" });
});

it("does not claim a development build is the latest released version", async () => {
  shared.packaged = false; create();
  expect(await service.checkForUpdates({ manual: true })).toEqual({ kind: "unavailable", reason: "development" });
  expect(shared.fetch).not.toHaveBeenCalled(); expect(shared.updater.setFeedURL).not.toHaveBeenCalled();
});

it("reports an unpacked Linux application honestly without a network request", async () => {
  vi.stubEnv("APPIMAGE", ""); create("linux");
  expect(await service.checkForUpdates({ manual: true })).toEqual({ kind: "unavailable", reason: "unsupported" });
  expect(shared.fetch).not.toHaveBeenCalled();
});

it("distinguishes no accessible release from a broken proxy, and permits an immediate manual retry", async () => {
  shared.fetch.mockResolvedValueOnce(new Response(null, { status: 404 })); create();
  expect(await service.checkForUpdates({ manual: true })).toEqual({ kind: "unavailable", reason: "no-release" });
  expect(shared.updater.checkForUpdates).not.toHaveBeenCalled();
  expect(service.getLastCheckedAt()).toBeGreaterThan(0);
  expect(await service.checkForUpdates({ manual: true })).toEqual({ kind: "up-to-date", version: "1.0.0" });
  expect(shared.updater.checkForUpdates).toHaveBeenCalledOnce();
});

it.each([
  [429, {}, "UPDATE_RATE_LIMITED"],
  [403, { "x-ratelimit-remaining": "0" }, "UPDATE_RATE_LIMITED"],
  [403, { "retry-after": "60" }, "UPDATE_RATE_LIMITED"],
  [403, {}, "UPDATE_ACCESS_DENIED"],
  [500, {}, "UPDATE_CHECK_FAILED"],
] as const)("does not treat HTTP %s as a missing release or a successful check", async (status, headers, errorCode) => {
  shared.fetch.mockResolvedValueOnce(new Response(null, { status, headers })); create();
  expect(await service.checkForUpdates({ manual: true })).toMatchObject({ kind: "error", errorCode });
  expect(shared.updater.checkForUpdates).not.toHaveBeenCalled(); expect(service.getLastCheckedAt()).toBe(0);
});

it("recovers from a transport failure and classifies missing update metadata separately", async () => {
  shared.fetch.mockRejectedValueOnce(new Error("network unavailable")); create();
  expect(await service.checkForUpdates({ manual: true })).toMatchObject({ kind: "error", errorCode: "UPDATE_CHECK_FAILED" });
  shared.updater.checkForUpdates.mockRejectedValueOnce(Object.assign(new Error("missing latest.yml"), { code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" }));
  expect(await service.checkForUpdates({ manual: true })).toEqual({ kind: "unavailable", reason: "missing-metadata" });
});

it.each(["ERR_UPDATER_CHECKSUM_MISMATCH", "ERR_UPDATER_INVALID_SIGNATURE"])("keeps %s as an integrity failure even when the filename includes AppImage", async code => {
  vi.stubEnv("APPIMAGE", "/test/MultiZen.AppImage"); create("linux");
  shared.updater.checkForUpdates.mockRejectedValueOnce(Object.assign(new Error("MultiZen-linux-x86_64.AppImage verification failed"), { code }));
  expect(await service.checkForUpdates({ manual: true })).toMatchObject({ kind: "error", errorCode: "UPDATE_INTEGRITY_FAILED" });
  expect(shared.updater.quitAndInstall).not.toHaveBeenCalled();
});

it.each(["x64", "arm64"])("offers the correct macOS %s DMG without automatic download or installation", async arch => {
  create("darwin", arch);
  shared.updater.checkForUpdates.mockImplementationOnce(async () => {
    shared.updater.emit("update-available", { version: "2.0.0" });
    return { updateInfo: { version: "2.0.0" } };
  });
  expect(await service.checkForUpdates({ manual: true })).toEqual({ kind: "available", version: "2.0.0", downloadUrl: `https://github.com/ice-juice/MultiZen_i18n/releases/download/v2.0.0/MultiZen-2.0.0-mac-${arch}.dmg` });
  expect(service.downloadUrlFor("0.4.17")).toMatch(new RegExp(`/v0\\.4\\.17/MultiZen-mac-${arch}\\.dmg$`));
  expect(shared.updater.autoDownload).toBe(false); expect(shared.updater.autoInstallOnAppQuit).toBe(false);
  service.installAndRestart(); expect(shared.updater.quitAndInstall).not.toHaveBeenCalled();
});

it.each(["win32", "linux"] as const)("retains the application network route through the %s download and only then offers installation", async platform => {
  vi.stubEnv("APPIMAGE", "/test/MultiZen.AppImage");
  const downloading = deferred<void>(); const started = deferred<void>(); const released = vi.fn();
  shared.network.mockImplementation(async (run: () => Promise<unknown>) => { try { return await run(); } finally { released(); } });
  shared.updater.checkForUpdates.mockImplementationOnce(async () => {
    shared.updater.emit("update-available", { version: "2.0.0" });
    shared.updater.emit("download-progress", { percent: 30, bytesPerSecond: 123 }); started.resolve();
    return { downloadPromise: downloading.promise.then(() => { shared.updater.emit("update-downloaded", { version: "2.0.0" }); }) };
  });
  create(platform); const check = service.checkForUpdates({ manual: true }); await started.promise;
  expect(service.getStatus()).toMatchObject({ kind: "downloading", version: "2.0.0", percent: 30 });
  expect(released).not.toHaveBeenCalled();
  downloading.resolve(); await check;
  expect(service.getStatus()).toEqual({ kind: "ready", version: "2.0.0" }); expect(released).toHaveBeenCalledOnce();
  const networkCalls = shared.fetch.mock.calls.length;
  await service.checkForUpdates({ manual: true });
  expect(shared.fetch).toHaveBeenCalledTimes(networkCalls);
  service.installAndRestart(); expect(shared.updater.quitAndInstall).toHaveBeenCalledOnce();
});

it("collapses concurrent checks and does not start a new download after disposal", async () => {
  const lookup = deferred<Response>(); shared.fetch.mockReturnValueOnce(lookup.promise); create();
  const checking = service.checkForUpdates({ manual: true });
  expect(await service.checkForUpdates({ manual: true })).toEqual({ kind: "checking" });
  expect(shared.fetch).toHaveBeenCalledOnce();
  service.dispose(); lookup.resolve(new Response(null, { status: 200 })); await checking;
  expect(shared.updater.checkForUpdates).not.toHaveBeenCalled();
});

it("only checks after enabling automatic updates, not after unrelated settings writes", async () => {
  vi.useFakeTimers(); settings.autoUpdate = false; create();
  await vi.advanceTimersByTimeAsync(8000); expect(shared.fetch).not.toHaveBeenCalled();
  settings.autoUpdate = true; service.onSettingsChanged(); service.onSettingsChanged();
  await vi.advanceTimersByTimeAsync(1); expect(shared.fetch).toHaveBeenCalledOnce();
  service.onSettingsChanged(); await vi.advanceTimersByTimeAsync(1); expect(shared.fetch).toHaveBeenCalledOnce();
});

it.each(["../other", "1.2.3/../../evil", "1.2.3?token=x", "https://example.test", "1.2.3-beta.1", "v1.2.3", "01.2.3"])("rejects an invalid external download version %s", version => {
  create(); expect(() => service.downloadUrlFor(version)).toThrow("Invalid stable release version");
});
