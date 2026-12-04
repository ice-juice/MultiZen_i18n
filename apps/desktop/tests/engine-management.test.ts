import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { EngineRegistry } from "../src/main/engineRegistry";
import { EngineUpdateService } from "../src/main/EngineUpdateService";

const state = vi.hoisted(() => ({ userData: "", fetch: vi.fn(), request: vi.fn(), pkgman: vi.fn() }));
vi.mock("electron", () => ({ app: { getPath: () => state.userData }, net: {} }));
vi.mock("../src/main/AppNetwork", () => ({ appFetch: state.fetch, appRequest: state.request }));
vi.mock("camoufox-js/dist/pkgman.js", () => { state.pkgman(); return { launchPath: vi.fn() }; });

beforeEach(async () => {
  vi.clearAllMocks();
  state.userData = await mkdtemp(join(tmpdir(), "multizen-engine-test-"));
  state.fetch.mockRejectedValue(new Error("offline"));
});
afterEach(async () => { vi.useRealTimers(); await rm(state.userData, { recursive: true, force: true }); });

async function file(path: string, contents = "fixture, never executed"): Promise<void> {
  await mkdir(dirname(path), { recursive: true }); await writeFile(path, contents);
}
async function cache({ cloakBinary = true, camoufoxBinary = true, release = "beta.30" } = {}) {
  const cloakDir = join(state.userData, "chromium", "cloakbrowser");
  await file(join(cloakDir, "current.json"), JSON.stringify({ version: "146.0.7680.177.4", binaryRelative: "chrome.exe" }));
  if (cloakBinary) await file(join(cloakDir, "146.0.7680.177.4", "chrome.exe"));
  const camoufoxDir = join(state.userData, "camoufox");
  await file(join(camoufoxDir, "version.json"), JSON.stringify({ version: "152.0.4", release }));
  if (camoufoxBinary) await file(join(camoufoxDir, process.platform === "win32" ? "camoufox.exe" : process.platform === "darwin" ? "Camoufox.app/Contents/MacOS/camoufox" : "camoufox-bin"));
}

describe("local engine discovery and explicit installation", () => {
  it("leaves a cold offline install missing, including scheduled automatic updates", async () => {
    const registry = new EngineRegistry();
    await registry.initialize();
    expect(registry.getStatus("cloakbrowser")).toEqual({ kind: "missing" });
    expect(registry.getStatus("camoufox")).toEqual({ kind: "missing" });
    vi.useFakeTimers();
    const updater = new EngineUpdateService({ bootstrap: registry.getChromiumBootstrap("cloakbrowser"), getSettings: () => ({ engineAutoUpdate: true }) as never });
    updater.init();
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    updater.dispose();
    expect(state.fetch).not.toHaveBeenCalled();
    expect(state.request).not.toHaveBeenCalled();
    expect(state.pkgman).not.toHaveBeenCalled();
  });

  it("discovers both installed versions before any launch and on the next app instance", async () => {
    await cache();
    for (let restart = 0; restart < 2; restart++) {
      const registry = new EngineRegistry();
      await registry.initialize();
      expect(registry.getStatus("cloakbrowser")).toMatchObject({ kind: "ready", version: "146.0.7680.177.4" });
      expect(registry.getStatus("camoufox")).toMatchObject({ kind: "ready", version: "152.0.4-beta.30" });
    }
    expect(state.fetch).not.toHaveBeenCalled();
    expect(state.pkgman).not.toHaveBeenCalled();
  });

  it("does not treat metadata without binaries as installed or auto-download a replacement", async () => {
    await cache({ cloakBinary: false, camoufoxBinary: false });
    const registry = new EngineRegistry(); await registry.initialize();
    expect(registry.getStatus("cloakbrowser").kind).toBe("missing");
    expect(registry.getStatus("camoufox").kind).toBe("missing");
    const updater = new EngineUpdateService({ bootstrap: registry.getChromiumBootstrap("cloakbrowser"), getSettings: () => ({ engineAutoUpdate: true }) as never });
    await updater.updateNow();
    expect(state.fetch).not.toHaveBeenCalled();
  });

  it("rejects a Camoufox cache that does not match the verified pin without importing its downloader", async () => {
    await cache({ release: "beta.29" });
    const registry = new EngineRegistry(); await registry.initialize();
    expect(registry.getStatus("camoufox").kind).toBe("missing");
    expect(state.pkgman).not.toHaveBeenCalled();
  });

  it("collapses explicit downloads, preserves progress during discovery, and permits retry after failure", async () => {
    const registry = new EngineRegistry(); await registry.initialize();
    let reject!: (error: Error) => void;
    state.fetch.mockReturnValueOnce(new Promise((_resolve, no) => { reject = no; }));
    const first = registry.ensure("cloakbrowser");
    const second = registry.ensure("cloakbrowser");
    const results = Promise.allSettled([first, second]);
    await vi.waitFor(() => expect(state.fetch).toHaveBeenCalledTimes(1));
    expect((await registry.get("cloakbrowser").probe()).kind).toBe("fetching-manifest");
    expect(registry.getStatus("camoufox").kind).toBe("missing");
    reject(new Error("offline"));
    expect((await results).every(r => r.status === "rejected")).toBe(true);
    expect(registry.getStatus("cloakbrowser").kind).toBe("error");
    await expect(registry.ensure("cloakbrowser")).rejects.toThrow("offline");
    expect(state.fetch).toHaveBeenCalledTimes(2);
  });
});
