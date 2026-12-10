import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import { createI18n } from "../src/shared/i18n/resources";
import type { FingerprintConfig, Profile } from "@multizen/types";
import { ProfileEditSheet } from "../src/renderer/src/components/profile/ProfileEditSheet";

vi.mock("../src/renderer/src/components/profile/EmojiField", () => ({ EmojiField: () => null }));
vi.mock("../src/renderer/src/components/profile/ExtensionsSection", () => ({ ExtensionsSection: () => null }));
vi.mock("../src/renderer/src/components/profile/SearchProviderSection", () => ({ SearchProviderSection: () => null }));
vi.mock("../src/renderer/src/components/network/ProfileNetworkSection", () => ({ ProfileNetworkSection: () => null }));
vi.mock("../src/renderer/src/components/profile/FingerprintForm", () => ({
  FingerprintForm: ({ fingerprint }: { fingerprint: FingerprintConfig }) => <output data-testid="identity">{JSON.stringify(fingerprint)}</output>,
}));

const identity = { schemaVersion: 1, revision: 1, generatorVersion: "test", origin: "generated", cloakbrowserSeed: "10001" } as const;
const initial = { id: "identity-review", name: "Existing", tags: [], engine: "cloakbrowser",
  fingerprint: { seed: "saved-seed", device: "windows-laptop-intel", timezone: "America/New_York", hardwareConcurrency: 8, identity },
} as Profile;

beforeEach(() => vi.useFakeTimers());
afterEach(async () => { cleanup(); await act(async () => {}); vi.useRealTimers(); vi.clearAllMocks(); });

it("never treats general-field edits made during an identity restoration as already saved", async () => {
  let finishRestore!: (profile: Profile) => void;
  const update = vi.fn().mockImplementation((_id: string, patch: Partial<Profile>) => Promise.resolve({ ...initial, ...patch }));
  const api = {
    settings: { get: vi.fn().mockResolvedValue({ browserEngine: "cloakbrowser" }) },
    profiles: { get: vi.fn().mockResolvedValue(initial), update, createIdentityCopy: vi.fn(), onRunningChanged: vi.fn(() => () => {}) },
    fingerprint: {
      revisions: vi.fn().mockResolvedValue([{ revision: 1, reason: "current", createdAt: "2026-12-09" }, { revision: 0, reason: "migration", createdAt: "2026-12-08" }]),
      restore: vi.fn(() => new Promise<Profile>(resolve => { finishRestore = resolve; })),
    },
  };
  Object.defineProperty(window, "multizen", { configurable: true, value: api });
  const mounted = render(<I18nextProvider i18n={createI18n("en")}><ProfileEditSheet profile={initial} /></I18nextProvider>);
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Fingerprint", exact: true }));
  const details = screen.getByText("Identity history and copies").closest("details")!;
  details.open = true;
  await act(async () => fireEvent(details, new Event("toggle")));
  fireEvent.click(screen.getByRole("button", { name: "Restore identity" }));
  expect(api.fingerprint.restore).toHaveBeenCalledTimes(1);

  // Either lock all editor fields during restore, or preserve and save their
  // pending values. Both choices keep user input safe.
  const general = screen.getByRole("button", { name: "General", exact: true });
  let edited = false;
  if (!general.matches(":disabled") && general.getAttribute("aria-disabled") !== "true") {
    fireEvent.click(general);
    const name = screen.getByDisplayValue("Existing");
    if (!name.matches(":disabled") && name.getAttribute("readonly") === null) {
      fireEvent.change(name, { target: { value: "Renamed during restore" } });
      edited = true;
    }
  }
  await act(async () => finishRestore({ ...initial, fingerprint: { ...initial.fingerprint, identity: { ...identity, revision: 2 } } }));
  await act(async () => vi.advanceTimersByTimeAsync(700));
  if (edited) {
    expect(update.mock.calls.some(call => call[1].name === "Renamed during restore")).toBe(true);
    expect(screen.getByDisplayValue("Renamed during restore")).toBeTruthy();
  }
  mounted.unmount();
});

