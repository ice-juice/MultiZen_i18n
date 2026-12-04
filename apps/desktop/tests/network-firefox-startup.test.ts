import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({ launch: vi.fn() }));
vi.mock("camoufox-js", () => ({ launchOptions: vi.fn(async () => ({ executablePath: "fixture/camoufox.exe" })) }));
vi.mock("../src/main/search/camoufoxSearch", () => ({
  prepareCamoufoxSearch: vi.fn(async () => ({ result: { state: "unmanaged" }, finish: async () => ({ state: "unmanaged" }) })),
  resolveAdoptedCamoufoxSearchCandidate: vi.fn(async () => undefined),
  assertCamoufoxSearchLaunchPath: vi.fn(),
}));
vi.mock("playwright-core", () => ({ firefox: { launchPersistentContext: f.launch } }));
import { FirefoxBrowserDriver } from "../src/main/FirefoxBrowserDriver";
function fixture() {
  let finish!: () => void;
  const initial = new Promise<void>((r) => {
    finish = r;
  });
  const page = {
    goto: vi
      .fn()
      .mockImplementationOnce(() => initial)
      .mockResolvedValue(undefined),
    isClosed: vi.fn(() => false),
    url: () => "http://fixture.invalid/",
  };
  const ctx = Object.assign(new EventEmitter(), {
    pages: () => [page],
    close: vi.fn(async () => {
      ctx.emit("close");
    }),
  });
  f.launch.mockResolvedValue(ctx);
  const driver = new FirefoxBrowserDriver({
    profileManager: {
      get: () => ({ id: "p", name: "P", startUrl: "about:blank" }),
      markOpened: vi.fn(),
    } as any,
    browserDataDir: () => "fixture-unused",
  });
  return { driver, page, ctx, finish };
}
it("does not expose a launched driver while its initial navigation could cancel the next command", async () => {
  const { driver, page, finish } = fixture();
  let complete = false;
  const launch = driver.launch("p").then((v) => {
    complete = true;
    return v;
  });
  await vi.waitFor(() => expect(page.goto).toHaveBeenCalled());
  expect(complete).toBe(false);
  expect(page.goto).toHaveBeenCalledWith("about:blank", {
    waitUntil: "domcontentloaded",
    timeout: 15000,
  });
  finish();
  await launch;
  await driver.navigate("p", "http://fixture.invalid/");
  expect(page.goto).toHaveBeenCalledTimes(2);
  await driver.closeAll();
});
it("does not register a running environment when the user closes during initial navigation", async () => {
  const { driver, page, ctx, finish } = fixture();
  const launch = driver.launch("p");
  const failed = expect(launch).rejects.toThrow("Browser closed during startup");
  await vi.waitFor(() => expect(page.goto).toHaveBeenCalled());
  page.isClosed.mockReturnValue(true);
  finish();
  await failed;
  expect(driver.isRunning("p")).toBe(false);
  expect(ctx.close).toHaveBeenCalled();
});
