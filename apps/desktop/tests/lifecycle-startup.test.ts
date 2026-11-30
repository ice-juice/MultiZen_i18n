import { describe, expect, it, vi } from "vitest";
import type { LaunchItems, Settings } from "electron";
import { STARTUP_ARGUMENT, StartupService } from "../src/main/StartupService";

const executable = "C:\\MultiZen Test\\MultiZen.exe";
const acceptanceName = "MultiZen.Acceptance-8c884d4a-68d3-4b55-82b0-bcc28d357a7b";
function fixture(platform: NodeJS.Platform = "win32", isPackaged = true, name?: string) {
  let entries: LaunchItems[] = [];
  let macEnabled = false;
  const app = {
    isPackaged,
    getLoginItemSettings: vi.fn(() => ({ openAtLogin: platform === "win32" ? entries.length > 0 : macEnabled, launchItems: entries })),
    setLoginItemSettings: vi.fn((settings: Settings) => {
      if (platform === "win32") {
        entries = entries.filter(item => item.name !== settings.name);
        if (settings.openAtLogin) entries.push({ name: settings.name!, path: settings.path!, args: settings.args!, enabled: settings.enabled!, scope: "user" });
      } else macEnabled = !!settings.openAtLogin;
    }),
  };
  const service = new StartupService({ app, platform, execPath: executable, argv: [], acceptanceName: name });
  return { app, service, entries: () => entries, setEntries: (value: LaunchItems[]) => { entries = value; } };
}

