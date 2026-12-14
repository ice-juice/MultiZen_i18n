import { afterEach, describe, expect, it, vi } from "vitest";
import { chromiumStartupBudgetMs, waitForCdpSessionReady } from "../src/main/cdpReadiness";

afterEach(() => vi.restoreAllMocks());

function clockedEndpoint(endpointAt: number, pageAt: number) {
  let now = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const connect = vi.fn(async () => {});
  const fetch = vi.fn(async (url: string) => ({
    ok: now >= endpointAt,
    json: async () => url.endsWith("/list") && now >= pageAt ? [{ type: "page" }] : [],
  }));
  const sleep = vi.fn(async (ms: number) => { now += ms; });
  return { session: { connect }, deps: { fetch, sleep }, elapsed: () => now };
}

describe("native Chromium startup readiness", () => {
  it.each(["darwin", "win32"])("allows %s endpoint and page cold starts within one 60 second window", async (platform) => {
    const run = clockedEndpoint(18000, 42000);
    await waitForCdpSessionReady(9222, run.session, chromiumStartupBudgetMs(platform), run.deps);
    expect(run.elapsed()).toBe(42000);
    expect(run.session.connect).toHaveBeenCalledTimes(1);
  });

  it("keeps the existing Linux startup window and never attaches before endpoint readiness", async () => {
    const run = clockedEndpoint(18000, 18000);
    await expect(waitForCdpSessionReady(9222, run.session, chromiumStartupBudgetMs("linux"), run.deps))
      .rejects.toThrow("CDP /json/version not ready");
    expect(run.elapsed()).toBe(15000);
    expect(run.session.connect).not.toHaveBeenCalled();
  });

  it("does not reset the deadline when a late endpoint becomes ready", async () => {
    const run = clockedEndpoint(58000, 61000);
    await expect(waitForCdpSessionReady(9222, run.session, chromiumStartupBudgetMs("darwin"), run.deps))
      .rejects.toThrow("No CDP page target");
    expect(run.elapsed()).toBe(60000);
    expect(run.session.connect).not.toHaveBeenCalled();
  });

  it("keeps failed connection attempts inside the same total window", async () => {
    const run = clockedEndpoint(58000, 59000);
    run.session.connect.mockRejectedValue(new Error("not attached"));
    await expect(waitForCdpSessionReady(9222, run.session, chromiumStartupBudgetMs("darwin"), run.deps))
      .rejects.toThrow("CDP connect/attach failed");
    expect(run.elapsed()).toBe(60000);
    expect(run.session.connect).toHaveBeenCalledTimes(5);
  });
});
