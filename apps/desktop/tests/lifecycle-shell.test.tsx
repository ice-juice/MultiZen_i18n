// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import i18n from "../src/renderer/src/i18n";
import { resources } from "../src/shared/i18n/resources";
import { Settings } from "../src/renderer/src/components/screens/Settings";

vi.mock("../src/renderer/src/components/atoms/Cube", () => ({ Cube: () => null }));
// Lifecycle settings are the scope of this suite. LanguageProvider/selector
// authority is covered by i18n-provider and shell-language-settings suites.
vi.mock("../src/renderer/src/components/screens/LanguageSwitcher", () => ({ LanguageSwitcher: () => null }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
let settings: Record<string, unknown>;
let settingsGet: ReturnType<typeof vi.fn>;
let settingsUpdate: ReturnType<typeof vi.fn>;
let startupGet: ReturnType<typeof vi.fn>;
let startupSet: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  settings = { uiLanguage: "en", closeToTray: false, autoUpdate: true, engineAutoUpdate: true, usageReporting: false, mcpHttpEnabled: false, mcpHttpPort: 7777, browserEngine: "cloakbrowser" };
  settingsGet = vi.fn(async () => settings);
  settingsUpdate = vi.fn(async (patch) => { settings = { ...settings, ...patch }; return settings; });
  startupGet = vi.fn().mockResolvedValue({ supported: true, enabled: false });
  startupSet = vi.fn(async (enabled) => ({ supported: true, enabled }));
  Object.defineProperty(window, "multizen", { configurable: true, value: {
    jev: {
      status: vi.fn().mockResolvedValue({ model: "jev-1.14.0", network: { available: true },
        credential: { configured: false, readable: false, credentialRevision: "missing", lastTest: null },
        rules: { factory_version: "test", source_revision: null, accepted_user_revision: null, validation_status: "missing",
          effective_for: "new_jobs", using_last_valid: false, jev_available: true, user_rules_bytes: 0, error: null, factory_document: "Factory rules", factory_readonly: true } }),
      onChanged: vi.fn().mockReturnValue(vi.fn()),
    },
    settings: { get: settingsGet, update: settingsUpdate },
    startup: { get: startupGet, set: startupSet },
    system: { info: vi.fn().mockResolvedValue({ platform: "win32", appVersion: "1" }) },
    update: { status: vi.fn().mockResolvedValue({ kind: "idle" }), lastChecked: vi.fn().mockResolvedValue(0), onStatus: vi.fn().mockReturnValue(vi.fn()) },
    engine: { transferStatus: vi.fn().mockResolvedValue({ kind: "idle" }), onTransferStatus: vi.fn(() => () => {}), exportPackage: vi.fn(), importPackage: vi.fn(), status: vi.fn().mockResolvedValue({ kind: "ready", version: "123" }), onDownloadStatus: vi.fn().mockReturnValue(vi.fn()) },
    chromium: { status: vi.fn().mockResolvedValue({ kind: "ready", version: "123" }), onStatus: vi.fn().mockReturnValue(vi.fn()) },
    engineUpdate: { status: vi.fn().mockResolvedValue({ kind: "idle" }), onStatus: vi.fn().mockReturnValue(vi.fn()) },
    sandbox: { status: vi.fn().mockResolvedValue({ state: "n/a" }) },
  } });
});
afterEach(cleanup);

async function mount() {
  await act(async () => render(<I18nextProvider i18n={i18n}><Settings onImport={vi.fn()} /></I18nextProvider>));
}
function traySwitch() { return screen.getByRole("checkbox", { name: resources.en.settings.lifecycle.closeToTray }) as HTMLInputElement; }
function startupSwitch() { return screen.getByRole("checkbox", { name: resources.en.settings.lifecycle.startAtLogin }) as HTMLInputElement; }

