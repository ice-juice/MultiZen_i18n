// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createInstance } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { resources } from "../src/shared/i18n/resources";
import { EmojiField } from "../src/renderer/src/components/profile/EmojiField";

vi.mock("../src/renderer/src/components/atoms/Cube", () => ({ Cube: () => null }));
vi.mock("../src/renderer/src/lib/emojiTint", () => ({ emojiTint: () => "#a855f7" }));

class PassiveObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("updates the real emoji-mart shadow UI locally, retaining its search element and query", async () => {
  vi.stubGlobal("ResizeObserver", PassiveObserver);
  vi.stubGlobal("IntersectionObserver", PassiveObserver);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const fetch = vi.fn(() => Promise.reject(new Error("Picker must not fetch locale resources")));
  vi.stubGlobal("fetch", fetch);
  const language = createInstance();
  await language.use(initReactI18next).init({ lng: "en", fallbackLng: "en", resources, interpolation: { escapeValue: false } });
  const change = vi.fn();
  render(<I18nextProvider i18n={language}><EmojiField value={undefined} onChange={change} name="Draft" tags={[]} /></I18nextProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Choose emoji avatar" }));
  let search!: HTMLInputElement;
  await waitFor(() => {
    search = document.querySelector("em-emoji-picker")?.shadowRoot?.querySelector("input[type=search]") as HTMLInputElement;
    expect(search).toBeTruthy();
    expect(search.placeholder).toBe("Search");
  });
  fireEvent.input(search, { target: { value: "smile" } });
  search.focus();
  await act(async () => { await language.changeLanguage("zh-CN"); });
  await waitFor(() => { expect(search.placeholder).toBe("搜索"); });
  expect(document.querySelector("em-emoji-picker")?.shadowRoot?.querySelector("input[type=search]")).toBe(search);
  expect(search.value).toBe("smile");
  await act(async () => { await language.changeLanguage("zh-TW"); });
  await waitFor(() => { expect(search.placeholder).toBe("搜尋"); });
  expect(search.value).toBe("smile");
  expect(change).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
