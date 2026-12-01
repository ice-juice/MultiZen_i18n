import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AutomationJournal } from "../src/main/automation/AutomationJournal";

const network = vi.hoisted(() => ({ fetch: vi.fn(), setProxy: vi.fn(async () => {}), closeAllConnections: vi.fn(async () => {}) }));
vi.mock("electron-updater", () => ({ default: { autoUpdater: { netSession: network } } }));
vi.mock("electron", () => ({ net: { request: vi.fn() }, session: { fromPartition: vi.fn() } }));
vi.mock("electron-updater/out/electronHttpExecutor.js", () => ({ ElectronHttpExecutor: class {} }));
import { applyAppProxy, initializeAppProxy, applicationNetworkState } from "../src/main/AppNetwork";

const directories: string[] = [];
const journals: AutomationJournal[] = [];
const DAY = 24 * 60 * 60_000;
const oldScope = { profileId: "p", serviceGeneration: "old-service", launchGeneration: "old-launch", tabId: "old-tab" };
function database() { const dir = mkdtempSync(join(tmpdir(), "multizen-audit-")); directories.push(dir); return join(dir, "journal.db"); }
function open(generation: string, path: string, options: { now: () => number; maxOperations: number; maxActions?: number }) {
  const journal = new AutomationJournal(generation, path, options); journals.push(journal); return journal;
}
beforeEach(async () => { network.setProxy.mockReset().mockResolvedValue(undefined); await applyAppProxy({ appProxyMode: "direct", appProxyUrl: "" }); });
afterEach(() => {
  for (const journal of journals.splice(0)) journal.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("implementation completion audit: durable retention and route availability", () => {
  it("expired settled history from an older service can reclaim capacity for ordinary automation", () => {
    const path = database(); let now = 0;
    const first = open("old-service", path, { now: () => now, maxOperations: 1 });
    const old = first.accept(oldScope, "old-request", "browser_batch", []).record;
    const action = first.dispatch(old.id, "click"); first.settle(action.id, "completed"); first.finish(old.id, "succeeded"); first.close();
    now = 8 * DAY;
    const restarted = open("new-service", path, { now: () => now, maxOperations: 1 });
    expect(() => restarted.accept({ ...oldScope, serviceGeneration: "new-service", launchGeneration: "new-launch" }, "new-request", "browser_batch", []))
      .not.toThrow();
  });

  it("retention never evicts an unresolved action to admit another request", () => {
    const path = database(); let now = 0;
    const first = open("old-service", path, { now: () => now, maxOperations: 1 });
    const old = first.accept(oldScope, "unknown", "browser_batch", []).record;
    const action = first.dispatch(old.id, "click"); first.close();
    now = 8 * DAY;
    const restarted = open("new-service", path, { now: () => now, maxOperations: 1 });
    expect(restarted.unresolved("p")[0]?.id).toBe(action.id);
    expect(() => restarted.accept({ ...oldScope, serviceGeneration: "new-service" }, "new", "browser_batch", [])).toThrow("JOURNAL_CAPACITY");
    expect(restarted.get(old.id)?.state).toBe("outcome_unknown");
  });

  it("current-service request identity survives seven days even if detailed results expire", () => {
    let now = 0;
    const journal = open("old-service", database(), { now: () => now, maxOperations: 1 });
    const old = journal.accept(oldScope, "same", "browser_batch", []).record;
    journal.finish(old.id, "succeeded"); now = 8 * DAY;
    expect(journal.accept(oldScope, "same", "browser_batch", []).record.id).toBe(old.id);
    expect(() => journal.accept(oldScope, "new", "browser_batch", [])).toThrow("JOURNAL_CAPACITY");
  });

  it("a rejected route application is unavailable until a later successful configuration", async () => {
    network.setProxy.mockRejectedValueOnce(new Error("synthetic Electron proxy failure"));
    await expect(applyAppProxy({ appProxyMode: "manual", appProxyUrl: "http://127.0.0.1:18881" })).rejects.toThrow();
    expect(applicationNetworkState().available).toBe(false);
    await applyAppProxy({ appProxyMode: "direct", appProxyUrl: "" });
    expect(applicationNetworkState().available).toBe(true);
  });

  it("damaged persisted manual settings are not advertised as a ready network route", async () => {
    await initializeAppProxy({ appProxyMode: "manual", appProxyUrl: "" });
    expect(network.setProxy).toHaveBeenLastCalledWith({ mode: "fixed_servers", proxyRules: "http://127.0.0.1:1", proxyBypassRules: "<-loopback>" });
    expect(applicationNetworkState().available).toBe(false);
  });
});
