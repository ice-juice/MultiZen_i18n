import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import { NewProfileSheet } from "../src/renderer/src/components/profile/NewProfileSheet";
import { createI18n } from "../src/shared/i18n/resources";
import type { BrowserEngine, FingerprintConfig } from "@multizen/types";

vi.mock("../src/renderer/src/components/atoms/Cube", () => ({ Cube: () => null }));

vi.mock("../src/renderer/src/components/profile/BrowserSection", () => ({
  DEFAULT_START_URL: "about:blank",
  BrowserSection: ({ onEngine }: { onEngine: (engine: BrowserEngine) => void }) => <>
    <button onClick={() => onEngine("camoufox")}>Choose Camoufox</button>
    <button onClick={() => onEngine("cloakbrowser")}>Choose Chromium</button>
  </>,
}));
vi.mock("../src/renderer/src/components/profile/FingerprintForm", () => ({
  FingerprintForm: ({ fingerprint, onChange }: { fingerprint: FingerprintConfig; onChange: (value: FingerprintConfig) => void }) => <>
    <output data-testid="policy">{JSON.stringify(fingerprint.privacy) ?? "absent"}</output>
    <button onClick={() => onChange({ ...fingerprint, privacy: { schemaVersion: 1 } })}>Use legacy</button>
    <button onClick={() => onChange({ ...fingerprint, privacy: { schemaVersion: 1, webrtc: "real" } })}>Use real</button>
  </>,
}));
vi.mock("../src/renderer/src/components/profile/EmojiField", () => ({ EmojiField: () => null }));
vi.mock("../src/renderer/src/components/profile/ExtensionsSection", () => ({ ExtensionsSection: () => null }));
vi.mock("../src/renderer/src/components/network/ProfileNetworkSection", () => ({ ProfileNetworkSection: () => null }));
vi.mock("../src/renderer/src/components/automation/ProfileAutomationSection", () => ({ ProfileAutomationSection: () => null }));

const fingerprint = { device: "windows-desktop-intel" } as FingerprintConfig;
let info: ReturnType<typeof vi.fn>;
beforeEach(() => {
  info = vi.fn().mockResolvedValue({ platform: "win32", arch: "x64" });
  Object.defineProperty(window, "multizen", { configurable: true, value: {
    system: { info }, settings: { get: vi.fn().mockResolvedValue({ defaultSearchProvider: "google" }) },
    fingerprint: { generate: vi.fn().mockResolvedValue(fingerprint) },
  } });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });
async function mount() {
  render(<I18nextProvider i18n={createI18n("en")}><NewProfileSheet onCancel={vi.fn()} onCreated={vi.fn()} /></I18nextProvider>);
  await act(async () => {});
}
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name, exact: true }));
async function selectCamoufox() { click("Browser"); click("Choose Camoufox"); click("Fingerprint"); await act(async () => {}); }

describe("new profile host-aware privacy defaults", () => {
  it("uses the supported Windows default and retains an explicit legacy choice across engine changes", async () => {
    await mount(); await selectCamoufox();
    expect(screen.getByTestId("policy").textContent).toBe('{"schemaVersion":1,"webrtc":"disabled"}');
    click("Use legacy"); click("Browser"); click("Choose Chromium"); click("Choose Camoufox"); click("Fingerprint");
    expect(screen.getByTestId("policy").textContent).toBe('{"schemaVersion":1}');
  });
  it("uses the measured macOS arm64 WebRTC default while font capability stays unregistered", async () => {
    info.mockResolvedValue({ platform: "darwin", arch: "arm64" });
    await mount(); await selectCamoufox();
    expect(screen.getByTestId("policy").textContent).toBe('{"schemaVersion":1,"webrtc":"disabled"}');
  });
  it.each([["darwin", "x64"], ["win32", "arm64"], ["win32", undefined]])("does not inject an unlaunchable default for %s/%s", async (platform, arch) => {
    info.mockResolvedValue({ platform, arch });
    await mount(); await selectCamoufox();
    expect(screen.getByTestId("policy").textContent).toBe("absent");
  });
  it("does not overwrite a newer explicit choice when host discovery completes", async () => {
    let finish!: (host: unknown) => void;
    info.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await mount(); await selectCamoufox(); click("Use real");
    await act(async () => finish({ platform: "win32", arch: "x64" }));
    expect(screen.getByTestId("policy").textContent).toBe('{"schemaVersion":1,"webrtc":"real"}');
  });
  it("keeps defaults absent when host discovery fails", async () => {
    info.mockRejectedValue(new Error("host unavailable"));
    await mount(); await selectCamoufox();
    expect(screen.getByTestId("policy").textContent).toBe("absent");
  });
});
