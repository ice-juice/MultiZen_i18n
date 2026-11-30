import { describe, it, expect, vi } from "vitest";
import { AppLifecycle, type LifecycleOptions } from "../src/main/AppLifecycle";
function fixture(overrides: Partial<LifecycleOptions> = {}) {
  const options: LifecycleOptions = {
    beginShutdown: vi.fn(), drainServices: vi.fn().mockResolvedValue(undefined),
    closeBrowsers: vi.fn().mockResolvedValue(undefined), stopTransport: vi.fn().mockResolvedValue(undefined),
    closeStore: vi.fn(), destroyTray: vi.fn(), finish: vi.fn(), forceExit: vi.fn(),
    onSlowShutdown: vi.fn().mockResolvedValue("wait"), reportFailure: vi.fn(), ...overrides,
  };
  return { life: new AppLifecycle(options), options };
}
describe("application teardown", () => {
  it("drains accepted writes before disposal, rejects new work and shares one quit", async () => {
    let finishWrite!: () => void;
    const { life, options } = fixture();
    const write = life.run(() => new Promise<void>(resolve => { finishWrite = resolve; }));
    await Promise.resolve();
    const quit = life.requestQuit();
    expect(life.requestQuit()).toBe(quit);
    await expect(life.run(() => 1)).rejects.toThrow("shutting down");
    expect(options.closeStore).not.toHaveBeenCalled();
    finishWrite(); await write; await quit;
    expect(options.closeBrowsers).toHaveBeenCalledOnce();
    expect(options.closeStore).toHaveBeenCalledOnce();
    expect(options.finish).toHaveBeenCalledExactlyOnceWith("quit");
    expect(life.canQuit).toBe(true);
  });
  it("continues independent resource cleanup after a browser close error", async () => {
    const { life, options } = fixture({ closeBrowsers: vi.fn().mockRejectedValue(new Error("private detail")) });
    await life.requestQuit("install-update");
    expect(options.reportFailure).toHaveBeenCalledExactlyOnceWith("close-browsers");
    expect(options.stopTransport).toHaveBeenCalledOnce();
    expect(options.closeStore).toHaveBeenCalledOnce();
    expect(options.finish).toHaveBeenCalledWith("install-update");
  });
  it("waits for service drain rather than disposing a database still in use", async () => {
    let release!: () => void;
    const { life, options } = fixture({ drainServices: () => new Promise<void>(resolve => { release = resolve; }) });
    const quit = life.requestQuit(); await Promise.resolve(); await Promise.resolve();
    expect(options.closeStore).not.toHaveBeenCalled();
    release(); await quit;
    expect(options.closeStore).toHaveBeenCalledOnce();
  });
  it("force exit does not later run disposal against pending writes", async () => {
    let release!: () => void;
    const { life, options } = fixture({ timeoutMs: 5, onSlowShutdown: vi.fn().mockResolvedValue("force") });
    const write = life.run(() => new Promise<void>(resolve => { release = resolve; }));
    await life.requestQuit();
    expect(options.forceExit).toHaveBeenCalledOnce();
    expect(options.closeStore).not.toHaveBeenCalled();
    release(); await write; await new Promise(resolve => setTimeout(resolve, 0));
    expect(options.closeStore).not.toHaveBeenCalled();
    expect(options.finish).not.toHaveBeenCalled();
  });
  it("session end bypasses the slow shutdown prompt and releases close interception", async () => {
    const { life, options } = fixture({ timeoutMs: 5, drainServices: () => new Promise(() => {}) });
    const quitting = life.requestQuit("session-end");
    expect(life.canQuit).toBe(true);
    await quitting;
    expect(options.onSlowShutdown).not.toHaveBeenCalled();
    expect(options.forceExit).toHaveBeenCalledOnce();
  });
  it("aborts an open slow-quit prompt as soon as accepted work finishes", async () => {
    let release!: () => void;
    let promptSignal: AbortSignal | undefined;
    const { life, options } = fixture({ timeoutMs: 5, onSlowShutdown: signal => {
      promptSignal = signal;
      release();
      return new Promise(() => {});
    } });
    void life.run(() => new Promise<void>(resolve => { release = resolve; }));
    await life.requestQuit();
    expect(promptSignal?.aborted).toBe(true);
    expect(options.finish).toHaveBeenCalledOnce();
    expect(options.forceExit).not.toHaveBeenCalled();
  });
});
