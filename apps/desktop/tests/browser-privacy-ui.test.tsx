import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState, type ReactElement } from "react";
import { I18nextProvider } from "react-i18next";
import type { BrowserEngine, BrowserPrivacyPolicyV1, FingerprintConfig } from "@multizen/types";
import { createI18n } from "../src/shared/i18n/resources";
import { BrowserPrivacyFields } from "../src/renderer/src/components/profile/BrowserPrivacyFields";
import { FingerprintForm } from "../src/renderer/src/components/profile/FingerprintForm";
import { changeControl } from "./select-control";

const fixedFonts = { mode: "region-preset", regionSource: "fixed", country: "US", presetRevision: "camoufox-win-v1" } as const;
const fp = { device: "windows-laptop-intel", locale: "en-US", country: "US", timezone: "America/New_York", screen: { width: 1920, height: 1080 }, userAgent: "test", languages: ["en-US"], acceptLanguage: "en-US" } as FingerprintConfig;
let api: ReturnType<typeof makeApi>;
function makeApi() {
  return {
    system: { info: vi.fn().mockResolvedValue({ platform: "win32", arch: "x64" }) },
    fingerprint: { generate: vi.fn().mockResolvedValue(fp), devices: vi.fn().mockResolvedValue([]), locales: vi.fn().mockResolvedValue([]), reconcile: vi.fn().mockResolvedValue(fp), localeForCountry: vi.fn() },
  };
}
beforeEach(() => {
  api = makeApi();
  Object.defineProperty(window, "multizen", { configurable: true, value: api });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });
async function mount(element: ReactElement, language: "en" | "zh-CN" | "zh-TW" = "en") {
  const result = render(<I18nextProvider i18n={createI18n(language)}>{element}</I18nextProvider>);
  await act(async () => {});
  return result;
}
function Fields({ initial, onSaved = () => {}, engine = "camoufox", device = "windows-laptop-intel" }: { initial?: BrowserPrivacyPolicyV1; onSaved?: (v: BrowserPrivacyPolicyV1) => void; engine?: BrowserEngine; device?: string }) {
  const [value, setValue] = useState(initial);
  return <BrowserPrivacyFields engine={engine} device={device} value={value} onChange={next => { setValue(next); onSaved(next); }} />;
}
function choose(label: string, value: string) { changeControl(screen.getByRole("combobox", { name: label }), { target: { value } }); }

