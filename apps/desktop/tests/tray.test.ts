import { beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  createImage: vi.fn(), empty: vi.fn(), construct: vi.fn(),
  tray: { isDestroyed: vi.fn(), on: vi.fn(), setToolTip: vi.fn(), setContextMenu: vi.fn(), removeAllListeners: vi.fn(), destroy: vi.fn() },
  menu: vi.fn(),
}));
vi.mock("electron", () => ({
  nativeImage: { createFromPath: electron.createImage },
  Tray: vi.fn(function (icon) { return electron.construct(icon); }),
  Menu: { buildFromTemplate: electron.menu, setApplicationMenu: vi.fn() },
}));
import { TrayService } from "../src/main/TrayService";
import { setMainLanguage } from "../src/main/i18n";
import { resources } from "../src/shared/i18n/resources";

beforeEach(() => {
  vi.resetAllMocks();
  setMainLanguage("en");
  electron.empty.mockReturnValue(false);
  electron.createImage.mockReturnValue({ isEmpty: electron.empty });
  electron.construct.mockReturnValue(electron.tray);
  electron.tray.isDestroyed.mockReturnValue(false);
  electron.menu.mockImplementation((items) => items);
});

describe("TrayService", () => {
  it("refuses an empty native image before constructing a tray", () => {
    electron.empty.mockReturnValue(true);
    const service = new TrayService({ iconPath: "missing.ico", onOpen: vi.fn(), onQuit: vi.fn() });
    expect(service.enable()).toBe(false);
    expect(service.isAvailable).toBe(false);
    expect(electron.construct).not.toHaveBeenCalled();
  });

  it("owns a single tray, restores on primary click, and has only Open and Quit actions", () => {
    const onOpen = vi.fn();
    const onQuit = vi.fn();
    const service = new TrayService({ iconPath: "tray.ico", onOpen, onQuit });
    expect(service.enable()).toBe(true);
    expect(service.enable()).toBe(true);
    expect(electron.createImage).toHaveBeenCalledExactlyOnceWith("tray.ico");
    expect(electron.construct).toHaveBeenCalledTimes(1);
    expect(electron.tray.on).toHaveBeenCalledExactlyOnceWith("click", onOpen);
    electron.tray.on.mock.calls[0]![1]();
    expect(onOpen).toHaveBeenCalledTimes(1);
    const menu = electron.menu.mock.lastCall![0];
    expect(menu).toEqual([{ label: resources.en.native.tray.open, click: onOpen }, { label: resources.en.native.tray.quit, click: onQuit }]);
    menu[1].click();
    expect(onQuit).toHaveBeenCalledTimes(1);
  });

  it("refreshes all three languages without replacing the tray or stacking listeners", () => {
    const onOpen = vi.fn();
    const onQuit = vi.fn();
    const service = new TrayService({ iconPath: "tray.ico", onOpen, onQuit });
    service.enable();
    for (const language of ["en", "zh-CN", "zh-TW"] as const) {
      setMainLanguage(language);
      service.refresh();
      expect(electron.tray.setToolTip).toHaveBeenLastCalledWith(resources[language].native.tray.tooltip);
      expect(electron.menu.mock.lastCall![0]).toEqual([{ label: resources[language].native.tray.open, click: onOpen }, { label: resources[language].native.tray.quit, click: onQuit }]);
    }
    expect(electron.construct).toHaveBeenCalledTimes(1);
    expect(electron.tray.on).toHaveBeenCalledTimes(1);
  });

  it("reports creation failure without invoking application quit", () => {
    electron.construct.mockImplementationOnce(() => { throw new Error("native tray unavailable"); });
    const onQuit = vi.fn();
    const service = new TrayService({ iconPath: "tray.ico", onOpen: vi.fn(), onQuit });
    expect(service.enable()).toBe(false);
    expect(service.isAvailable).toBe(false);
    expect(onQuit).not.toHaveBeenCalled();
  });

  it("disposes a partially configured tray so callers cannot hide behind a broken icon", () => {
    electron.tray.setContextMenu.mockImplementationOnce(() => { throw new Error("menu failed"); });
    const service = new TrayService({ iconPath: "tray.ico", onOpen: vi.fn(), onQuit: vi.fn() });
    expect(service.enable()).toBe(false);
    expect(service.isAvailable).toBe(false);
    expect(electron.tray.removeAllListeners).toHaveBeenCalledTimes(1);
    expect(electron.tray.destroy).toHaveBeenCalledTimes(1);
    expect(service.enable()).toBe(true);
  });

  it("destroy is idempotent and continues disposal if native listener cleanup fails", () => {
    const service = new TrayService({ iconPath: "tray.ico", onOpen: vi.fn(), onQuit: vi.fn() });
    service.enable();
    electron.tray.removeAllListeners.mockImplementationOnce(() => { throw new Error("native disposed"); });
    expect(() => { service.destroy(); service.destroy(); service.refresh(); }).not.toThrow();
    expect(service.isAvailable).toBe(false);
    expect(electron.tray.destroy).toHaveBeenCalledTimes(1);
  });
});