it("an old editor's delayed save cannot lend its identity to a newly opened profile", async () => {
  let finishFirst!: (profile: Profile) => void;
  const other = { ...initial, id: "second-profile", name: "Second", fingerprint: {
    ...initial.fingerprint, seed: "other-seed", identity: { ...identity, revision: 7 },
  } } as Profile;
  const update = vi.fn().mockImplementation((id: string, patch: Partial<Profile>) => {
    if (id === initial.id && !finishFirst) return new Promise<Profile>(resolve => { finishFirst = resolve; });
    return Promise.resolve({ ...(id === initial.id ? initial : other), ...patch });
  });
  const api = {
    settings: { get: vi.fn().mockResolvedValue({ browserEngine: "cloakbrowser" }) },
    profiles: { get: vi.fn().mockResolvedValue(initial), update, createIdentityCopy: vi.fn(), onRunningChanged: vi.fn(() => () => {}) },
    fingerprint: { revisions: vi.fn().mockResolvedValue([]), restore: vi.fn() },
  };
  Object.defineProperty(window, "multizen", { configurable: true, value: api });
  const i18n = createI18n("en");
  const content = (profile: Profile) => <I18nextProvider i18n={i18n}><ProfileEditSheet key={profile.id} profile={profile} /></I18nextProvider>;
  const mounted = render(content(initial));
  await act(async () => {});
  fireEvent.change(screen.getByDisplayValue("Existing"), { target: { value: "First pending" } });
  await act(async () => vi.advanceTimersByTimeAsync(700));
  expect(update.mock.calls[0]![2]).toBe(1);
  mounted.rerender(content(other));
  await act(async () => {});
  fireEvent.change(screen.getByDisplayValue("Second"), { target: { value: "Second edited" } });
  await act(async () => vi.advanceTimersByTimeAsync(700));
  const secondCall = update.mock.calls.find(call => call[0] === other.id)!;
  expect(secondCall[2]).toBe(7);
  expect(secondCall[1].fingerprint.seed).toBe("other-seed");
  await act(async () => finishFirst({ ...initial, name: "First pending" }));
  expect(screen.getByDisplayValue("Second edited")).toBeTruthy();
  fireEvent.change(screen.getByDisplayValue("Second edited"), { target: { value: "Second final" } });
  await act(async () => vi.advanceTimersByTimeAsync(700));
  const last = update.mock.calls.filter(call => call[0] === other.id).at(-1)!;
  expect(last[2]).toBe(7);
  expect(last[1].fingerprint.seed).toBe("other-seed");
  mounted.unmount();
});

it("flushes a new valid draft on close after an earlier draft failed to save", async () => {
  const update = vi.fn().mockRejectedValueOnce(Object.assign(new Error("temporary failure"), { errorCode: "PROFILE_UPDATE_FAILED" }))
    .mockImplementation((_id: string, patch: Partial<Profile>) => Promise.resolve({ ...initial, ...patch }));
  const api = {
    settings: { get: vi.fn().mockResolvedValue({ browserEngine: "cloakbrowser" }) },
    profiles: { get: vi.fn().mockResolvedValue(initial), update, createIdentityCopy: vi.fn(), onRunningChanged: vi.fn(() => () => {}) },
    fingerprint: { revisions: vi.fn().mockResolvedValue([]), restore: vi.fn() },
  };
  Object.defineProperty(window, "multizen", { configurable: true, value: api });
  const mounted = render(<I18nextProvider i18n={createI18n("en")}><ProfileEditSheet key={initial.id} profile={initial} /></I18nextProvider>);
  await act(async () => {});
  fireEvent.change(screen.getByDisplayValue("Existing"), { target: { value: "First failed" } });
  await act(async () => vi.advanceTimersByTimeAsync(700));
  expect(update).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByDisplayValue("First failed"), { target: { value: "New explicit draft" } });
  mounted.unmount();
  await act(async () => {});
  expect(update).toHaveBeenCalledTimes(2);
  expect(update.mock.calls[1]![1].name).toBe("New explicit draft");
});
