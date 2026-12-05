import { changeControl, selectionValue } from "./fixtures/select-control";
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createInstance, type i18n } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import type { ReactElement } from "react";
import { profileSearchStatus, type Profile, type SearchApplicationResult, type SearchProviderId, type UpdateProfileInput } from "../../../packages/types/src/index";
import { resources } from "../src/shared/i18n/resources";
import { NewProfileSheet } from "../src/renderer/src/components/profile/NewProfileSheet";
import { ProfileEditSheet } from "../src/renderer/src/components/profile/ProfileEditSheet";
import { SearchProviderSection } from "../src/renderer/src/components/profile/SearchProviderSection";
import { Settings } from "../src/renderer/src/components/screens/Settings";

vi.mock("../src/renderer/src/components/atoms/Cube", () => ({ Cube: () => null }));
vi.mock("../src/renderer/src/components/profile/EmojiField", () => ({ EmojiField: () => null }));
vi.mock("../src/renderer/src/components/profile/FingerprintForm", () => ({ FingerprintForm: () => null }));
vi.mock("../src/renderer/src/components/profile/ExtensionsSection", () => ({ ExtensionsSection: () => null }));
vi.mock("../src/renderer/src/components/network/ProfileNetworkSection", () => ({ ProfileNetworkSection: () => null }));
vi.mock("../src/renderer/src/components/automation/ProfileAutomationSection", () => ({ ProfileAutomationSection: () => null }));
vi.mock("../src/renderer/src/components/automation/JevSettingsPanel", () => ({ JevSettingsPanel: () => null }));
vi.mock("../src/renderer/src/components/screens/LanguageSwitcher", () => ({ LanguageSwitcher: () => null }));

