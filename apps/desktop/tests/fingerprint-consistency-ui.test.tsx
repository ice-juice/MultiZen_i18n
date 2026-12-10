import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import { createI18n } from "../src/shared/i18n/resources";
import type { FingerprintConfig, Profile, UpdateProfileInput } from "@multizen/types";
import { ProfileEditSheet } from "../src/renderer/src/components/profile/ProfileEditSheet";

vi.mock("../src/renderer/src/components/profile/EmojiField", () => ({ EmojiField: () => null }));
vi.mock("../src/renderer/src/components/profile/ExtensionsSection", () => ({ ExtensionsSection: () => null }));
vi.mock("../src/renderer/src/components/profile/SearchProviderSection", () => ({ SearchProviderSection: () => null }));
vi.mock("../src/renderer/src/components/network/ProfileNetworkSection", () => ({ ProfileNetworkSection: () => null }));
vi.mock("../src/renderer/src/components/profile/FingerprintForm", () => ({
  FingerprintForm: ({ fingerprint, onChange }: { fingerprint: FingerprintConfig; onChange: (fp: FingerprintConfig) => void }) => <>
    <output data-testid="identity">{JSON.stringify(fingerprint)}</output>
    <button onClick={() => onChange({ ...fingerprint, timezone: "America/Chicago" })}>Change timezone</button>
    <button onClick={() => onChange({ ...fingerprint, hardwareConcurrency: 16 })}>Change CPU</button>
  </>,
}));

const identity = { schemaVersion: 1, revision: 1, generatorVersion: "test", origin: "generated", cloakbrowserSeed: "10001" } as const;
const initial = { id: "identity-ui", name: "Existing", tags: [], engine: "cloakbrowser",
  fingerprint: { seed: "saved-seed", device: "windows-laptop-intel", timezone: "America/New_York", hardwareConcurrency: 8, identity },
} as Profile;
let api: ReturnType<typeof makeApi>;
function makeApi() {
  return {
    settings: { get: vi.fn().mockResolvedValue({ browserEngine: "cloakbrowser" }) },
    profiles: { get: vi.fn().mockResolvedValue(initial), update: vi.fn(), createIdentityCopy: vi.fn(), onRunningChanged: vi.fn(() => () => {}) },
    fingerprint: { revisions: vi.fn().mockResolvedValue([{ revision: 1, reason: "current", createdAt: "2026-12-09" }, { revision: 0, reason: "migration", createdAt: "2026-12-08" }]), restore: vi.fn() },
  };
}
beforeEach(() => {
  vi.useFakeTimers(); api = makeApi();
  Object.defineProperty(window, "multizen", { configurable: true, value: api });
});
afterEach(async () => { cleanup(); await act(async () => {}); vi.useRealTimers(); vi.clearAllMocks(); });
async function mount() {
  const result = render(<I18nextProvider i18n={createI18n("en")}><ProfileEditSheet profile={initial} /></I18nextProvider>);
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Fingerprint", exact: true }));
  return result;
}
async function debounce() { await act(async () => { await vi.advanceTimersByTimeAsync(650); }); }

describe("identity editing with server revisions", () => {
  it("serializes overlapping saves, retains the newer draft and uses the last acknowledged revision", async () => {
    let finishFirst!: (p: Profile) => void;
    api.profiles.update.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
    api.profiles.update.mockImplementationOnce((_id: string, patch: UpdateProfileInput) => Promise.resolve({ ...initial, fingerprint: { ...patch.fingerprint, identity: { ...identity, revision: 3 } } }));
    await mount();
    fireEvent.click(screen.getByRole("button", { name: "Change timezone" })); await debounce();
    expect(api.profiles.update).toHaveBeenCalledTimes(1);
    expect(api.profiles.update.mock.calls[0]![2]).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Change CPU" })); await debounce();
    expect(api.profiles.update).toHaveBeenCalledTimes(1);
    const firstPatch = api.profiles.update.mock.calls[0]![1] as UpdateProfileInput;
    await act(async () => finishFirst({ ...initial, fingerprint: { ...firstPatch.fingerprint, identity: { ...identity, revision: 2 } } as FingerprintConfig }));
    expect(api.profiles.update).toHaveBeenCalledTimes(2);
    expect(api.profiles.update.mock.calls[1]![2]).toBe(2);
    expect(api.profiles.update.mock.calls[1]![1].fingerprint.hardwareConcurrency).toBe(16);
    expect(screen.getByTestId("identity").textContent).toContain('"revision":3');
    expect(screen.getByTestId("identity").textContent).toContain('"hardwareConcurrency":16');
  });

  it("keeps a conflicting draft and does not silently retry it on close", async () => {
    api.profiles.update.mockRejectedValue(Object.assign(new Error("conflict"), { errorCode: "FINGERPRINT_IDENTITY_CONFLICT" }));
    const mounted = await mount();
    fireEvent.click(screen.getByRole("button", { name: "Change timezone" })); await debounce();
    expect(screen.getByTestId("identity").textContent).toContain("America/Chicago");
    expect(screen.getByText(/identity changed during this operation/i)).toBeTruthy();
    mounted.unmount(); await act(async () => {});
    expect(api.profiles.update).toHaveBeenCalledTimes(1);
  });

  it("locks identity controls while restoring and supplies the current revision", async () => {
    let finish!: (p: Profile) => void;
    api.fingerprint.restore.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await mount();
    const details = screen.getByText("Identity history and copies").closest("details")!;
    details.open = true;
    await act(async () => { fireEvent(details, new Event("toggle")); });
    fireEvent.click(screen.getByRole("button", { name: "Restore identity" }));
    expect(api.fingerprint.restore).toHaveBeenCalledWith(initial.id, 0, 1);
    expect(screen.getByRole("button", { name: "Change timezone" }).matches(":disabled")).toBe(true);
    await act(async () => finish({ ...initial, fingerprint: { ...initial.fingerprint, identity: { ...identity, revision: 2 } } }));
    expect(api.profiles.update).not.toHaveBeenCalled();
    expect(screen.getByTestId("identity").textContent).toContain('"revision":2');
  });
});
