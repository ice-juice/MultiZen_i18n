// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import type { ReactNode } from "react";
import type { Profile } from "@multizen/types";
import { createI18n, resources } from "../src/shared/i18n/resources";
import type { AutomationProfileStatus, JevUiStatus } from "../src/shared/automation";
import { UI_ERROR_MESSAGE_PREFIX } from "../src/shared/i18n/types";
import { JevSettingsPanel } from "../src/renderer/src/components/automation/JevSettingsPanel";
import { ProfileAutomationSection } from "../src/renderer/src/components/automation/ProfileAutomationSection";
import { ProfileEditSheet } from "../src/renderer/src/components/profile/ProfileEditSheet";
import { NewProfileSheet } from "../src/renderer/src/components/profile/NewProfileSheet";

vi.mock("../src/renderer/src/components/profile/EmojiField", () => ({ EmojiField: () => null }));
vi.mock("../src/renderer/src/components/profile/FingerprintForm", () => ({ FingerprintForm: () => null }));
vi.mock("../src/renderer/src/components/profile/BrowserSection", () => ({ BrowserSection: () => null, DEFAULT_START_URL: "about:blank" }));
vi.mock("../src/renderer/src/components/profile/ExtensionsSection", () => ({ ExtensionsSection: () => null }));
vi.mock("../src/renderer/src/components/network/ProfileNetworkSection", () => ({ ProfileNetworkSection: () => null }));
vi.mock("../src/renderer/src/components/atoms/Cube", () => ({ Cube: () => null }));

afterEach(() => { cleanup(); vi.useRealTimers(); });

const en = resources.en;
const profile = { id: "profile-a", name: "Original", tags: [], fingerprint: {}, engine: "cloakbrowser",
  automation: { schemaVersion: 1, jevEnabled: true }, automationRevision: 0 } as unknown as Profile;

function profileState(enabled = false, revision = 0): AutomationProfileStatus {
  return { config: { schemaVersion: 1, jevEnabled: enabled }, revision,
    effectiveMode: "standard", availability: "unavailable", reason: enabled ? "JEV_KEY_MISSING" : "PROFILE_DISABLED" };
}

function jevState(configured = false): JevUiStatus {
  return {
    model: "jev-1.14.0", network: { available: true },
    credential: { configured, readable: configured, credentialRevision: configured ? "key-1" : "none", lastTest: null },
    rules: { factory_version: "factory-1", source_revision: null, accepted_user_revision: null,
      validation_status: "missing", effective_for: "new_jobs", using_last_valid: false,
      jev_available: true, user_rules_bytes: 0, error: null, factory_document: "F01 — Factory constraints", factory_readonly: true },
  };
}

function apiFixture() {
  let currentPolicy = profileState();
  let currentJev = jevState();
  const listeners = new Set<() => void>();
  const api = {
    automation: {
      profileGet: vi.fn(async () => currentPolicy),
      profileSet: vi.fn(async (_id: string, _revision: number, enabled: boolean) => {
        currentPolicy = profileState(enabled, currentPolicy.revision + 1);
        return currentPolicy;
      }),
    },
    jev: {
      status: vi.fn(async () => currentJev),
      saveKey: vi.fn(async (_key: string) => { currentJev = jevState(true); return currentJev; }),
      deleteKey: vi.fn(async () => { currentJev = jevState(); return currentJev; }),
      test: vi.fn(async () => {
        currentJev = { ...currentJev, credential: { ...currentJev.credential,
          lastTest: { status: "passed", checkedAt: "2026-12-01T10:00:00.000Z" } } };
        return currentJev;
      }),
      rulesOpen: vi.fn(async (method: "system_default" | "choose_application") => ({ status: "opened" as const, method, message: "raw diagnostics" })),
      rulesReveal: vi.fn(async () => ({ status: "revealed" as const, message: "raw diagnostics" })),
      rulesReload: vi.fn(async () => currentJev),
      onChanged: vi.fn((listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }),
    },
    profiles: {
      create: vi.fn(async () => profile),
      update: vi.fn(async () => profile),
    },
    fingerprint: { generate: vi.fn(async () => ({})) },
    settings: { get: vi.fn(async () => ({ browserEngine: "cloakbrowser" })) },
  };
  Object.defineProperty(window, "multizen", { configurable: true, value: api });
  return { api, setPolicy: (state: AutomationProfileStatus) => { currentPolicy = state; },
    setJev: (state: JevUiStatus) => { currentJev = state; },
    emit: () => listeners.forEach(listener => listener()), listeners };
}

