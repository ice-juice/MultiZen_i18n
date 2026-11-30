import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";

const electron = vi.hoisted(() => ({
  template: [] as MenuItemConstructorOptions[],
  invoke: vi.fn(), on: vi.fn(), off: vi.fn(),
  api: null as any,
}));
vi.mock("electron", () => ({
  Menu: {
    buildFromTemplate: (template: MenuItemConstructorOptions[]) => { electron.template = template; return template; },
    setApplicationMenu: vi.fn(),
  },
  contextBridge: { exposeInMainWorld: (_name: string, api: unknown) => { electron.api = api; } },
  ipcRenderer: { invoke: electron.invoke, on: electron.on, off: electron.off },
}));

import { nativeText, refreshApplicationMenu, setMainLanguage } from "../src/main/i18n";
import { classifyProxyError } from "../src/main/proxyGeo";
import { UI_ERROR_MESSAGE_PREFIX } from "../src/shared/i18n/types";
import "../src/preload/index";

beforeEach(() => { vi.clearAllMocks(); setMainLanguage("en"); });

describe("native language presentation", () => {
  it("switches menu labels without dropping Electron roles or changing interpolation data", () => {
    refreshApplicationMenu();
    const roles = (items: MenuItemConstructorOptions[]): unknown[] => items.flatMap((item) => [item.role, ...(Array.isArray(item.submenu) ? roles(item.submenu) : [])]);
    const englishRoles = roles(electron.template);
    expect(electron.template.some((item) => item.label === "File")).toBe(true);
    const name = "Work 香港 {{profileName}}";
    setMainLanguage("zh-CN");
    refreshApplicationMenu();
    expect(electron.template.some((item) => item.label === "文件")).toBe(true);
    expect(roles(electron.template)).toEqual(englishRoles);
    expect(nativeText("extension.confirmDetail", { extensionId: "abcd", profileName: name })).toContain(name);
    setMainLanguage("zh-TW");
    refreshApplicationMenu();
    expect(electron.template.some((item) => item.label === "檔案")).toBe(true);
    expect(roles(electron.template)).toEqual(englishRoles);
  });
});

describe("preload language contract", () => {
  it("uses only the dedicated language channels and disposes the same listener", async () => {
    const snapshot = { preference: "zh-CN", systemLocale: "en-US", resolvedLanguage: "zh-CN", revision: 1 };
    electron.invoke.mockResolvedValue(snapshot);
    expect(await electron.api.language.get()).toEqual(snapshot);
    expect(await electron.api.language.set("zh-CN")).toEqual(snapshot);
    expect(electron.invoke.mock.calls).toEqual([["language:get"], ["language:set", "zh-CN"]]);
    const callback = vi.fn();
    const dispose = electron.api.language.onChanged(callback);
    const [channel, listener] = electron.on.mock.calls[0];
    expect(channel).toBe("language:changed");
    listener({}, snapshot);
    expect(callback).toHaveBeenCalledExactlyOnceWith(snapshot);
    dispose();
    expect(electron.off).toHaveBeenCalledExactlyOnceWith(channel, listener);
  });
  it("encodes stable error metadata for contextBridge without the original diagnostic", async () => {
    electron.invoke.mockResolvedValue({ __multizenUiError: true, message: "https://private:secret@example.com/path", errorCode: "PROFILE_RUNNING_ENGINE_CHANGE", params: { count: 2 } });
    await expect(electron.api.profiles.update("profile-id", { engine: "camoufox" })).rejects.toMatchObject({
      message: UI_ERROR_MESSAGE_PREFIX + JSON.stringify({ errorCode: "PROFILE_RUNNING_ENGINE_CHANGE", params: { count: 2 } }),
      errorCode: "PROFILE_RUNNING_ENGINE_CHANGE", params: { count: 2 },
    });
    electron.invoke.mockResolvedValue({ id: "profile-id" });
    await expect(electron.api.profiles.update("profile-id", {})).resolves.toEqual({ id: "profile-id" });
  });
  it("leaves machine metadata recoverable when the bridge drops Error custom properties", async () => {
    electron.invoke.mockResolvedValue({ __multizenUiError: true, message: "sensitive diagnostic", errorCode: "EXTENSION_INSTALL_FAILED" });
    const source = await electron.api.extensions.prepareFromWebStore("invalid").catch((error: Error) => error);
    const bridgeCopy = new Error(source.message);
    expect(bridgeCopy).not.toHaveProperty("errorCode");
    expect(JSON.parse(bridgeCopy.message.slice(UI_ERROR_MESSAGE_PREFIX.length))).toEqual({ errorCode: "EXTENSION_INSTALL_FAILED" });
    expect(bridgeCopy.message.startsWith(UI_ERROR_MESSAGE_PREFIX)).toBe(true);
    expect(bridgeCopy.message).not.toContain("sensitive");
  });
});

describe("stable proxy error codes", () => {
  it.each([
    ["HTTP 407", "PROXY_AUTH_FAILED"], ["EPROTO", "PROXY_PROTOCOL_FAILED"],
    ["ECONNREFUSED", "PROXY_CONNECTION_REFUSED"], ["ECONNRESET", "PROXY_CONNECTION_RESET"],
    ["ENOTFOUND", "PROXY_DNS_FAILED"], ["EHOSTUNREACH", "PROXY_UNREACHABLE"],
    ["ETIMEDOUT", "PROXY_TIMEOUT"], ["HTTP 403", "PROXY_TEST_FAILED"],
  ])("classifies %s without exposing transport data", (message, code) => {
    const error = classifyProxyError([`provider: ${message}; https://secret:password@private.example`]);
    expect(error).toBeInstanceOf(Error);
    expect(error.errorCode).toBe(code);
    expect(error.message).not.toMatch(/secret|password@|private\.example/);
    setMainLanguage("zh-CN");
    expect(classifyProxyError([message]).message).toBe(error.message); // external service diagnostic remains stable
  });
});
