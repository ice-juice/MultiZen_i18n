import { changeControl, selectionValue } from "./fixtures/select-control";
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Settings } from "../src/renderer/src/components/screens/Settings";
import { LanguageProvider } from "../src/renderer/src/i18n/LanguageProvider";
import type { LanguageSnapshot } from "../src/shared/i18n/types";
import { resources } from "../src/shared/i18n/resources";

vi.mock("../src/renderer/src/components/atoms/Cube", () => ({ Cube: () => null }));
afterEach(cleanup);

it("Settings follows external language events and cannot overwrite language through an unrelated stale settings save", async () => {
  let snapshot: LanguageSnapshot = { preference: "en", resolvedLanguage: "en", systemLocale: "en-US", revision: 1 };
  let languageListener!: (snapshot: LanguageSnapshot) => void;
  const offLanguage = vi.fn();
  const languageApi = {
    get: vi.fn(async () => snapshot),
    set: vi.fn(async () => snapshot),
    onChanged: vi.fn((callback) => { languageListener = callback; return offLanguage; }),
  };
  const oldSettings = { uiLanguage: "en", autoUpdate: true, engineAutoUpdate: true, usageReporting: false, mcpHttpEnabled: false, mcpHttpPort: 7777, browserEngine: "cloakbrowser" };
  const settingsGet = vi.fn().mockResolvedValue(oldSettings);
  const settingsUpdate = vi.fn(async (patch) => ({ ...oldSettings, ...patch }));
  const off = vi.fn();
  const updateStatus = vi.fn().mockResolvedValue({ kind: "error", message: "https://user:secret@example.test/?token=secret" });
  const updateOnStatus = vi.fn().mockReturnValue(off);
  const chromiumOnStatus = vi.fn().mockReturnValue(off);
  const engineOnStatus = vi.fn().mockReturnValue(off);
  Object.defineProperty(window, "multizen", { configurable: true, value: {
    language: languageApi,
    settings: { get: settingsGet, update: settingsUpdate },
    system: { info: vi.fn().mockResolvedValue({ appVersion: "1", platform: "linux" }) },
    update: { status: updateStatus, lastChecked: vi.fn().mockResolvedValue(0), onStatus: updateOnStatus },
    engine: { transferStatus: vi.fn().mockResolvedValue({ kind: "idle" }), onTransferStatus: vi.fn(() => () => {}), exportPackage: vi.fn(), importPackage: vi.fn(), status: vi.fn().mockResolvedValue({ kind: "ready", version: "123" }), onDownloadStatus: chromiumOnStatus },
    chromium: { status: vi.fn().mockResolvedValue({ kind: "ready", version: "123" }), onStatus: chromiumOnStatus },
    engineUpdate: { status: vi.fn().mockResolvedValue({ kind: "up-to-date" }), onStatus: engineOnStatus },
    sandbox: { status: vi.fn().mockResolvedValue({ state: "unsupported", reasonCode: "no-pkexec", reasonText: "stale English diagnostic" }) },
  } });
  const { container, unmount } = render(<LanguageProvider api={languageApi}><Settings onImport={vi.fn()} /></LanguageProvider>);
  const selector = await screen.findByRole("combobox", { name: resources.en.common.language.label }) as HTMLSelectElement;
  expect(selector.value).toBe("en");
  expect(screen.queryByText(resources.en.settings.description)).toBeNull();
  expect(screen.getAllByRole("contentinfo")).toHaveLength(1);
  expect(screen.getByRole("contentinfo").textContent).toContain("Last update check:");
  expect(screen.queryByText(resources.en.settings.engine.description)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: `About ${resources.en.settings.engine.title}` }));
  expect(screen.getByRole("tooltip").textContent).toContain(resources.en.settings.engine.description);
  fireEvent.keyDown(document, { key: "Escape" });
  await screen.findByText(resources.en.native.sandbox.reason["no-pkexec"]);
  expect(container.textContent).not.toContain("stale English diagnostic");
  expect(container.textContent).not.toContain("token=secret");

  snapshot = { preference: "zh-CN", resolvedLanguage: "zh-CN", systemLocale: "en-US", revision: 2 };
  await act(async () => languageListener(snapshot));
  expect(screen.getByRole("combobox", { name: resources["zh-CN"].common.language.label })).toBe(selector);
  expect(selector.value).toBe("zh-CN");
  expect(screen.getByText(resources["zh-CN"].native.sandbox.reason["no-pkexec"])).toBeTruthy();
  expect(screen.getByText(resources["zh-CN"].settings.updates.failed.replace("{{message}}", resources["zh-CN"].errors.UNKNOWN))).toBeTruthy();

  fireEvent.click(screen.getByRole("checkbox", { name: resources["zh-CN"].settings.updates.autoCheck }));
  await waitFor(() => expect(settingsUpdate).toHaveBeenCalledExactlyOnceWith({ autoUpdate: false }));
  expect(selector.value).toBe("zh-CN");
  expect(languageApi.set).not.toHaveBeenCalled();
  expect(settingsGet).toHaveBeenCalledTimes(1);
  expect(updateStatus).toHaveBeenCalledTimes(1);
  expect(updateOnStatus).toHaveBeenCalledTimes(1);
  expect(chromiumOnStatus).toHaveBeenCalledTimes(1);
  expect(engineOnStatus).toHaveBeenCalledTimes(1);
  expect(languageApi.onChanged).toHaveBeenCalledTimes(1);
  unmount();
  expect(offLanguage).toHaveBeenCalledTimes(1);
  expect(off).toHaveBeenCalledTimes(3);
});