describe("independent tray and login startup settings", () => {
  it("allows tray preference changes while the independent OS startup query is pending", async () => {
    const reading = deferred<{ supported: boolean; enabled: boolean }>();
    startupGet.mockReturnValueOnce(reading.promise);
    await mount();
    expect(startupSwitch().disabled).toBe(true);
    expect(traySwitch().disabled).toBe(false);
    fireEvent.click(traySwitch());
    await waitFor(() => expect(traySwitch().checked).toBe(true));
    expect(settingsUpdate).toHaveBeenCalledExactlyOnceWith({ closeToTray: true });
    expect(startupSet).not.toHaveBeenCalled();
    await act(async () => reading.resolve({ supported: true, enabled: false }));
    expect(startupSwitch().checked).toBe(false);
    expect(startupSwitch().disabled).toBe(false);
  });

  it("keeps the confirmed tray value until persistence completes and suppresses duplicate clicks", async () => {
    const write = deferred<Record<string, unknown>>();
    settingsUpdate.mockReturnValueOnce(write.promise);
    await mount();
    fireEvent.click(traySwitch());
    expect(traySwitch().checked).toBe(false);
    expect(traySwitch().disabled).toBe(true);
    fireEvent.click(traySwitch());
    expect(settingsUpdate).toHaveBeenCalledTimes(1);
    await act(async () => write.resolve({ ...settings, closeToTray: true }));
    expect(traySwitch().checked).toBe(true);
    expect(traySwitch().disabled).toBe(false);
    expect(startupSwitch().checked).toBe(false);
  });

  it("shows a tray creation failure without claiming the preference changed and retranslates the error", async () => {
    settingsUpdate.mockRejectedValueOnce({ errorCode: "TRAY_UNAVAILABLE", message: "sensitive diagnostic" });
    await mount();
    fireEvent.click(traySwitch());
    await screen.findByText(resources.en.errors.TRAY_UNAVAILABLE);
    expect(traySwitch().checked).toBe(false);
    expect(settingsGet).toHaveBeenCalledTimes(2);
    await act(async () => { await i18n.changeLanguage("zh-TW"); });
    expect(screen.getByText(resources["zh-TW"].errors.TRAY_UNAVAILABLE)).toBeTruthy();
    expect(screen.queryByText("sensitive diagnostic")).toBeNull();
    expect(startupGet).toHaveBeenCalledTimes(1);
  });

  it("sets OS startup independently and never persists a fictitious startAtLogin setting", async () => {
    const write = deferred<{ supported: boolean; enabled: boolean }>();
    startupSet.mockReturnValueOnce(write.promise);
    await mount();
    fireEvent.click(startupSwitch());
    expect(startupSwitch().checked).toBe(false);
    expect(startupSwitch().disabled).toBe(true);
    fireEvent.click(startupSwitch());
    expect(startupSet).toHaveBeenCalledExactlyOnceWith(true);
    expect(settingsUpdate).not.toHaveBeenCalled();
    await act(async () => write.resolve({ supported: true, enabled: true }));
    expect(startupSwitch().checked).toBe(true);
    expect(traySwitch().checked).toBe(false);
  });

  it("displays OS readback mismatch without optimistic success", async () => {
    startupSet.mockResolvedValueOnce({ supported: true, enabled: false, errorCode: "STARTUP_READBACK_MISMATCH" });
    await mount();
    fireEvent.click(startupSwitch());
    await screen.findByText(resources.en.errors.STARTUP_READBACK_MISMATCH);
    expect(startupSwitch().checked).toBe(false);
    expect(settingsUpdate).not.toHaveBeenCalled();
  });

  it("disables unknown startup state until retry successfully reads OS authority", async () => {
    startupGet.mockRejectedValueOnce(new Error("unreadable"));
    await mount();
    expect(startupSwitch().disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe(resources.en.errors.STARTUP_READ_FAILED);
    startupGet.mockResolvedValueOnce({ supported: true, enabled: true });
    fireEvent.click(screen.getByRole("button", { name: resources.en.settings.lifecycle.retry }));
    await waitFor(() => expect(startupSwitch().disabled).toBe(false));
    expect(startupSwitch().checked).toBe(true);
    expect(startupSet).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reads after a lost write reply without retrying the mutation", async () => {
    startupSet.mockRejectedValueOnce(new Error("reply lost"));
    startupGet.mockResolvedValueOnce({ supported: true, enabled: false }).mockResolvedValueOnce({ supported: true, enabled: true });
    await mount();
    fireEvent.click(startupSwitch());
    await waitFor(() => expect(startupSwitch().checked).toBe(true));
    expect(startupSet).toHaveBeenCalledTimes(1);
    expect(startupGet).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("requires explicit retry after a lost write reply and failed authority read", async () => {
    startupSet.mockRejectedValueOnce(new Error("reply lost"));
    startupGet.mockResolvedValueOnce({ supported: true, enabled: false }).mockRejectedValueOnce(new Error("unreadable"));
    await mount();
    fireEvent.click(startupSwitch());
    await screen.findByText(resources.en.errors.STARTUP_READ_FAILED);
    expect(startupSwitch().disabled).toBe(true);
    expect(startupSwitch().checked).toBe(false);
    fireEvent.click(startupSwitch());
    expect(startupSet).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: resources.en.settings.lifecycle.retry })).toBeTruthy();
  });

  it("renders unsupported OS startup disabled while tray preference remains usable", async () => {
    startupGet.mockResolvedValueOnce({ supported: false, enabled: false, errorCode: "STARTUP_UNSUPPORTED" });
    await mount();
    expect(startupSwitch().disabled).toBe(true);
    expect(traySwitch().disabled).toBe(false);
    expect(screen.getByText(resources.en.settings.lifecycle.unsupported)).toBeTruthy();
    expect(screen.queryByRole("button", { name: resources.en.settings.lifecycle.retry })).toBeNull();
  });

  it.each(["STARTUP_READ_FAILED", "STARTUP_APPROVAL_REQUIRED"] as const)("requires rereading when the OS set response is %s", async (errorCode) => {
    startupSet.mockResolvedValueOnce({ supported: true, enabled: false, errorCode });
    await mount();
    fireEvent.click(startupSwitch());
    await screen.findByText(resources.en.errors[errorCode]);
    expect(startupSwitch().disabled).toBe(true);
    expect(screen.getByRole("button", { name: resources.en.settings.lifecycle.retry })).toBeTruthy();
    startupGet.mockResolvedValueOnce({ supported: true, enabled: true });
    fireEvent.click(screen.getByRole("button", { name: resources.en.settings.lifecycle.retry }));
    await waitFor(() => expect(startupSwitch().disabled).toBe(false));
    expect(startupSwitch().checked).toBe(true);
    expect(startupSet).toHaveBeenCalledTimes(1);
  });
});