const baseProfile = { id: "owned", name: "Existing", tags: [], engine: "cloakbrowser", dataDir: "owned", createdAt: "2026-12-03", updatedAt: "2026-12-03", fingerprint: { device: "windows-laptop-intel", locale: "en-US", languages: ["en-US"], country: "US", timezone: "America/Los_Angeles", screen: { width: 1280, height: 800 } } } as Profile;
let language: i18n;
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function apiFixture(options: { profile?: Partial<Profile>; running?: boolean; application?: SearchApplicationResult; defaultProvider?: SearchProviderId } = {}) {
  let profile = { ...baseProfile, ...options.profile };
  let running = options.running ?? false;
  let application = options.application;
  let settings = { defaultSearchProvider: options.defaultProvider ?? "google", browserEngine: "cloakbrowser", uiLanguage: "en", closeToTray: true, mcpHttpEnabled: false, mcpHttpPort: 7777, autoUpdate: false, engineAutoUpdate: false, appProxyMode: "direct" };
  const searchListeners = new Set<(id: string) => void>();
  const runningListeners = new Set<(change: { profileId: string; kind: string }) => void>();
  const update = vi.fn(async (_id: string, patch: UpdateProfileInput) => {
    if (patch.searchProvider !== undefined) profile = { ...profile, searchProvider: patch.searchProvider ?? undefined, searchProviderManaged: patch.searchProvider !== null };
    if (patch.name !== undefined) profile = { ...profile, name: patch.name };
    return { ...profile };
  });
  const api = {
    settings: { get: vi.fn(async () => ({ ...settings })), update: vi.fn(async patch => { settings = { ...settings, ...patch }; return { ...settings }; }) },
    profiles: { update, create: vi.fn(async () => ({ ...profile })),
      searchState: vi.fn(async (_id: string) => profileSearchStatus(profile, running, application)),
      onSearchChanged: vi.fn((callback: (id: string) => void) => { searchListeners.add(callback); return () => searchListeners.delete(callback); }),
      onRunningChanged: vi.fn((callback: (change: { profileId: string; kind: string }) => void) => { runningListeners.add(callback); return () => runningListeners.delete(callback); }),
    },
    fingerprint: { generate: vi.fn(async () => baseProfile.fingerprint) },
    system: { info: vi.fn(async () => ({ appVersion: "test", platform: "win32" })) },
    update: { status: vi.fn(async () => ({ kind: "idle" })), lastChecked: vi.fn(async () => 0), onStatus: vi.fn(() => () => {}) },
    engine: { transferStatus: vi.fn().mockResolvedValue({ kind: "idle" }), onTransferStatus: vi.fn(() => () => {}), exportPackage: vi.fn(), importPackage: vi.fn(), status: vi.fn().mockResolvedValue({ kind: "ready", version: "123" }), onDownloadStatus: vi.fn().mockReturnValue(vi.fn()) },
    chromium: { status: vi.fn(async () => ({ kind: "ready", version: "test" })), onStatus: vi.fn(() => () => {}) },
    engineUpdate: { status: vi.fn(async () => ({ kind: "idle" })), onStatus: vi.fn(() => () => {}) },
    sandbox: { status: vi.fn(async () => ({ state: "n/a" })) },
  };
  Object.defineProperty(window, "multizen", { configurable: true, value: api });
  return { api, profile: () => profile,
    notifySearch(id = profile.id) { searchListeners.forEach(listener => listener(id)); },
    saveExternally(patch: Partial<Profile>) { profile = { ...profile, ...patch }; },
    stop() { running = false; runningListeners.forEach(listener => listener({ profileId: profile.id, kind: "closed" })); },
    setApplication(next: SearchApplicationResult) { application = next; },
    subscriptions: () => searchListeners.size + runningListeners.size,
  };
}
function wrap(ui: ReactElement) { return <I18nextProvider i18n={language}>{ui}</I18nextProvider>; }
async function mount(ui: ReactElement) { const result = render(wrap(ui)); await act(async () => {}); return result; }
beforeEach(async () => {
  language = createInstance();
  await language.use(initReactI18next).init({ lng: "en", fallbackLng: "en", resources, interpolation: { escapeValue: false } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

describe("new profile search preference", () => {
  it("waits for defaults and snapshots the resolved choice without changing the independent start page", async () => {
    const f = apiFixture(); const initial = await f.api.settings.get(); f.api.settings.get.mockClear(); const pending = deferred<Awaited<ReturnType<typeof f.api.settings.get>>>(); f.api.settings.get.mockReturnValue(pending.promise);
    await mount(<NewProfileSheet onCancel={vi.fn()} onCreated={vi.fn()} />);
    await changeControl(screen.getByPlaceholderText("e.g. acme — sales · west"), { target: { value: "Created" } });
    expect((screen.getByRole("button", { name: "Create", exact: true }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(screen.getByDisplayValue("Created"), { ctrlKey: true, key: "Enter" });
    expect(f.api.profiles.create).not.toHaveBeenCalled();
    await act(async () => pending.resolve({ ...initial, defaultSearchProvider: "bing" }));
    fireEvent.click(screen.getByRole("button", { name: "Browser", exact: true }));
    expect(selectionValue(screen.getByRole("combobox", { name: "Default search engine" }))).toBe("bing");
    fireEvent.click(screen.getByRole("combobox", { name: "Default search engine" }));
    expect(screen.getAllByRole("option").map(x => x.textContent)).toEqual(["Google", "Bing", "DuckDuckGo"]);
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Default search engine" }), { key: "Escape" });
    expect(screen.getByDisplayValue("https://duckduckgo.com/")).toBeTruthy();
    await changeControl(screen.getByRole("combobox", { name: "Default search engine" }), { target: { value: "duckduckgo" } });
    await act(async () => { await language.changeLanguage("zh-TW"); });
    expect(selectionValue(screen.getByRole("combobox", { name: "預設搜尋引擎" }))).toBe("duckduckgo");
    fireEvent.click(screen.getByRole("button", { name: "建立", exact: true })); await act(async () => {});
    expect(f.api.profiles.create).toHaveBeenCalledWith(expect.objectContaining({ searchProvider: "duckduckgo", startUrl: "https://duckduckgo.com/" }), { jevEnabled: false });
    expect(f.api.settings.get).toHaveBeenCalledTimes(1);
  });

  it("keeps draft input on default-load failure and only enables create after an explicit successful reread", async () => {
    const f = apiFixture(); f.api.settings.get.mockRejectedValueOnce(Error("offline"));
    await mount(<NewProfileSheet onCancel={vi.fn()} onCreated={vi.fn()} />);
    await changeControl(screen.getByPlaceholderText("e.g. acme — sales · west"), { target: { value: "Keep draft" } });
    expect(screen.getByRole("alert").textContent).toContain("Cannot read the default search engine");
    expect((screen.getByRole("button", { name: "Create", exact: true }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Read default again" })); await act(async () => {});
    expect(screen.getByDisplayValue("Keep draft")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Create", exact: true }) as HTMLButtonElement).disabled).toBe(false);
    expect(f.api.profiles.create).not.toHaveBeenCalled();
  });

  it("does not treat the fetched default as a user edit, but tracks changing only the search choice", async () => {
    const f = apiFixture({ defaultProvider: "bing" }); const dirty = vi.fn();
    await mount(<NewProfileSheet onCancel={vi.fn()} onCreated={vi.fn()} onDirtyChange={dirty} />);
    expect(dirty).not.toHaveBeenCalledWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Browser", exact: true }));
    await changeControl(screen.getByRole("combobox", { name: "Default search engine" }), { target: { value: "google" } });
    expect(dirty).toHaveBeenLastCalledWith(true);
    await changeControl(screen.getByRole("combobox", { name: "Default search engine" }), { target: { value: "bing" } });
    expect(dirty).toHaveBeenLastCalledWith(false); expect(f.api.profiles.update).not.toHaveBeenCalled();
  });
});

describe("existing profile search settings", () => {
  it("never sends a legacy reserved value in a metadata autosave; explicit search changes use only that field", async () => {
    vi.useFakeTimers(); const f = apiFixture({ profile: { searchProvider: "legacy-custom", searchProviderManaged: false } });
    await mount(<ProfileEditSheet profile={f.profile()} />);
    await changeControl(screen.getByDisplayValue("Existing"), { target: { value: "Renamed" } });
    await act(async () => { vi.advanceTimersByTime(650); });
    expect(f.api.profiles.update).toHaveBeenCalledTimes(1);
    expect(f.api.profiles.update.mock.calls[0]![1]).not.toHaveProperty("searchProvider");
    fireEvent.click(screen.getByRole("button", { name: "Browser", exact: true })); await act(async () => {});
    const select = screen.getByRole("combobox", { name: "Default search engine" });
    expect(selectionValue(select)).toBe("unmanaged");
    await changeControl(select, { target: { value: "bing" } }); await act(async () => {});
    expect(f.api.profiles.update).toHaveBeenLastCalledWith("owned", { searchProvider: "bing" });
    fireEvent.click(screen.getByRole("button", { name: "General", exact: true }));
    await changeControl(screen.getByDisplayValue("Renamed"), { target: { value: "Later name" } });
    await act(async () => { vi.advanceTimersByTime(650); });
    expect(f.api.profiles.update.mock.calls.at(-1)![1]).not.toHaveProperty("searchProvider");
  });

  it("preserves a running launch snapshot while saving another provider and cancelling management", async () => {
    const f = apiFixture({ running: true, profile: { searchProvider: "google", searchProviderManaged: true }, application: { state: "applied", requestedProvider: "google", actualProvider: "google", actualName: "Google" } });
    await mount(<SearchProviderSection profileId="owned" isRunning />);
    await changeControl(screen.getByRole("combobox", { name: "Default search engine" }), { target: { value: "bing" } }); await act(async () => {});
    expect(screen.getByText("Saved choice: Bing")).toBeTruthy(); expect(screen.getByText("Applied on this launch: Google")).toBeTruthy();
    expect(screen.getByText("The saved choice applies on the next launch.")).toBeTruthy();
    await changeControl(screen.getByRole("combobox", { name: "Default search engine" }), { target: { value: "unmanaged" } }); await act(async () => {});
    expect(f.api.profiles.update).toHaveBeenLastCalledWith("owned", { searchProvider: null });
    expect(screen.getByText("Applied on this launch: Google")).toBeTruthy();
    expect(screen.getByText("On the next launch, MultiZen will leave the browser’s search setting as it is.")).toBeTruthy();
    await act(async () => f.stop());
    expect(screen.queryByText("Applied on this launch: Google")).toBeNull();
    expect(screen.getByText("MultiZen will not change this profile’s search engine.")).toBeTruthy();
  });

  it("reads external changes, ignores other profiles, and releases subscriptions", async () => {
    const f = apiFixture({ profile: { searchProvider: "google", searchProviderManaged: true } });
    const view = await mount(<SearchProviderSection profileId="owned" />); const reads = f.api.profiles.searchState.mock.calls.length;
    await act(async () => f.notifySearch("other")); expect(f.api.profiles.searchState).toHaveBeenCalledTimes(reads);
    f.saveExternally({ searchProvider: "duckduckgo" }); await act(async () => f.notifySearch());
    expect(screen.getByText("Saved choice: DuckDuckGo")).toBeTruthy(); expect(f.api.profiles.update).not.toHaveBeenCalled();
    view.unmount(); expect(f.subscriptions()).toBe(0);
  });

  it("ignores stale reads and does not let an event racing a save overwrite its final readback", async () => {
    const f = apiFixture({ profile: { searchProvider: "google", searchProviderManaged: true } });
    const stale = deferred<Awaited<ReturnType<typeof f.api.profiles.searchState>>>();
    f.api.profiles.searchState.mockReturnValueOnce(stale.promise);
    await mount(<SearchProviderSection profileId="owned" />);
    f.saveExternally({ searchProvider: "bing" }); await act(async () => f.notifySearch());
    expect(screen.getByText("Saved choice: Bing")).toBeTruthy();
    await act(async () => stale.resolve(profileSearchStatus({ searchProvider: "google", searchProviderManaged: true }, false)));
    expect(screen.queryByText("Saved choice: Google")).toBeNull();
    const pending = deferred<Profile>(); f.api.profiles.update.mockReturnValueOnce(pending.promise);
    await changeControl(screen.getByRole("combobox", { name: "Default search engine" }), { target: { value: "duckduckgo" } });
    await act(async () => f.notifySearch());
    expect((screen.getByRole("combobox", { name: "Default search engine" }) as HTMLSelectElement).disabled).toBe(true);
    f.saveExternally({ searchProvider: "duckduckgo" }); await act(async () => pending.resolve(f.profile()));
    expect(screen.getByText("Saved choice: DuckDuckGo")).toBeTruthy(); expect(f.api.profiles.update).toHaveBeenCalledTimes(1);
  });

  it("does not invent an unchanged actual provider when both save acknowledgement and readback fail", async () => {
    const f = apiFixture({ running: true, profile: { searchProvider: "google", searchProviderManaged: true }, application: { state: "applied", actualProvider: "google" } });
    await mount(<SearchProviderSection profileId="owned" isRunning />);
    f.api.profiles.update.mockRejectedValueOnce({ errorCode: "PROFILE_UPDATE_FAILED" }); f.api.profiles.searchState.mockRejectedValueOnce({ errorCode: "SEARCH_STATE_UNAVAILABLE" });
    await changeControl(screen.getByRole("combobox", { name: "Default search engine" }), { target: { value: "bing" } }); await act(async () => {});
    expect(screen.getByText("The saved choice and launch result could not be confirmed.")).toBeTruthy();
    expect(screen.queryByText("Applied on this launch: Google")).toBeNull();
    expect((screen.getByRole("combobox", { name: "Default search engine" }) as HTMLSelectElement).disabled).toBe(true);
    expect(f.api.profiles.update).toHaveBeenCalledTimes(1);
  });

  it("switching the keyed profile during a pending save does not strand the new profile or apply the old response to it", async () => {
    const f = apiFixture({ profile: { searchProvider: "google", searchProviderManaged: true } });
    f.api.profiles.searchState.mockImplementation(async id => profileSearchStatus({ searchProviderManaged: true, searchProvider: id === "owned" ? "google" : "bing" }, false));
    const view = await mount(<SearchProviderSection key="owned" profileId="owned" />);
    const pending = deferred<Profile>(); f.api.profiles.update.mockReturnValueOnce(pending.promise);
    await changeControl(screen.getByRole("combobox", { name: "Default search engine" }), { target: { value: "duckduckgo" } });
    expect((screen.getByRole("combobox", { name: "Default search engine" }) as HTMLSelectElement).disabled).toBe(true);
    view.rerender(wrap(<SearchProviderSection key="other" profileId="other" />)); await act(async () => {});
    const current = screen.getByRole("combobox", { name: "Default search engine" }) as HTMLSelectElement;
    expect(current.disabled).toBe(false); expect(current.value).toBe("bing");
    await act(async () => pending.resolve({ ...f.profile(), searchProvider: "duckduckgo" }));
    expect(current.disabled).toBe(false); expect(current.value).toBe("bing");
    expect(f.api.profiles.update).toHaveBeenCalledExactlyOnceWith("owned", { searchProvider: "duckduckgo" });
  });

  it("translates an existing unverified launch result without mutating the saved choice", async () => {
    const f = apiFixture({ running: true, profile: { searchProvider: "bing", searchProviderManaged: true }, application: { state: "unverified", requestedProvider: "bing", reasonCode: "SEARCH_ENGINE_UNVERIFIED" } });
    await mount(<SearchProviderSection profileId="owned" isRunning />);
    const selected = screen.getByRole("combobox", { name: "Default search engine" });
    await act(async () => { await language.changeLanguage("zh-CN"); });
    expect(screen.getByRole("combobox", { name: "默认搜索引擎" })).toBe(selected);
    expect(screen.getByText("当前浏览器内核版本尚未验证搜索设置能力。")).toBeTruthy();
    expect(selectionValue(selected)).toBe("bing"); expect(f.api.profiles.update).not.toHaveBeenCalled();
  });

  it("locks engine changes during startup while leaving search choices available for the next launch", async () => {
    const f = apiFixture({ profile: { searchProvider: "google", searchProviderManaged: true } });
    await mount(<ProfileEditSheet profile={f.profile()} isLaunching />);
    fireEvent.click(screen.getByRole("button", { name: "Browser", exact: true })); await act(async () => {});
    expect((screen.getByRole("button", { name: /CloakBrowser/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Camoufox", exact: true }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("combobox", { name: "Default search engine" }) as HTMLSelectElement).disabled).toBe(false);
    expect(screen.getByText(resources.en.profiles.search.launching)).toBeTruthy();
  });

  it("retains a stopped launch failure separately from the next saved choice in all three languages", async () => {
    const f = apiFixture({ profile: { searchProvider: "bing", searchProviderManaged: true }, application: { state: "failed", requestedProvider: "google", reasonCode: "SEARCH_STATE_UNAVAILABLE" } });
    await mount(<SearchProviderSection profileId="owned" />);
    for (const locale of ["en", "zh-CN", "zh-TW"] as const) {
      await act(async () => { await language.changeLanguage(locale); });
      const messages = resources[locale].profiles.search;
      expect(selectionValue(screen.getByRole("combobox", { name: messages.label }))).toBe("bing");
      expect(screen.getByText(messages.nextLaunch)).toBeTruthy();
      expect(screen.getByText(messages.lastAttempt.failed)).toBeTruthy();
      expect(screen.getByText(messages.lastAttempt.requested.replace("{{provider}}", "Google"))).toBeTruthy();
      expect(screen.getByRole("alert").textContent).toContain(messages.lastAttempt.reason.replace("{{reason}}", resources[locale].errors.SEARCH_STATE_UNAVAILABLE));
      expect(screen.queryByText(messages.state.applied.replace("{{provider}}", "Google"))).toBeNull();
    }
    expect(f.api.profiles.update).not.toHaveBeenCalled();
  });

  it("keeps the previous unverified attempt after cancelling management and drops history after a successful attempt", async () => {
    const f = apiFixture({ profile: { searchProvider: "google", searchProviderManaged: true }, application: { state: "unverified", requestedProvider: "google", reasonCode: "SEARCH_ENGINE_UNVERIFIED" } });
    await mount(<SearchProviderSection profileId="owned" />);
    await changeControl(screen.getByRole("combobox", { name: "Default search engine" }), { target: { value: "unmanaged" } });
    await act(async () => {});
    expect(screen.getByText(resources.en.profiles.search.unmanagedHint)).toBeTruthy();
    expect(screen.getByText(resources.en.profiles.search.lastAttempt.unverified)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(resources.en.errors.SEARCH_ENGINE_UNVERIFIED);
    expect(f.api.profiles.update).toHaveBeenCalledExactlyOnceWith("owned", { searchProvider: null });
    await act(async () => { f.setApplication({ state: "applied", requestedProvider: "google", actualProvider: "google" }); f.notifySearch(); });
    expect(screen.queryByText(resources.en.profiles.search.lastAttempt.unverified)).toBeNull();
    expect(screen.queryByText("Applied on this launch: Google")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(resources.en.profiles.search.unmanagedHint)).toBeTruthy();
  });
});

describe("global search settings", () => {
  it("saves only the search field and disables overlapping saves", async () => {
    const f = apiFixture(); await mount(<Settings onImport={vi.fn()} />);
    const pending = deferred<Awaited<ReturnType<typeof f.api.settings.get>>>(); f.api.settings.update.mockReturnValueOnce(pending.promise);
    const select = screen.getByRole("combobox", { name: "New profile default search engine" });
    await changeControl(select, { target: { value: "bing" } });
    expect((select as HTMLSelectElement).disabled).toBe(true);
    expect(f.api.settings.update).toHaveBeenCalledExactlyOnceWith({ defaultSearchProvider: "bing" });
    expect(f.api.profiles.update).not.toHaveBeenCalled();
    await act(async () => pending.resolve({ ...(await f.api.settings.get()), defaultSearchProvider: "bing" }));
    expect(selectionValue(select)).toBe("bing"); expect((select as HTMLSelectElement).disabled).toBe(false);
  });

  it("reads authoritative global state after a failed save instead of retaining an optimistic choice", async () => {
    const f = apiFixture(); await mount(<Settings onImport={vi.fn()} />);
    f.api.settings.update.mockRejectedValueOnce({ errorCode: "SETTINGS_SAVE_FAILED" });
    const select = screen.getByRole("combobox", { name: "New profile default search engine" });
    await changeControl(select, { target: { value: "duckduckgo" } }); await act(async () => {});
    expect(selectionValue(select)).toBe("google"); expect(f.api.settings.get).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert").textContent).toContain(resources.en.errors.SETTINGS_SAVE_FAILED);
    expect(f.api.settings.update).toHaveBeenCalledTimes(1);
  });

  it("retains a confirmed changed global choice after losing the save acknowledgement", async () => {
    const f = apiFixture(); await mount(<Settings onImport={vi.fn()} />);
    const original = f.api.settings.update.getMockImplementation()!;
    f.api.settings.update.mockImplementationOnce(async patch => { await original(patch); throw { errorCode: "SETTINGS_SAVE_FAILED" }; });
    const select = screen.getByRole("combobox", { name: "New profile default search engine" });
    await changeControl(select, { target: { value: "bing" } }); await act(async () => {});
    expect(selectionValue(select)).toBe("bing");
    expect(f.api.settings.update).toHaveBeenCalledTimes(1);
  });

  it("marks unknown global state after a failed save and failed readback, then recovers by reading without replaying the write", async () => {
    const f = apiFixture(); await mount(<Settings onImport={vi.fn()} />);
    f.api.settings.update.mockRejectedValueOnce({ errorCode: "SETTINGS_SAVE_FAILED" });
    f.api.settings.get.mockRejectedValueOnce({ errorCode: "SEARCH_DEFAULT_LOAD_FAILED" });
    const select = screen.getByRole("combobox", { name: "New profile default search engine" }) as HTMLSelectElement;
    await changeControl(select, { target: { value: "bing" } }); await act(async () => {});
    expect(selectionValue(select)).toBe("unknown"); expect(select.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Read saved preference" })); await act(async () => {});
    expect(selectionValue(select)).toBe("google"); expect(select.disabled).toBe(false);
    expect(f.api.settings.update).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