function renderUi(children: ReactNode, language: "en" | "zh-CN" | "zh-TW" = "en") {
  const i18n = createI18n(language);
  return { ...render(<I18nextProvider i18n={i18n}>{children}</I18nextProvider>), i18n };
}

describe("profile automation consent", () => {
  it("saves the switch immediately with CAS even without a key and keeps standard mode visible", async () => {
    const { api } = apiFixture();
    renderUi(<ProfileAutomationSection mode="existing" profileId={profile.id} />);
    const toggle = screen.getByRole("checkbox") as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(false);
    expect(screen.getByText(en.profiles.automation.state.standard)).toBeTruthy();
    fireEvent.click(toggle);
    expect(api.automation.profileSet).toHaveBeenCalledExactlyOnceWith(profile.id, 0, true);
    await screen.findByText(en.profiles.automation.state.missingKey);
    expect(toggle.checked).toBe(true);
    expect(api.profiles.update).not.toHaveBeenCalled();
    expect(api.jev.test).not.toHaveBeenCalled();
    expect(api.jev.saveKey).not.toHaveBeenCalled();
  });

  it("shows a running Jev subtask while allowing its switch to be turned off immediately", async () => {
    const { api, setPolicy } = apiFixture();
    setPolicy({ ...profileState(true, 4), effectiveMode: "jev", availability: "ready",
      runtime: { busy: true, jobState: "running", phase: "dispatching", unresolvedActions: 0 } });
    api.automation.profileSet.mockResolvedValueOnce({ ...profileState(false, 5),
      runtime: { busy: true, jobState: "cancelling", phase: "settling", unresolvedActions: 0 } });
    renderUi(<ProfileAutomationSection mode="existing" profileId={profile.id} />);
    await screen.findByText(en.profiles.automation.state.running);
    const toggle = screen.getByRole("checkbox") as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    fireEvent.click(toggle);
    expect(api.automation.profileSet).toHaveBeenCalledExactlyOnceWith(profile.id, 4, false);
    await screen.findByText(en.profiles.automation.state.cancelling);
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(false);
    expect(screen.queryByText(en.profiles.automation.state.standard)).toBeNull();
    expect(api.jev.test).not.toHaveBeenCalled();
  });

  it("keeps cancellation visible until an event confirms settlement, including an event arriving during save", async () => {
    const { api, setPolicy, emit } = apiFixture();
    setPolicy({ ...profileState(false, 7), runtime: { busy: true, jobState: "cancelling", unresolvedActions: 0 } });
    renderUi(<ProfileAutomationSection mode="existing" profileId={profile.id} />);
    await screen.findByText(en.profiles.automation.state.cancelling);
    const toggle = screen.getByRole("checkbox") as HTMLInputElement;
    expect(toggle.disabled).toBe(false);
    let saved!: (state: AutomationProfileStatus) => void;
    api.automation.profileSet.mockImplementationOnce(() => new Promise(resolve => { saved = resolve; }));
    fireEvent.click(toggle);
    const settled = { ...profileState(true, 8), runtime: { busy: false, unresolvedActions: 0 } };
    setPolicy(settled);
    await act(async () => emit());
    expect(api.automation.profileGet).toHaveBeenCalledTimes(1);
    await act(async () => saved({ ...profileState(true, 8), runtime: { busy: true, jobState: "cancelling", unresolvedActions: 0 } }));
    await screen.findByText(en.profiles.automation.state.missingKey);
    expect(screen.queryByText(en.profiles.automation.state.cancelling)).toBeNull();
    expect(api.automation.profileGet).toHaveBeenCalledTimes(2);
    expect(toggle.disabled).toBe(false);
    expect(api.jev.status).not.toHaveBeenCalled();
    expect(api.jev.test).not.toHaveBeenCalled();
  });

  it("prioritizes unresolved results over disabled consent and cancellation, with translated observation guidance", async () => {
    const { api, setPolicy } = apiFixture();
    setPolicy({ ...profileState(false, 9), runtime: { busy: true, jobState: "cancelling", unresolvedActions: 2 } });
    const { i18n } = renderUi(<ProfileAutomationSection mode="existing" profileId={profile.id} />, "zh-CN");
    await screen.findByText(resources["zh-CN"].profiles.automation.state.outcomeUnknown);
    expect(screen.queryByText(resources["zh-CN"].profiles.automation.state.standard)).toBeNull();
    expect(screen.queryByText(resources["zh-CN"].profiles.automation.state.cancelling)).toBeNull();
    const toggle = screen.getByRole("checkbox") as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(false);
    await act(async () => { await i18n.changeLanguage("zh-TW"); });
    expect(screen.getByText(resources["zh-TW"].profiles.automation.state.outcomeUnknown)).toBeTruthy();
    expect(api.automation.profileGet).toHaveBeenCalledTimes(1);
    expect(api.jev.test).not.toHaveBeenCalled();
  });

  it("reads the latest revision after a conflicting save and never silently retries it", async () => {
    const { api, setPolicy } = apiFixture();
    setPolicy(profileState(true, 3));
    api.automation.profileSet.mockImplementationOnce(async () => {
      setPolicy(profileState(true, 5));
      throw new Error(`${UI_ERROR_MESSAGE_PREFIX}${JSON.stringify({ errorCode: "AUTOMATION_CONFLICT" })}`);
    });
    renderUi(<ProfileAutomationSection mode="existing" profileId={profile.id} />);
    const toggle = screen.getByRole("checkbox") as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    fireEvent.click(toggle);
    await screen.findByText(en.errors.AUTOMATION_CONFLICT);
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(true);
    expect(api.automation.profileGet).toHaveBeenCalledTimes(2);
    expect(api.automation.profileSet).toHaveBeenCalledTimes(1);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.checked).toBe(false));
    expect(api.automation.profileSet).toHaveBeenLastCalledWith(profile.id, 5, false);
  });

  it("locks an uncertain switch after failed readback until the user refreshes", async () => {
    const { api } = apiFixture();
    api.automation.profileSet.mockRejectedValueOnce({ errorCode: "AUTOMATION_UNAVAILABLE" });
    api.automation.profileGet.mockResolvedValueOnce(profileState()).mockRejectedValueOnce(new Error("private diagnostics"));
    renderUi(<ProfileAutomationSection mode="existing" profileId={profile.id} />);
    const toggle = screen.getByRole("checkbox") as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    fireEvent.click(toggle);
    await screen.findByText(en.profiles.automation.statusUnknown);
    expect(toggle.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: en.profiles.automation.refresh }));
    await waitFor(() => expect(toggle.disabled).toBe(false));
  });

  it("a pending 600 ms metadata save cannot write back the old automation intent", async () => {
    vi.useFakeTimers();
    const { api, setPolicy } = apiFixture();
    setPolicy(profileState(true, 0));
    renderUi(<ProfileEditSheet profile={profile} />);
    await act(async () => {});
    fireEvent.change(screen.getByDisplayValue("Original"), { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: en.profiles.section.automation }));
    await act(async () => {});
    const toggle = screen.getByRole("checkbox") as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    await act(async () => { fireEvent.click(toggle); });
    expect(api.automation.profileSet).toHaveBeenCalledExactlyOnceWith(profile.id, 0, false);
    expect(api.profiles.update).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(api.profiles.update).toHaveBeenCalledTimes(1);
    const [id, patch] = api.profiles.update.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(id).toBe(profile.id);
    expect(patch.name).toBe("Renamed");
    expect(Object.keys(patch).some(key => /automation|jev/i.test(key))).toBe(false);
    expect(toggle.checked).toBe(false);
  });

  it("new profiles default off, retain an editable draft without a key, and create with explicit intent", async () => {
    const { api } = apiFixture();
    const onDirtyChange = vi.fn();
    const onCreated = vi.fn();
    renderUi(<NewProfileSheet onCancel={vi.fn()} onCreated={onCreated} onDirtyChange={onDirtyChange} />);
    fireEvent.click(screen.getByRole("button", { name: en.profiles.section.automation }));
    const toggle = screen.getByRole("checkbox") as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    await screen.findByText(en.profiles.automation.state.missingKey);
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(api.automation.profileSet).not.toHaveBeenCalled();
    expect(api.profiles.create).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: en.profiles.section.general }));
    fireEvent.change(screen.getByPlaceholderText(en.profiles.placeholder.name), { target: { value: "New profile" } });
    fireEvent.click(screen.getByRole("button", { name: en.profiles.action.create, exact: true }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(profile.id, false));
    expect(api.profiles.create).toHaveBeenCalledWith(expect.objectContaining({ name: "New profile" }), { jevEnabled: true });
    const payload = api.profiles.create.mock.calls[0]?.[0];
    expect(payload).not.toHaveProperty("automation");
    expect(api.jev.test).not.toHaveBeenCalled();
  });
});

