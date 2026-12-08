import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import type { BrowserPrivacyApplication, Profile } from "@multizen/types";
import type { RunningStateChange } from "../src/renderer/src/types";
import { createI18n } from "../src/shared/i18n/resources";
import { ProfileEditSheet } from "../src/renderer/src/components/profile/ProfileEditSheet";

vi.mock("../src/renderer/src/components/profile/FingerprintForm", () => ({ FingerprintForm: ({ privacyState }: { privacyState?: BrowserPrivacyApplication }) => <output data-testid="privacy-runtime">{JSON.stringify(privacyState)}</output> }));
vi.mock("../src/renderer/src/components/profile/EmojiField", () => ({ EmojiField: () => null }));
vi.mock("../src/renderer/src/components/profile/ExtensionsSection", () => ({ ExtensionsSection: () => null }));
vi.mock("../src/renderer/src/components/profile/SearchProviderSection", () => ({ SearchProviderSection: () => null }));
vi.mock("../src/renderer/src/components/network/ProfileNetworkSection", () => ({ ProfileNetworkSection: () => null }));
vi.mock("../src/renderer/src/components/automation/ProfileAutomationSection", () => ({ ProfileAutomationSection: () => null }));

const applied: BrowserPrivacyApplication = { state: "applied", engine: "camoufox", checkedAt: "2026-12-05", requested: { schemaVersion: 1, webrtc: "disabled" }, effective: { schemaVersion: 1, webrtc: "disabled" } };
const inactive: BrowserPrivacyApplication = { ...applied, state: "inactive", effective: undefined };
const profile = { id: "privacy-state-profile", name: "Saved name", tags: [], engine: "camoufox", fingerprint: { device: "windows-laptop-intel", privacy: { schemaVersion: 1, webrtc: "disabled" } }, privacyState: applied } as Profile;
let onRunning: (change: RunningStateChange) => void;
let api: ReturnType<typeof makeApi>;
const off = vi.fn();
function makeApi() {
  return { settings: { get: vi.fn().mockResolvedValue({ browserEngine: "camoufox" }) }, profiles: {
    get: vi.fn().mockResolvedValue(profile), update: vi.fn().mockResolvedValue(profile),
    onRunningChanged: vi.fn((callback: (change: RunningStateChange) => void) => { onRunning = callback; return off; }),
  } };
}
beforeEach(() => { api = makeApi(); Object.defineProperty(window, "multizen", { configurable: true, value: api }); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });
async function mount() {
  const mounted = render(<I18nextProvider i18n={createI18n("en")}><ProfileEditSheet profile={profile} /></I18nextProvider>);
  await act(async () => {}); return mounted;
}
function fingerprintTab() { fireEvent.click(screen.getByRole("button", { name: "Fingerprint", exact: true })); }

describe("privacy runtime refresh in the editor", () => {
  it("refreshes external stops without overwriting the unsaved editor draft", async () => {
    await mount();
    fireEvent.change(screen.getByDisplayValue("Saved name"), { target: { value: "My unsaved draft" } });
    api.profiles.get.mockResolvedValue({ ...profile, name: "Remote name", privacyState: inactive });
    await act(async () => onRunning({ kind: "closed", profileId: profile.id, reason: "user-close" }));
    expect(screen.getByDisplayValue("My unsaved draft")).toBeTruthy();
    fingerprintTab(); expect(screen.getByTestId("privacy-runtime").textContent).toContain('"state":"inactive"');
    expect(screen.getByTestId("privacy-runtime").textContent).not.toContain('"effective"');
  });
  it("refreshes failures on focus and visible-page events, and ignores unrelated environments", async () => {
    const mounted = await mount(); fingerprintTab();
    const initialCalls = api.profiles.get.mock.calls.length;
    await act(async () => onRunning({ kind: "launched", profileId: "unrelated" }));
    expect(api.profiles.get).toHaveBeenCalledTimes(initialCalls);
    api.profiles.get.mockResolvedValue({ ...profile, privacyState: { ...applied, state: "failed", effective: undefined, reasonCode: "PRIVACY_KERNEL_UNVERIFIED" } });
    await act(async () => { fireEvent.focus(window); });
    expect(screen.getByTestId("privacy-runtime").textContent).toContain("PRIVACY_KERNEL_UNVERIFIED");
    api.profiles.get.mockResolvedValue({ ...profile, privacyState: inactive });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(screen.getByTestId("privacy-runtime").textContent).toContain('"state":"inactive"');
    mounted.unmount(); expect(off).toHaveBeenCalledOnce();
  });
  it("does not let a delayed launch read overwrite a newer stop result", async () => {
    await mount(); fingerprintTab();
    let finishEarlier!: (value: Profile) => void;
    api.profiles.get.mockImplementationOnce(() => new Promise(resolve => { finishEarlier = resolve; }));
    await act(async () => onRunning({ kind: "launched", profileId: profile.id }));
    api.profiles.get.mockResolvedValue({ ...profile, privacyState: inactive });
    await act(async () => onRunning({ kind: "closed", profileId: profile.id, reason: "external-exit" }));
    await act(async () => finishEarlier(profile));
    expect(screen.getByTestId("privacy-runtime").textContent).toContain('"state":"inactive"');
  });
});
