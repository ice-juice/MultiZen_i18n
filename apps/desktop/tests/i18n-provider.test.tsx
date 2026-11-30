// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { LanguageProvider, useLanguage } from "../src/renderer/src/i18n/LanguageProvider";
import i18n from "../src/renderer/src/i18n";
import { formatUiError } from "../src/renderer/src/i18n/errors";
import { UI_ERROR_MESSAGE_PREFIX, type LanguageApi, type LanguageSnapshot, type ResolvedUiLanguage } from "../src/shared/i18n/types";
import { resources } from "../src/shared/i18n/resources";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function snapshot(locale: ResolvedUiLanguage, revision: number): LanguageSnapshot {
  return { preference: locale, resolvedLanguage: locale, systemLocale: "en-US", revision };
}
function bridge(initial = snapshot("en", 1)) {
  let listener!: (next: LanguageSnapshot) => void;
  const off = vi.fn();
  const api = {
    get: vi.fn<LanguageApi["get"]>().mockResolvedValue(initial),
    set: vi.fn<LanguageApi["set"]>().mockResolvedValue(snapshot("zh-CN", initial.revision + 1)),
    onChanged: vi.fn<LanguageApi["onChanged"]>((callback) => { listener = callback; return off; }),
  };
  return { api, off, emit: (next: LanguageSnapshot) => listener(next) };
}
let state!: ReturnType<typeof useLanguage>;
function Probe() {
  state = useLanguage();
  return <><input aria-label="Working field" /><div data-testid="state">{JSON.stringify({ snapshot: state.snapshot, saving: state.saving, error: state.error })}</div></>;
}
async function mount(api?: LanguageApi) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(<LanguageProvider api={api}><Probe /></LanguageProvider>); });
  return view;
}
beforeEach(async () => {
  await i18n.changeLanguage("en");
  document.documentElement.lang = "en";
  Object.defineProperty(window, "multizen", { configurable: true, value: undefined });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("LanguageProvider authority and lifecycle", () => {
  it("does not mount content before initialization and ignores a stale initial read after a newer event", async () => {
    const read = deferred<LanguageSnapshot>();
    const b = bridge();
    b.api.get.mockReturnValueOnce(read.promise);
    await mount(b.api);
    expect(screen.queryByTestId("state")).toBeNull();
    expect(screen.getByRole("status", { name: "MultiZen" })).toBeTruthy();
    await act(async () => b.emit(snapshot("zh-TW", 3)));
    await act(async () => read.resolve(snapshot("en", 1)));
    expect(state.snapshot).toEqual(snapshot("zh-TW", 3));
    expect(i18n.resolvedLanguage).toBe("zh-TW");
    expect(document.documentElement.lang).toBe("zh-TW");
    expect(b.api.onChanged).toHaveBeenCalledTimes(1);
  });

  it("keeps the confirmed language while a save is pending and suppresses duplicate saves", async () => {
    const save = deferred<LanguageSnapshot>();
    const b = bridge();
    b.api.set.mockReturnValueOnce(save.promise);
    await mount(b.api);
    let pending!: Promise<void>;
    act(() => { pending = state.setLanguage("zh-CN"); });
    expect(state.saving).toBe(true);
    expect(state.snapshot.preference).toBe("en");
    expect(i18n.resolvedLanguage).toBe("en");
    await act(async () => state.setLanguage("zh-TW"));
    expect(b.api.set).toHaveBeenCalledExactlyOnceWith("zh-CN");
    await act(async () => { save.resolve(snapshot("zh-CN", 2)); await pending; });
    expect(state.snapshot.preference).toBe("zh-CN");
    expect(state.saving).toBe(false);
    expect(state.error).toBeNull();
  });

  it("ignores an older save reply after a newer language event", async () => {
    const save = deferred<LanguageSnapshot>();
    const b = bridge();
    b.api.set.mockReturnValueOnce(save.promise);
    await mount(b.api);
    let pending!: Promise<void>;
    act(() => { pending = state.setLanguage("zh-CN"); });
    await act(async () => b.emit(snapshot("zh-TW", 4)));
    await act(async () => { save.resolve(snapshot("zh-CN", 2)); await pending; });
    expect(state.snapshot).toEqual(snapshot("zh-TW", 4));
    expect(i18n.resolvedLanguage).toBe("zh-TW");
  });

  it("reconciles a rejected save by reading authority and retains the previous language on actual failure", async () => {
    const b = bridge();
    b.api.set.mockRejectedValueOnce(new Error("disk write failed"));
    await mount(b.api);
    await act(async () => state.setLanguage("zh-CN"));
    expect(b.api.get).toHaveBeenCalledTimes(2);
    expect(b.api.set).toHaveBeenCalledTimes(1);
    expect(state.snapshot.preference).toBe("en");
    expect(state.error).toBe("language.saveFailed");
    expect(screen.getByRole("alert").textContent).toContain(resources.en.common.language.saveFailed);
  });

  it("accepts persisted authority after a lost save reply without issuing another mutation", async () => {
    const b = bridge();
    b.api.set.mockRejectedValueOnce(new Error("reply lost"));
    b.api.get.mockResolvedValueOnce(snapshot("en", 1)).mockResolvedValueOnce(snapshot("zh-CN", 2));
    await mount(b.api);
    await act(async () => state.setLanguage("zh-CN"));
    expect(state.snapshot.preference).toBe("zh-CN");
    expect(state.error).toBeNull();
    expect(b.api.set).toHaveBeenCalledTimes(1);
    expect(b.api.get).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status").textContent).toBe(resources["zh-CN"].common.language.saved);
  });

  it("locks mutation after an unknown save outcome until a successful explicit reload", async () => {
    const b = bridge();
    b.api.set.mockRejectedValueOnce(new Error("reply lost"));
    b.api.get.mockResolvedValueOnce(snapshot("en", 1)).mockRejectedValueOnce(new Error("authority unavailable"));
    await mount(b.api);
    await act(async () => state.setLanguage("zh-CN"));
    expect(state.error).toBe("language.saveUnknown");
    expect(state.saving).toBe(false);
    await act(async () => state.setLanguage("zh-TW"));
    expect(b.api.set).toHaveBeenCalledTimes(1);
    b.api.get.mockResolvedValueOnce(snapshot("zh-CN", 2));
    await act(async () => state.reload());
    expect(state.snapshot.preference).toBe("zh-CN");
    expect(state.error).toBeNull();
    b.api.set.mockResolvedValueOnce(snapshot("zh-TW", 3));
    await act(async () => state.setLanguage("zh-TW"));
    expect(b.api.set).toHaveBeenCalledTimes(2);
    expect(state.snapshot.preference).toBe("zh-TW");
  });

  it("remains locked when reload also fails and does not auto-retry a mutation", async () => {
    const b = bridge();
    b.api.set.mockRejectedValueOnce(new Error("lost reply"));
    b.api.get.mockResolvedValueOnce(snapshot("en", 1)).mockRejectedValue(new Error("offline"));
    await mount(b.api);
    await act(async () => state.setLanguage("zh-CN"));
    await act(async () => state.reload());
    expect(state.error).toBe("language.saveUnknown");
    await act(async () => state.setLanguage("zh-TW"));
    expect(b.api.set).toHaveBeenCalledTimes(1);
  });

  it("unsubscribes and ignores both late events and late read completion after unmount", async () => {
    const read = deferred<LanguageSnapshot>();
    const b = bridge();
    b.api.get.mockReturnValueOnce(read.promise);
    const view = await mount(b.api);
    view.unmount();
    expect(b.off).toHaveBeenCalledTimes(1);
    await act(async () => { b.emit(snapshot("zh-CN", 2)); read.resolve(snapshot("zh-TW", 3)); });
    expect(i18n.resolvedLanguage).toBe("en");
    expect(document.documentElement.lang).toBe("en");
  });

  it("falls back to English and supports retry when initialization fails", async () => {
    await i18n.changeLanguage("zh-TW");
    document.documentElement.lang = "zh-TW";
    const b = bridge();
    b.api.get.mockRejectedValueOnce(new Error("read failed"));
    await mount(b.api);
    expect(state.error).toBe("language.loadFailed");
    expect(state.snapshot.resolvedLanguage).toBe("en");
    expect(i18n.resolvedLanguage).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    await act(async () => state.reload());
    expect(state.error).toBeNull();
  });

  it("falls back after the initialization read deadline rather than hiding the app indefinitely", async () => {
    vi.useFakeTimers();
    const b = bridge();
    b.api.get.mockReturnValue(new Promise(() => {}));
    await mount(b.api);
    expect(screen.queryByTestId("state")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(screen.getByTestId("state")).toBeTruthy();
    expect(state.error).toBe("language.loadFailed");
  });

  it("resets stale global locale when initialization has no bridge", async () => {
    await i18n.changeLanguage("zh-TW");
    document.documentElement.lang = "zh-TW";
    await mount();
    expect(state.error).toBe("language.loadFailed");
    expect(state.snapshot.resolvedLanguage).toBe("en");
    expect(i18n.resolvedLanguage).toBe("en");
    expect(document.documentElement.lang).toBe("en");
  });

  it("does not report failure when a newer authority event confirms a save before a stale recovery reply", async () => {
    const recovery = deferred<LanguageSnapshot>();
    const b = bridge();
    b.api.set.mockRejectedValueOnce(new Error("reply lost"));
    b.api.get.mockResolvedValueOnce(snapshot("en", 1)).mockReturnValueOnce(recovery.promise);
    await mount(b.api);
    let pending!: Promise<void>;
    await act(async () => { pending = state.setLanguage("zh-CN"); });
    await act(async () => b.emit(snapshot("zh-CN", 3)));
    await act(async () => { recovery.resolve(snapshot("en", 1)); await pending; });
    expect(state.snapshot).toEqual(snapshot("zh-CN", 3));
    expect(state.error).toBeNull();
  });

  it("announces confirmed save briefly in the current language without moving focus", async () => {
    vi.useFakeTimers();
    const save = deferred<LanguageSnapshot>();
    const b = bridge();
    b.api.set.mockReturnValueOnce(save.promise);
    await mount(b.api);
    const input = screen.getByRole("textbox", { name: "Working field" });
    input.focus();
    let pending!: Promise<void>;
    act(() => { pending = state.setLanguage("zh-CN"); });
    expect(screen.queryByRole("status")).toBeNull();
    await act(async () => { save.resolve(snapshot("zh-CN", 2)); await pending; });
    expect(screen.getByRole("status").textContent).toBe(resources["zh-CN"].common.language.saved);
    expect(screen.getByRole("status").getAttribute("aria-live")).toBe("polite");
    expect(document.activeElement).toBe(input);
    await act(async () => { await vi.advanceTimersByTimeAsync(2499); });
    expect(screen.getByRole("status")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("clears previous success on a new save and never announces a failed save", async () => {
    const b = bridge();
    await mount(b.api);
    await act(async () => state.setLanguage("zh-CN"));
    expect(screen.getByRole("status")).toBeTruthy();
    const nextSave = deferred<LanguageSnapshot>();
    b.api.set.mockReturnValueOnce(nextSave.promise);
    b.api.get.mockResolvedValueOnce(snapshot("zh-CN", 2));
    let pending!: Promise<void>;
    act(() => { pending = state.setLanguage("zh-TW"); });
    expect(screen.queryByRole("status")).toBeNull();
    await act(async () => { nextSave.reject(new Error("write failed")); await pending; });
    expect(screen.queryByRole("status")).toBeNull();
    expect(state.error).toBe("language.saveFailed");
  });

  it("clears success on explicit reload and cancels its timer on unmount", async () => {
    vi.useFakeTimers();
    const b = bridge();
    const view = await mount(b.api);
    await act(async () => state.setLanguage("zh-CN"));
    expect(screen.getByRole("status")).toBeTruthy();
    b.api.get.mockResolvedValueOnce(snapshot("zh-CN", 2));
    await act(async () => state.reload());
    expect(screen.queryByRole("status")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    b.api.set.mockResolvedValueOnce(snapshot("zh-TW", 3));
    await act(async () => state.setLanguage("zh-TW"));
    expect(vi.getTimerCount()).toBe(1);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("formatUiError transport decoding", () => {
  it("translates a native Error carrying only the marker surviving Electron contextBridge", async () => {
    const error = new Error(UI_ERROR_MESSAGE_PREFIX + JSON.stringify({ errorCode: "EXTENSION_INSTALL_FAILED" }));
    expect(error).not.toHaveProperty("errorCode");
    expect(formatUiError(error, i18n.t.bind(i18n))).toBe(resources.en.errors.EXTENSION_INSTALL_FAILED);
    await i18n.changeLanguage("zh-TW");
    expect(formatUiError(error, i18n.t.bind(i18n))).toBe(resources["zh-TW"].errors.EXTENSION_INSTALL_FAILED);
  });

  it("accepts Electron's invoke error prefix without exposing embedded secrets", () => {
    const error = new Error("Error invoking remote method 'profiles:update': Error: " + UI_ERROR_MESSAGE_PREFIX + JSON.stringify({ errorCode: "PROFILE_UPDATE_FAILED", message: "https://user:secret@example.test/?token=private" }));
    expect(formatUiError(error, i18n.t.bind(i18n))).toBe(resources.en.errors.PROFILE_UPDATE_FAILED);
  });

  it.each([
    null, undefined, "PROFILE_NOT_FOUND", new Error("PROFILE_NOT_FOUND: secret"),
    { errorCode: "notARealCode", message: "secret" },
    { errorCode: "__proto__" }, { errorCode: "toString" },
    new Error(UI_ERROR_MESSAGE_PREFIX + "{broken secret"),
    new Error(UI_ERROR_MESSAGE_PREFIX + "null"),
    new Error(UI_ERROR_MESSAGE_PREFIX + JSON.stringify({ errorCode: 4 })),
    new Error(UI_ERROR_MESSAGE_PREFIX + JSON.stringify({ errorCode: "notARealCode" })),
  ])("safely falls back for untrusted or malformed diagnostics %#", (error) => {
    expect(formatUiError(error, i18n.t.bind(i18n))).toBe(resources.en.errors.UNKNOWN);
  });

  it("uses an explicit structured error code without parsing its raw diagnostic", () => {
    expect(formatUiError({ errorCode: "PROXY_AUTH_FAILED", message: "private token" }, i18n.t.bind(i18n))).toBe(resources.en.errors.PROXY_AUTH_FAILED);
  });
});
