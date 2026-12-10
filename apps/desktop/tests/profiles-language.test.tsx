import { changeControl, selectionValue } from "./fixtures/select-control";
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createInstance, type i18n } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import type { ReactElement } from "react";
import { resources } from "../src/shared/i18n/resources";
import { NewProfileSheet } from "../src/renderer/src/components/profile/NewProfileSheet";
import { ProfileEditSheet } from "../src/renderer/src/components/profile/ProfileEditSheet";
import { FingerprintForm } from "../src/renderer/src/components/profile/FingerprintForm";
import { ExtensionCatalog } from "../src/renderer/src/components/profile/ExtensionCatalog";
import { init as initEmojiPicker } from "emoji-mart";
import { ProfileTile, type TileData } from "../src/renderer/src/components/profile/ProfileTile";
import { ProxyTester } from "../src/renderer/src/components/profile/ProxyTester";
import { EmojiField } from "../src/renderer/src/components/profile/EmojiField";
import { countryNameFromCc } from "../src/renderer/src/components/atoms/Flag";
import { CATALOG_EXTENSIONS } from "../src/renderer/src/data/extensionCatalog";
import type { FingerprintConfig, Profile } from "../src/renderer/src/types";

// The third-party picker uses browser observers absent in jsdom. Keep an actual
// uncontrolled search input here to detect unwanted remounts on language change.
vi.mock("../src/renderer/src/lib/emojiTint", () => ({ emojiTint: () => "#a855f7" }));
vi.mock("../src/renderer/src/components/atoms/Cube", () => ({ Cube: () => null }));
vi.mock("@emoji-mart/react", () => ({ default: ({ i18n: messages }: { i18n: { search: string } }) => <input aria-label="emoji-search" placeholder={messages.search} /> }));
vi.mock("emoji-mart", () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const fingerprint = {
  device: "windows-laptop-intel", locale: "en-US", languages: ["en-US", "en"],
  acceptLanguage: "en-US,en;q=0.9", country: "US", timezone: "America/New_York",
  screen: { width: 1920, height: 1080 }, userAgent: "Mozilla/5.0 Chrome/130.0.0.0",
} as FingerprintConfig;
const proxy = { type: "http" as const, host: "proxy.example", port: 8080 };
const profile = { id: "profile-stable", name: "客户 Alpha", tags: ["client-tag"], notes: "保留我的备注", fingerprint, engine: "cloakbrowser", createdAt: "2026-01-01", updatedAt: "2026-01-01", dataDir: "profile-stable" } as Profile;
let language: i18n;
let api: ReturnType<typeof makeApi>;
function makeApi() {
  return {
    fingerprint: {
      generate: vi.fn().mockResolvedValue(structuredClone(fingerprint)),
      devices: vi.fn().mockResolvedValue([{ family: fingerprint.device, label: "Windows laptop (Intel Iris Xe)", screens: [{ ...fingerprint.screen, label: "1920 × 1080 (default)" }] }]),
      locales: vi.fn().mockResolvedValue([{ id: "us", label: "English", locale: "en-US", country: "US", timezones: [fingerprint.timezone] }]),
      reconcile: vi.fn().mockResolvedValue(fingerprint), localeForCountry: vi.fn().mockResolvedValue(null),
    },
    profiles: { update: vi.fn().mockResolvedValue(profile), create: vi.fn().mockResolvedValue(profile) },
    settings: { get: vi.fn().mockResolvedValue({ browserEngine: "cloakbrowser" }) },
    proxy: { detectGeo: vi.fn().mockResolvedValue({ ok: true, geo: { country: "JP", countryName: "Japan", timezone: "Asia/Tokyo", city: "Tokyo", ip: "203.0.113.1" } }) },
  };
}
async function mount(ui: ReactElement) {
  const result = render(<I18nextProvider i18n={language}>{ui}</I18nextProvider>);
  await act(async () => {});
  return result;
}
async function switchTo(locale: string) { await act(async () => { await language.changeLanguage(locale); }); }
beforeEach(async () => {
  language = createInstance();
  await language.use(initReactI18next).init({ lng: "en", fallbackLng: "en", resources, interpolation: { escapeValue: false } });
  api = makeApi();
  Object.defineProperty(window, "multizen", { configurable: true, value: api });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

describe("profile language isolation", () => {
  it("preserves create draft, input focus, profile identity and generated fingerprint across both Chinese locales", async () => {
    await mount(<NewProfileSheet onCancel={vi.fn()} onCreated={vi.fn()} />);
    const name = screen.getByPlaceholderText("e.g. acme — sales · west") as HTMLInputElement;
    await changeControl(name, { target: { value: "自定义 Alpha" } });
    await changeControl(screen.getByPlaceholderText("comma-separated (optional)"), { target: { value: "a,b" } });
    await changeControl(screen.getByPlaceholderText("Optional — what this profile is for"), { target: { value: "用户备注 stays" } });
    name.focus();
    await switchTo("zh-CN");
    expect(screen.getByDisplayValue("自定义 Alpha")).toBe(name);
    expect(document.activeElement).toBe(name);
    expect(screen.getByDisplayValue("用户备注 stays")).toBeTruthy();
    await switchTo("zh-TW");
    expect(screen.getByDisplayValue("自定义 Alpha")).toBe(name);
    expect(screen.getByRole("button", { name: "建立", exact: true })).toBeTruthy();
    expect(api.fingerprint.generate).toHaveBeenCalledTimes(1);
    expect(api.fingerprint.reconcile).not.toHaveBeenCalled();
    expect(api.proxy.detectGeo).not.toHaveBeenCalled();
    expect(api.profiles.update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "建立", exact: true }));
    await act(async () => {});
    expect(api.profiles.create).toHaveBeenCalledWith(expect.objectContaining({ name: "自定义 Alpha", tags: ["a", "b"], notes: "用户备注 stays", fingerprint }), { jevEnabled: false });
  });

  it("does not save on language changes and does not restart a pending edit autosave", async () => {
    vi.useFakeTimers();
    await mount(<ProfileEditSheet profile={profile} />);
    await switchTo("zh-CN");
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(api.profiles.update).not.toHaveBeenCalled();
    const name = screen.getByDisplayValue(profile.name);
    await changeControl(name, { target: { value: "Updated 客户" } });
    await act(async () => { vi.advanceTimersByTime(400); });
    await switchTo("zh-TW");
    expect(screen.getByDisplayValue("Updated 客户")).toBe(name);
    await act(async () => { vi.advanceTimersByTime(201); });
    expect(api.profiles.update).toHaveBeenCalledTimes(1);
    expect(api.profiles.update).toHaveBeenCalledWith(profile.id, expect.objectContaining({
      name: "Updated 客户", fingerprint: expect.objectContaining({ ...fingerprint, seed: profile.id }), tags: profile.tags, notes: profile.notes,
    }), 0);
    await switchTo("en");
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(api.profiles.update).toHaveBeenCalledTimes(1);
  });

  it("retranslates an existing validation error without saving or losing the invalid draft", async () => {
    await mount(<ProfileEditSheet profile={profile} />);
    const name = screen.getByDisplayValue(profile.name);
    await changeControl(name, { target: { value: "" } });
    expect(screen.getByText("Name is required")).toBeTruthy();
    await switchTo("zh-CN");
    expect(screen.getByText("请填写名称")).toBeTruthy();
    await switchTo("zh-TW");
    expect(screen.getByText("請填寫名稱")).toBeTruthy();
    expect((name as HTMLInputElement).value).toBe("");
    expect(api.profiles.update).not.toHaveBeenCalled();
  });

  it("localizes fingerprint labels and probe errors without changing fingerprint values or probing again", async () => {
    const onChange = vi.fn();
    await mount(<FingerprintForm fingerprint={fingerprint} proxy={proxy} onChange={onChange} />);
    const values = screen.getAllByRole("combobox").map((input) => selectionValue(input));
    await switchTo("zh-CN");
    fireEvent.click(screen.getByRole("combobox", { name: "设备" }));
    expect(screen.getByRole("option", { name: "Windows 笔记本 (Intel Iris Xe)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("combobox", { name: "屏幕尺寸" }));
    expect(screen.getByRole("option", { name: "1920 × 1080 (默认)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("combobox", { name: "屏幕尺寸" }));
    expect(screen.getAllByRole("combobox").map(input => selectionValue(input))).toEqual(values);
    expect(api.fingerprint.reconcile).not.toHaveBeenCalled();
    expect(api.fingerprint.generate).not.toHaveBeenCalled();
    expect(api.proxy.detectGeo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: resources["zh-CN"].fingerprint.match }));
    await act(async () => {});
    expect(screen.getByText(/没有与代理所在国家/)).toBeTruthy();
    await switchTo("zh-TW");
    expect(screen.getByText(/沒有與代理所在國家/)).toBeTruthy();
    expect(api.proxy.detectGeo).toHaveBeenCalledTimes(1);
    expect(api.fingerprint.devices).toHaveBeenCalledTimes(1);
    expect(api.fingerprint.locales).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("searches translated extension descriptions while preserving store IDs and names", async () => {
    const install = vi.fn();
    await mount(<ExtensionCatalog installedIds={new Set()} busyId={null} onInstall={install} />);
    await switchTo("zh-CN");
    const search = screen.getByPlaceholderText("搜索扩展目录…");
    await changeControl(search, { target: { value: "声明式" } });
    expect(screen.getByText("uBlock Origin Lite")).toBeTruthy();
    expect(screen.queryByText("Dark Reader")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    expect(install).toHaveBeenCalledWith(CATALOG_EXTENSIONS[0]);
    await switchTo("zh-TW");
    expect((search as HTMLInputElement).value).toBe("声明式");
    expect(screen.getByText("沒有符合的結果。")).toBeTruthy();
  });

  it("updates emoji UI with local resources without remounting the search input", async () => {
    const change = vi.fn();
    await mount(<EmojiField value={undefined} onChange={change} name="Draft" tags={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose emoji avatar" }));
    await act(async () => {});
    const search = screen.getByLabelText("emoji-search");
    await changeControl(search, { target: { value: "smile" } });
    search.focus();
    await switchTo("zh-CN");
    expect(screen.getByPlaceholderText("搜索")).toBe(search);
    expect((search as HTMLInputElement).value).toBe("smile");
    expect(document.activeElement).toBe(search);
    expect(change).not.toHaveBeenCalled();
    expect(initEmojiPicker).toHaveBeenLastCalledWith(expect.objectContaining({ i18n: expect.objectContaining({ search: "搜索" }) }));
  });

  it("retranslates cached proxy errors in profile tiles without another probe", async () => {
    api.proxy.detectGeo.mockResolvedValueOnce({ ok: false, error: "Sensitive upstream detail", errorCode: "PROXY_AUTH_FAILED" });
    const tile = { id: "unique-proxy-tile", name: "Name unchanged", tags: [], isRunning: false, state: "idle", device: fingerprint.device, proxy } as TileData;
    await mount(<ProfileTile profile={tile} onOpen={vi.fn()} onLaunch={vi.fn()} onStop={vi.fn()} onExport={vi.fn()} onDelete={vi.fn()} />);
    expect(screen.getByTitle(/The proxy rejected your credentials/)).toBeTruthy();
    await switchTo("zh-CN");
    expect(screen.getByTitle(new RegExp(resources["zh-CN"].errors.PROXY_AUTH_FAILED))).toBeTruthy();
    expect(screen.getByText("Name unchanged")).toBeTruthy();
    expect(api.proxy.detectGeo).toHaveBeenCalledTimes(1);
  });

  it("retranslates existing manual proxy test results without rerunning the test", async () => {
    await mount(<ProxyTester proxy={proxy} />);
    fireEvent.click(screen.getByRole("button", { name: "Test proxy" }));
    await act(async () => {});
    expect(screen.getByText("Tokyo, Japan")).toBeTruthy();
    await switchTo("zh-CN");
    expect(screen.getByText("Tokyo, 日本")).toBeTruthy();
    expect(screen.getByText("203.0.113.1")).toBeTruthy();
    expect(screen.getByText("Asia/Tokyo")).toBeTruthy();
    expect(api.proxy.detectGeo).toHaveBeenCalledTimes(1);
  });

  it("formats countries in the chosen display language and rejects malformed codes", () => {
    expect(countryNameFromCc("US", "en")).toBe("United States");
    expect(countryNameFromCc("US", "zh-CN")).toBe("美国");
    expect(countryNameFromCc("US", "zh-TW")).toBe("美國");
    expect(countryNameFromCc("invalid", "zh-CN")).toBeUndefined();
  });
});