describe("Jev settings", () => {
  it("never reads a saved secret into the input, clears successful saves and deletes only explicitly", async () => {
    const { api } = apiFixture();
    const { container } = renderUi(<JevSettingsPanel />);
    let input = await screen.findByLabelText(en.settings.jev.apiKey) as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.value).toBe("");
    expect((screen.getByRole("button", { name: en.settings.jev.saveKey }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: en.settings.jev.test }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: "SYNTHETIC_UI_SECRET" } });
    fireEvent.click(screen.getByRole("button", { name: en.settings.jev.saveKey }));
    await screen.findByText(en.settings.jev.keySaved);
    expect(api.jev.saveKey).toHaveBeenCalledExactlyOnceWith("SYNTHETIC_UI_SECRET");
    input = screen.getByLabelText(en.settings.jev.replaceKey) as HTMLInputElement;
    expect(input.value).toBe("");
    expect(container.textContent).not.toContain("SYNTHETIC_UI_SECRET");
    expect((screen.getByRole("button", { name: en.settings.jev.saveReplacement }) as HTMLButtonElement).disabled).toBe(true);
    expect(api.jev.deleteKey).not.toHaveBeenCalled();
    expect(api.automation.profileSet).not.toHaveBeenCalled();
    expect(api.jev.test).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: en.settings.jev.deleteKey }));
    await screen.findByText(en.settings.jev.keyDeleted);
    expect(api.jev.deleteKey).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText(en.settings.jev.apiKey) as HTMLInputElement).value).toBe("");
  });

  it("tests only on an explicit click and shows the result as a past test", async () => {
    const { api, setJev, emit } = apiFixture();
    setJev(jevState(true));
    renderUi(<JevSettingsPanel />);
    await screen.findByText(en.settings.jev.notTested);
    await act(async () => { emit(); window.dispatchEvent(new Event("focus")); });
    expect(api.jev.test).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: en.settings.jev.test }));
    await screen.findByText(text => text.startsWith(en.settings.jev.testPassed));
    expect(api.jev.test).toHaveBeenCalledTimes(1);
    expect(api.automation.profileSet).not.toHaveBeenCalled();
  });

  it("uses external document operations and keeps factory rules read-only", async () => {
    const { api } = apiFixture();
    const { container } = renderUi(<JevSettingsPanel />);
    await screen.findByText(en.settings.jev.rules.state.missing);
    expect(container.querySelector("textarea, [contenteditable=true]")).toBeNull();
    expect(screen.getByLabelText(en.settings.jev.rules.factoryReadonly).tagName).toBe("PRE");
    fireEvent.click(screen.getByRole("button", { name: en.settings.jev.rules.chooseApplication }));
    await screen.findByText(en.settings.jev.rules.opened);
    expect(api.jev.rulesOpen).toHaveBeenLastCalledWith("choose_application");
    expect(api.jev.rulesReload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: en.settings.jev.rules.openDefault }));
    await waitFor(() => expect(api.jev.rulesOpen).toHaveBeenLastCalledWith("system_default"));
    await waitFor(() => expect((screen.getByRole("button", { name: en.settings.jev.rules.reveal }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: en.settings.jev.rules.reveal }));
    await screen.findByText(en.settings.jev.rules.revealed);
    fireEvent.click(screen.getByRole("button", { name: en.settings.jev.rules.reload }));
    await waitFor(() => expect(api.jev.rulesReload).toHaveBeenCalledTimes(1));
    expect(api.jev.test).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("raw diagnostics");
  });

  it("shows source and accepted versions after external changes without exposing raw error text", async () => {
    const { api, setJev, emit, listeners } = apiFixture();
    const { container, unmount } = renderUi(<JevSettingsPanel />);
    await screen.findByText(en.settings.jev.rules.state.missing);
    const next = jevState();
    next.rules = { ...next.rules, validation_status: "invalid", source_revision: "source-bad", accepted_user_revision: "accepted-good", using_last_valid: true,
      error: { code: "JEV_USER_RULES_INVALID", message: "SYNTHETIC_RAW_SECRET" } };
    setJev(next);
    await act(async () => emit());
    await screen.findByText(en.settings.jev.rules.lastValid.replace("{{version}}", "accepted-good"));
    expect(screen.getByText(en.settings.jev.rules.sourceVersion.replace("{{version}}", "source-bad"))).toBeTruthy();
    expect(screen.getByText(en.errors.JEV_USER_RULES_INVALID)).toBeTruthy();
    expect(container.textContent).not.toContain("SYNTHETIC_RAW_SECRET");
    expect(api.jev.test).not.toHaveBeenCalled();
    unmount();
    expect(listeners.size).toBe(0);
  });

  it("translates English, simplified and traditional Chinese without losing an unsaved key", async () => {
    const { api } = apiFixture();
    const { i18n } = renderUi(<JevSettingsPanel />);
    const input = await screen.findByLabelText(en.settings.jev.apiKey) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "SYNTHETIC_DRAFT_KEY" } });
    await act(async () => { await i18n.changeLanguage("zh-CN"); });
    expect(screen.getByLabelText(resources["zh-CN"].settings.jev.apiKey)).toBe(input);
    expect(input.value).toBe("SYNTHETIC_DRAFT_KEY");
    expect(screen.getByRole("button", { name: resources["zh-CN"].settings.jev.rules.chooseApplication })).toBeTruthy();
    await act(async () => { await i18n.changeLanguage("zh-TW"); });
    expect(screen.getByRole("button", { name: resources["zh-TW"].settings.jev.rules.chooseApplication })).toBeTruthy();
    expect(api.jev.status).toHaveBeenCalledTimes(1);
    expect(api.jev.test).not.toHaveBeenCalled();
  });

  it("renders a local unavailable state when an older bridge has no Jev API", async () => {
    Object.defineProperty(window, "multizen", { configurable: true, value: {} });
    const { container } = renderUi(<JevSettingsPanel />);
    await screen.findByText(en.errors.JEV_UNAVAILABLE);
    expect(container.querySelector("input")).toBeNull();
  });
});
