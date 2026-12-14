import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import type { BrowserEngine, FingerprintConfig } from "@multizen/types";
import { FingerprintForm } from "../src/renderer/src/components/profile/FingerprintForm";
import { createI18n } from "../src/shared/i18n/resources";
import { changeControl } from "./select-control";

const initial = { device: "windows-laptop-intel", locale: "en-US", country: "US", timezone: "America/New_York",
  screen: { width: 1920, height: 1080 }, languages: ["en-US", "en"], userAgent: "Chrome model preview", seed: "old-seed",
  identity: { schemaVersion: 1, revision: 2, origin: "generated", generatorVersion: "test", cloakbrowserSeed: "10001" },
} as FingerprintConfig;
let api: ReturnType<typeof makeApi>;
const changes = vi.fn();
function makeApi() {
  return { system: { info: vi.fn().mockResolvedValue({ platform: "win32" }) }, fingerprint: {
    devices: vi.fn().mockResolvedValue([]), locales: vi.fn().mockResolvedValue([]),
    generate: vi.fn().mockResolvedValue({ ...initial, seed: "new-seed", identity: { ...initial.identity, revision: 1, cloakbrowserSeed: "10002" } }),
    reconcile: vi.fn(async (current: FingerprintConfig, patch: Partial<FingerprintConfig>) => ({ ...current, ...patch })),
  } };
}
beforeEach(() => { api = makeApi(); Object.defineProperty(window, "multizen", { configurable: true, value: api }); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });
async function mount(fp = initial, engine: BrowserEngine = "camoufox") {
  function Form() {
    const [value, setValue] = useState(fp);
    return <FingerprintForm engine={engine} fingerprint={value} onChange={next => { changes(next); setValue(next); }} />;
  }
  render(<I18nextProvider i18n={createI18n("en")}><Form /></I18nextProvider>);
  await act(async () => {});
}

it("keeps an existing unsupported Mac identity visible and disables only Chromium language choices", async () => {
  api.system.info.mockResolvedValue({ platform: "darwin" });
  api.fingerprint.locales.mockResolvedValue([
    { id: "en-US", locale: "en-US", timezones: ["America/New_York"] },
    { id: "de-DE", locale: "de-DE", timezones: ["Europe/Berlin"] },
  ] as never);
  await mount({ ...initial, locale: "de-DE" }, "cloakbrowser");
  expect(changes).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toContain("Use Firefox");
  fireEvent.click(screen.getByRole("combobox", { name: "Locale" }));
  expect(screen.getByRole("option", { name: /German/ }).getAttribute("aria-disabled")).toBe("true");
  cleanup();
  await mount({ ...initial, locale: "de-DE" }, "camoufox");
  expect(screen.queryByText(/supports English \(US\) only/)).toBeNull();
  fireEvent.click(screen.getByRole("combobox", { name: "Locale" }));
  expect(screen.getByRole("option", { name: /German/ }).getAttribute("aria-disabled")).not.toBe("true");
});

it("keeps timezone fixed until the user explicitly chooses proxy following", async () => {
  await mount();
  expect(api.fingerprint.reconcile).not.toHaveBeenCalled();
  changeControl(screen.getByRole("combobox", { name: "Timezone source" }), { target: { value: "proxy" } });
  await act(async () => {});
  expect(changes).toHaveBeenLastCalledWith(expect.objectContaining({ timezonePolicy: "proxy", seed: "old-seed" }));
  expect(screen.getByRole("combobox", { name: "Timezone", exact: true }).matches(":disabled")).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("Configure a proxy");
});

it("regenerates the seed while retaining explicit timezone and privacy choices", async () => {
  await mount({ ...initial, timezonePolicy: "proxy", privacy: { schemaVersion: 1, webrtc: "disabled" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Regenerate fingerprint" })));
  expect(changes).toHaveBeenLastCalledWith(expect.objectContaining({ seed: "new-seed", timezonePolicy: "proxy",
    privacy: { schemaVersion: 1, webrtc: "disabled" }, identity: expect.objectContaining({ cloakbrowserSeed: "10002" }) }));
});

it("distinguishes first legacy stabilization from a verified saved Firefox UA", async () => {
  await mount({ ...initial, identity: undefined });
  expect(screen.getByText(/no saved Firefox identity/i)).toBeTruthy();
  expect(screen.queryByText("Chrome model preview")).toBeNull();
  cleanup();
  const saved = { ...initial, identity: { ...initial.identity!, snapshots: { camoufox: {
    config: { "navigator.userAgent": "Mozilla/5.0 Firefox/152.0" },
  } } } } as FingerprintConfig;
  await mount(saved);
  expect(screen.queryByText(/no saved Firefox identity/i)).toBeNull();
  expect(screen.getByText("Mozilla/5.0 Firefox/152.0", { exact: false })).toBeTruthy();
});