describe("OS-owned login startup preference", () => {
  it("does not register at construction or get, enables/disables the exact Windows path and arguments", async () => {
    const { service, app } = fixture();
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    expect(service.get()).toEqual({ supported: true, enabled: false });
    expect(await service.set(true)).toEqual({ supported: true, enabled: true });
    expect(app.getLoginItemSettings).toHaveBeenLastCalledWith({ path: executable, args: [STARTUP_ARGUMENT] });
    expect(app.setLoginItemSettings).toHaveBeenLastCalledWith({ path: executable, args: [STARTUP_ARGUMENT], name: "MultiZen", openAtLogin: true, enabled: true });
    expect(await service.set(false)).toEqual({ supported: true, enabled: false });
    expect(app.setLoginItemSettings).toHaveBeenLastCalledWith({ path: executable, args: [STARTUP_ARGUMENT], name: "MultiZen", openAtLogin: false, enabled: false });
  });
  it.each([null, undefined, 1, 0, "true", {}, []])("rejects non-boolean %j without any OS call", async value => {
    const { service, app } = fixture();
    expect(await service.set(value)).toMatchObject({ errorCode: "STARTUP_INVALID_VALUE" });
    expect(app.getLoginItemSettings).not.toHaveBeenCalled();
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
  });
  it("observes Task Manager disabling on every read and can explicitly re-enable", async () => {
    const { service, entries } = fixture();
    await service.set(true);
    entries()[0]!.enabled = false;
    expect(service.get()).toEqual({ supported: true, enabled: false });
    expect(await service.set(true)).toEqual({ supported: true, enabled: true });
  });
  it("does not mistake another name, args, path or machine entry for its own", () => {
    const { service, setEntries } = fixture();
    const own = { name: "MultiZen", path: executable, args: [STARTUP_ARGUMENT], enabled: true, scope: "user" };
    for (const changed of [{ name: acceptanceName }, { args: ["unexpected-positional-argument"] }, { path: "C:\\Other\\MultiZen.exe" }, { scope: "machine" }]) {
      setEntries([{ ...own, ...changed }]);
      expect(service.get().enabled).toBe(false);
    }
    setEntries([{ ...own, path: executable.toUpperCase() }]);
    expect(service.get().enabled).toBe(true);
  });
  it("accepts Electron 33 Windows native switch omission and false openAtLogin", () => {
    const { service, app } = fixture("win32", false, acceptanceName);
    app.getLoginItemSettings.mockReturnValue({ openAtLogin: false, launchItems: [{ name: acceptanceName, path: executable, args: [], scope: "user", enabled: true }] });
    expect(service.get()).toEqual({ supported: true, enabled: true });
  });
  it("removes an externally disabled registration on explicit disabling", async () => {
    const { service, entries } = fixture();
    await service.set(true);
    entries()[0]!.enabled = false;
    expect((await service.set(false)).enabled).toBe(false);
    expect(entries()).toEqual([]);
  });
  it("does not write when the OS state cannot be read", async () => {
    const { service, app } = fixture();
    app.getLoginItemSettings.mockImplementation(() => { throw new Error(executable); });
    expect(await service.set(true)).toEqual({ supported: true, enabled: false, errorCode: "STARTUP_READ_FAILED" });
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
  });
  it("returns readback mismatch when the OS does not apply a write", async () => {
    const { service, app } = fixture();
    app.setLoginItemSettings.mockImplementation(() => {});
    expect(await service.set(true)).toEqual({ supported: true, enabled: false, errorCode: "STARTUP_READBACK_MISMATCH" });
  });
  it("does not expose exception paths when readback fails after a write", async () => {
    const { service, app } = fixture();
    app.getLoginItemSettings.mockReturnValueOnce({ openAtLogin: false, launchItems: [] }).mockImplementation(() => { throw new Error(executable); });
    expect(await service.set(true)).toEqual({ supported: true, enabled: false, errorCode: "STARTUP_READ_FAILED" });
    expect(app.setLoginItemSettings).toHaveBeenCalledOnce();
  });
  it("reobserves native write failure and never returns its diagnostic", async () => {
    const { service, app } = fixture();
    app.setLoginItemSettings.mockImplementation(() => { throw new Error(executable); });
    expect(await service.set(true)).toEqual({ supported: true, enabled: false, errorCode: "STARTUP_WRITE_FAILED" });
  });
  it("keeps read failure unknown when a thrown write cannot be reconciled", async () => {
    const { service, app } = fixture();
    app.getLoginItemSettings.mockReturnValueOnce({ openAtLogin: false, launchItems: [] }).mockImplementation(() => { throw new Error(executable); });
    app.setLoginItemSettings.mockImplementation(() => { throw new Error("write reply unavailable"); });
    expect(await service.set(true)).toEqual({ supported: true, enabled: false, errorCode: "STARTUP_READ_FAILED" });
  });
  it("keeps plain development and Linux unsupported without touching native APIs", async () => {
    for (const [platform, packaged] of [["win32", false], ["darwin", false], ["linux", true]] as const) {
      const { service, app } = fixture(platform, packaged);
      expect(await service.set(true)).toEqual({ supported: false, enabled: false, errorCode: "STARTUP_UNSUPPORTED" });
      expect(app.getLoginItemSettings).not.toHaveBeenCalled();
      expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    }
  });
  it("permits only UUID-prefixed Windows acceptance registration and leaves production identity alone", async () => {
    const { service, app, setEntries, entries } = fixture("win32", false, acceptanceName);
    setEntries([{ name: "MultiZen", path: executable, args: [STARTUP_ARGUMENT], enabled: true, scope: "user" }]);
    expect(service.get().enabled).toBe(false);
    expect((await service.set(true)).enabled).toBe(true);
    expect(app.setLoginItemSettings).toHaveBeenLastCalledWith(expect.objectContaining({ name: acceptanceName }));
    await service.set(false);
    expect(entries().map(entry => entry.name)).toEqual(["MultiZen"]);
    const mac = fixture("darwin", true, acceptanceName);
    expect((await mac.service.set(true)).supported).toBe(false);
    expect(mac.app.setLoginItemSettings).not.toHaveBeenCalled();
  });
  it.each(["MultiZen", "", "Other.Acceptance-8c884d4a-68d3-4b55-82b0-bcc28d357a7b", "MultiZen.Acceptance-not-a-uuid", `${acceptanceName} suffix`])("rejects unsafe acceptance name %s", name => {
    expect(() => fixture("win32", false, name)).toThrow("Invalid isolated startup acceptance name");
  });
  it("uses macOS native main app settings without Windows keys", async () => {
    const { service, app } = fixture("darwin");
    expect((await service.set(true)).enabled).toBe(true);
    expect(app.setLoginItemSettings).toHaveBeenLastCalledWith({ openAtLogin: true });
    expect(app.getLoginItemSettings).toHaveBeenLastCalledWith(undefined);
    expect((await service.set(false)).enabled).toBe(false);
  });
  it("does not report a macOS pending approval as enabled", () => {
    const { service, app } = fixture("darwin");
    app.getLoginItemSettings.mockReturnValue({ openAtLogin: true, launchItems: [], status: "requires-approval" } as ReturnType<typeof app.getLoginItemSettings>);
    expect(service.get()).toEqual({ supported: true, enabled: false, errorCode: "STARTUP_APPROVAL_REQUIRED" });
  });
  it("detects only the exact startup argument without registering anything", () => {
    const { app } = fixture();
    expect(new StartupService({ app, argv: ["app", STARTUP_ARGUMENT] }).onStartup).toBe(true);
    expect(new StartupService({ app, argv: ["app", `${STARTUP_ARGUMENT}=true`] }).onStartup).toBe(false);
    expect(app.getLoginItemSettings).not.toHaveBeenCalled();
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
  });
  it("recognizes a packaged macOS native login launch without a Windows flag", () => {
    const { app } = fixture("darwin");
    app.getLoginItemSettings.mockReturnValue({ openAtLogin: true, launchItems: [], wasOpenedAtLogin: true } as ReturnType<typeof app.getLoginItemSettings>);
    const service = new StartupService({ app, platform: "darwin", argv: [] });
    expect(service.onStartup).toBe(true);
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
  });
  it("does not hide macOS normal launches when the native login observation throws", () => {
    const { app } = fixture("darwin");
    app.getLoginItemSettings.mockImplementation(() => { throw new Error("native read failed"); });
    expect(new StartupService({ app, platform: "darwin", argv: [] }).onStartup).toBe(false);
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
  });
  it("does not query unsupported macOS development or Linux for login launch facts", () => {
    for (const [platform, isPackaged] of [["darwin", false], ["linux", true]] as const) {
      const { app } = fixture(platform, isPackaged);
      app.getLoginItemSettings.mockClear();
      expect(new StartupService({ app, platform, argv: [] }).onStartup).toBe(false);
      expect(app.getLoginItemSettings).not.toHaveBeenCalled();
    }
  });
});
