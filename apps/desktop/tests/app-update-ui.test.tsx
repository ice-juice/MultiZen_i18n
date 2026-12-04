// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { Settings } from "../src/renderer/src/components/screens/Settings";
import { resources } from "../src/shared/i18n/resources";
import type { UpdateStatus } from "@multizen/types";

vi.mock("../src/renderer/src/components/atoms/Cube", () => ({ Cube: () => null }));
vi.mock("../src/renderer/src/components/screens/LanguageSwitcher", () => ({ LanguageSwitcher: () => null }));
vi.mock("../src/renderer/src/components/screens/EngineManagement", () => ({ EngineManagement: () => null }));
vi.mock("../src/renderer/src/components/automation/JevSettingsPanel", () => ({ JevSettingsPanel: () => null }));

const language = createInstance();
let check: ReturnType<typeof vi.fn>;
let install: ReturnType<typeof vi.fn>;
let download: ReturnType<typeof vi.fn>;
let listener: (status: UpdateStatus) => void;
beforeEach(async () => {
  await language.init({ lng: "zh-CN", resources, interpolation: { escapeValue: false } });
  check = vi.fn().mockResolvedValue({ kind: "unavailable", reason: "no-release" });
  install = vi.fn().mockResolvedValue(undefined); download = vi.fn().mockResolvedValue(undefined);
  let settings = { browserEngine: "cloakbrowser", autoUpdate: true, engineAutoUpdate: true, defaultSearchProvider: "google", closeToTray: false, mcpHttpEnabled: false, usageReporting: false };
  Object.defineProperty(window, "multizen", { configurable: true, value: {
    settings: { get: vi.fn(async () => settings), update: vi.fn(async patch => { settings = { ...settings, ...patch }; return settings; }) },
    system: { info: vi.fn().mockResolvedValue({ platform: "win32", appVersion: "1.0.0" }) },
    startup: { get: vi.fn().mockResolvedValue({ supported: false, enabled: false }) },
    sandbox: { status: vi.fn().mockResolvedValue({ state: "n/a" }) },
    update: { status: vi.fn().mockResolvedValue({ kind: "idle" }), lastChecked: vi.fn().mockResolvedValue(0), check, install, download,
      onStatus: vi.fn(callback => { listener = callback; return () => {}; }) },
  } });
});
afterEach(cleanup);
async function mount() { await act(async () => { render(<I18nextProvider i18n={language}><Settings onImport={vi.fn()} /></I18nextProvider>); }); }

it("shows this repository as the update source and reports no release without claiming latest", async () => {
  await mount();
  expect(screen.getByRole("link", { name: "ice-juice/MultiZen_i18n" }).getAttribute("href")).toBe("https://github.com/ice-juice/MultiZen_i18n/releases");
  fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
  await screen.findByText("本仓库暂时没有可访问的正式发布版本。");
  expect(screen.queryByText("已是最新版本")).toBeNull();
  expect(check).toHaveBeenCalledOnce();
});

it.each(["development", "unsupported", "missing-metadata"] as const)("translates %s without pretending the check succeeded", async reason => {
  check.mockResolvedValueOnce({ kind: "unavailable", reason }); await mount();
  fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
  const key = reason === "missing-metadata" ? "missingMetadata" : reason;
  await screen.findByText(resources["zh-CN"].settings.updates[key]);
  await act(async () => { await language.changeLanguage("en"); });
  expect(screen.getByText(resources.en.settings.updates[key])).toBeTruthy();
});

it("offers restart installation in Settings and keeps download progress from starting another check", async () => {
  await mount();
  act(() => listener({ kind: "downloading", version: "2.0.0", percent: 25 }));
  expect((screen.getByRole("button", { name: "检查更新" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "检查更新" })); expect(check).not.toHaveBeenCalled();
  act(() => listener({ kind: "ready", version: "2.0.0" }));
  fireEvent.click(screen.getByRole("button", { name: "重启并更新" }));
  await act(async () => {}); expect(install).toHaveBeenCalledOnce();
});

it("offers the released Mac version through the existing fixed-source download IPC", async () => {
  await mount();
  act(() => listener({ kind: "available", version: "2.0.0", downloadUrl: "https://github.com/ice-juice/MultiZen_i18n/releases/download/v2.0.0/MultiZen-mac-arm64.dmg" }));
  fireEvent.click(screen.getByRole("button", { name: "下载新版本" }));
  await act(async () => {}); expect(download).toHaveBeenCalledExactlyOnceWith("2.0.0"); expect(install).not.toHaveBeenCalled();
});

it("shows actionable localized errors without leaking proxy credentials", async () => {
  check.mockResolvedValueOnce({ kind: "error", message: "http://user:private-password@proxy.test", errorCode: "UPDATE_RATE_LIMITED" });
  const { body } = document; await mount(); fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
  await screen.findByText(`检查失败：${resources["zh-CN"].errors.UPDATE_RATE_LIMITED}`);
  expect(body.textContent).not.toContain("private-password");
  check.mockRejectedValueOnce(new Error("private-token"));
  fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
  await screen.findByText(`检查失败：${resources["zh-CN"].errors.UPDATE_CHECK_FAILED}`);
  expect(body.textContent).not.toContain("private-token");
});