describe("browser privacy policy editor", () => {
  it.each(["corrupt", [], { schemaVersion: 99 }, { schemaVersion: 1, fonts: null }])("requires explicit recovery from malformed stored policy %#", async raw => {
    const save = vi.fn();
    await mount(<Fields initial={raw as unknown as BrowserPrivacyPolicyV1} onSaved={save} />);
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("cannot be read");
    expect((screen.getByRole("combobox", { name: "WebRTC" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Restore existing behavior" }));
    expect(save).toHaveBeenCalledExactlyOnceWith({ schemaVersion: 1 });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("combobox", { name: "WebRTC" }).getAttribute("value")).toBe("legacy");
  });
  it("keeps missing legacy settings untouched while loading platform support", async () => {
    const save = vi.fn(); await mount(<Fields onSaved={save} />);
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole("combobox", { name: "WebRTC" }).getAttribute("value")).toBe("legacy");
    expect(screen.queryByRole("combobox", { name: "Address handling" })).toBeNull();
  });
  it("requires an explicit real-address choice after enabling, and cannot select masked mode", async () => {
    const save = vi.fn(); await mount(<Fields initial={{ schemaVersion: 1, webrtc: "disabled" }} onSaved={save} />);
    choose("WebRTC", "enabled"); expect(save).not.toHaveBeenCalled();
    choose("Address handling", "masked"); expect(save).not.toHaveBeenCalled();
    expect((screen.getByRole("option", { name: /Masked/ }) as HTMLButtonElement).disabled).toBe(true);
    choose("Address handling", "real");
    expect(save).toHaveBeenLastCalledWith({ schemaVersion: 1, webrtc: "real" });
    expect(screen.getByRole("note").textContent).toContain("actual public IP");
  });
  it("retains a saved masked request until the user explicitly changes it", async () => {
    const save = vi.fn(); await mount(<Fields initial={{ schemaVersion: 1, webrtc: "masked", fonts: fixedFonts }} onSaved={save} />);
    expect(save).not.toHaveBeenCalled(); expect(screen.getAllByRole("alert").some(e => e.textContent?.includes("block launch"))).toBe(true);
    choose("WebRTC", "legacy");
    expect(save).toHaveBeenLastCalledWith({ schemaVersion: 1, fonts: fixedFonts });
  });
  it("does not open unsupported Chromium modes and allows explicit recovery to legacy", async () => {
    const save = vi.fn(); await mount(<Fields engine="cloakbrowser" initial={{ schemaVersion: 1, webrtc: "real", fonts: fixedFonts }} onSaved={save} />);
    expect(screen.getAllByRole("alert").some(e => e.textContent?.includes("Launch will be blocked"))).toBe(true);
    choose("WebRTC", "disabled"); expect(save).not.toHaveBeenCalled();
    choose("WebRTC", "legacy"); expect(save).toHaveBeenLastCalledWith({ schemaVersion: 1, fonts: fixedFonts });
    expect((screen.getByRole("combobox", { name: "Font visibility" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Restore engine default fonts" }));
    expect(save).toHaveBeenLastCalledWith({ schemaVersion: 1, fonts: { mode: "engine-default" } });
  });
  it("keeps CloakBrowser font controls disabled and explains why in an accessible bubble", async () => {
    const save = vi.fn(); await mount(<Fields engine="cloakbrowser" onSaved={save} />);
    expect((screen.getByRole("combobox", { name: "Font visibility" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.focus(screen.getByRole("button", { name: /Font visibility/ }));
    expect(screen.getByRole("tooltip").textContent).toContain("cannot reliably restrict");
    expect(save).not.toHaveBeenCalled();
  });
  it("disables unverified host platforms without changing saved choices", async () => {
    api.system.info.mockResolvedValue({ platform: "darwin", arch: "x64" }); const save = vi.fn();
    await mount(<Fields onSaved={save} />); choose("Font visibility", "fixed"); choose("WebRTC", "enabled");
    expect(save).not.toHaveBeenCalled();
  });
  it("enables macOS arm64 WebRTC and the macOS font preset for Mac and Windows personas", async () => {
    api.system.info.mockResolvedValue({ platform: "darwin", arch: "arm64" }); const save = vi.fn();
    await mount(<Fields onSaved={save} />);
    choose("Font visibility", "fixed");
    expect(save).toHaveBeenLastCalledWith({ schemaVersion: 1, fonts: { mode: "region-preset", regionSource: "fixed", country: "US", presetRevision: "camoufox-mac-v1" } });
    choose("WebRTC", "disabled"); expect(save).toHaveBeenLastCalledWith({ schemaVersion: 1, fonts: { mode: "region-preset", regionSource: "fixed", country: "US", presetRevision: "camoufox-mac-v1" }, webrtc: "disabled" });
    choose("WebRTC", "enabled"); expect(save).toHaveBeenCalledTimes(2);
    choose("Address handling", "real"); expect(save).toHaveBeenLastCalledWith({ schemaVersion: 1, fonts: { mode: "region-preset", regionSource: "fixed", country: "US", presetRevision: "camoufox-mac-v1" }, webrtc: "real" });
  });
  it("flags a font preset measured on another host and rewrites it for macOS", async () => {
    api.system.info.mockResolvedValue({ platform: "darwin", arch: "arm64" });
    const save = vi.fn(); await mount(<Fields initial={{ schemaVersion: 1, fonts: fixedFonts, webrtc: "disabled" }} onSaved={save} />);
    expect(screen.getAllByRole("alert").some(element => element.textContent?.includes("verified on another platform"))).toBe(true);
    choose("Font region", "TW");
    expect(save).toHaveBeenLastCalledWith({ schemaVersion: 1, fonts: { ...fixedFonts, country: "TW", presetRevision: "camoufox-mac-v1" }, webrtc: "disabled" });
  });
  it.each(["arm64", "ia32", undefined])("keeps unverified Windows architecture %s unavailable and preserves saved requests", async arch => {
    api.system.info.mockResolvedValue({ platform: "win32", arch } as never);
    const save = vi.fn();
    await mount(<Fields initial={{ schemaVersion: 1, webrtc: "real", fonts: fixedFonts }} onSaved={save} />);
    choose("WebRTC", "disabled"); choose("Font visibility", "proxy");
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole("combobox", { name: "Address handling" }).getAttribute("value")).toBe("real");
    expect(screen.getAllByRole("alert").some(e => e.textContent?.includes("Launch will be blocked"))).toBe(true);
  });
  it("limits font presets to Windows personas, while WebRTC controls remain independent", async () => {
    const save = vi.fn(); await mount(<Fields device="macbook-air-13-m3" onSaved={save} />);
    choose("Font visibility", "proxy"); expect(save).not.toHaveBeenCalled();
    choose("WebRTC", "disabled"); expect(save).toHaveBeenLastCalledWith({ schemaVersion: 1, webrtc: "disabled" });
  });
  it("switches a fixed region to proxy without retaining an invalid country field", async () => {
    const save = vi.fn(); await mount(<Fields initial={{ schemaVersion: 1, fonts: fixedFonts, webrtc: "disabled" }} onSaved={save} />);
    choose("Font region", "TW"); expect(save).toHaveBeenLastCalledWith({ schemaVersion: 1, fonts: { ...fixedFonts, country: "TW" }, webrtc: "disabled" });
    choose("Font visibility", "proxy"); expect(save).toHaveBeenLastCalledWith({ schemaVersion: 1, fonts: { mode: "region-preset", regionSource: "proxy", presetRevision: "camoufox-win-v1" }, webrtc: "disabled" });
    choose("Font visibility", "engine-default"); expect(save).toHaveBeenLastCalledWith({ schemaVersion: 1, fonts: { mode: "engine-default" }, webrtc: "disabled" });
  });
  it.each(["en", "zh-CN", "zh-TW"] as const)("keeps selected policy values stable when rendered in %s", async language => {
    const save = vi.fn(); await mount(<Fields initial={{ schemaVersion: 1, fonts: fixedFonts, webrtc: "real" }} onSaved={save} />, language);
    expect(screen.getByRole("note").textContent).not.toContain("privacy.");
    expect(screen.getAllByRole("combobox").map(e => e.getAttribute("value"))).toEqual(["fixed", "US", "enabled", "real"]);
    expect(save).not.toHaveBeenCalled();
  });
  it("separates a pending edit from the last applied policy", async () => {
    await mount(<BrowserPrivacyFields engine="camoufox" device={fp.device} value={{ schemaVersion: 1, webrtc: "real" }} onChange={vi.fn()}
      runtimeState={{ state: "applied", engine: "camoufox", checkedAt: "2026-12-05", requested: { schemaVersion: 1, webrtc: "disabled" }, effective: { schemaVersion: 1, webrtc: "disabled" } }} />);
    expect(screen.getByRole("status").textContent).toContain("differs from the last launch");
    expect(screen.getByRole("status").textContent).toContain("Last applied WebRTC mode: Disabled");
    expect(screen.getByRole("combobox", { name: "Address handling" }).getAttribute("value")).toBe("real");
  });
  it("compares equivalent policy values independently of object key order", async () => {
    await mount(<BrowserPrivacyFields engine="camoufox" device={fp.device} value={{ fonts: fixedFonts, webrtc: "disabled", schemaVersion: 1 }} onChange={vi.fn()}
      runtimeState={{ state: "applied", engine: "camoufox", checkedAt: "2026-12-05", requested: { schemaVersion: 1, webrtc: "disabled", fonts: fixedFonts }, effective: { schemaVersion: 1, webrtc: "disabled", fonts: fixedFonts } }} />);
    expect(screen.getByRole("status").textContent).not.toContain("differs from the last launch");
  });
  it("shows an inactive browser as not running without an applied mode", async () => {
    await mount(<BrowserPrivacyFields engine="camoufox" device={fp.device} value={{ schemaVersion: 1, webrtc: "disabled" }} onChange={vi.fn()}
      runtimeState={{ state: "inactive", engine: "camoufox", checkedAt: "2026-12-05", requested: { schemaVersion: 1, webrtc: "disabled" } }} />);
    expect(screen.getByRole("status").textContent).toContain("not running");
    expect(screen.getByRole("status").textContent).not.toContain("applying");
    expect(screen.getByRole("status").textContent).not.toContain("Last applied WebRTC mode");
  });
});

describe("fingerprint asynchronous privacy preservation", () => {
  it("repairs only the corrupt privacy policy and preserves the remaining fingerprint draft", async () => {
    const save = vi.fn();
    const draft = { ...fp, timezone: "Asia/Tokyo", seed: "keep-seed", privacy: { schemaVersion: 999, bad: true } } as unknown as FingerprintConfig;
    await mount(<FingerprintForm engine="camoufox" fingerprint={draft} onChange={save} />);
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Restore existing behavior" }));
    expect(save).toHaveBeenCalledExactlyOnceWith({ ...draft, privacy: { schemaVersion: 1 } });
  });
  it("preserves a newer privacy choice when regeneration completes later", async () => {
    let resolve!: (v: FingerprintConfig) => void;
    api.fingerprint.generate.mockImplementation(() => new Promise(done => { resolve = done; }));
    const save = vi.fn();
    function Form() {
      const [value, setValue] = useState<FingerprintConfig>({ ...fp, privacy: { schemaVersion: 1, webrtc: "disabled" } });
      return <FingerprintForm engine="camoufox" fingerprint={value} onChange={next => { setValue(next); save(next); }} />;
    }
    await mount(<Form />); fireEvent.click(screen.getByRole("button", { name: "Regenerate fingerprint" }));
    choose("WebRTC", "enabled"); choose("Address handling", "real");
    await act(async () => resolve({ ...fp, locale: "ja-JP" }));
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ locale: "ja-JP", privacy: { schemaVersion: 1, webrtc: "real" } }));
  });
  it("preserves legacy absence when a generator returns a default policy", async () => {
    api.fingerprint.generate.mockResolvedValue({ ...fp, privacy: { schemaVersion: 1, webrtc: "disabled" } } as FingerprintConfig);
    const save = vi.fn(); await mount(<FingerprintForm engine="camoufox" fingerprint={fp} onChange={save} />);
    fireEvent.click(screen.getByRole("button", { name: "Regenerate fingerprint" }));
    await waitFor(() => expect(save).toHaveBeenCalled()); expect(save.mock.lastCall![0]).not.toHaveProperty("privacy");
  });
});
