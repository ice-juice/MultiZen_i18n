// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createInstance, type i18n } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import type { ReactElement } from "react";
import { resources } from "../src/shared/i18n/resources";
import enShell from "../src/shared/i18n/locales/en/shell.json";
import cnShell from "../src/shared/i18n/locales/zh-CN/shell.json";
import twShell from "../src/shared/i18n/locales/zh-TW/shell.json";
import enOnboarding from "../src/shared/i18n/locales/en/onboarding.json";
import cnOnboarding from "../src/shared/i18n/locales/zh-CN/onboarding.json";
import twOnboarding from "../src/shared/i18n/locales/zh-TW/onboarding.json";
import enMcp from "../src/shared/i18n/locales/en/mcp.json";
import cnMcp from "../src/shared/i18n/locales/zh-CN/mcp.json";
import twMcp from "../src/shared/i18n/locales/zh-TW/mcp.json";
import enUpdates from "../src/shared/i18n/locales/en/updates.json";
import cnUpdates from "../src/shared/i18n/locales/zh-CN/updates.json";
import twUpdates from "../src/shared/i18n/locales/zh-TW/updates.json";
import { FirstRun } from "../src/renderer/src/components/onboarding/FirstRun";
import { ChromiumBootstrapModal } from "../src/renderer/src/components/onboarding/ChromiumBootstrapModal";
import { EngineDownloadBanner } from "../src/renderer/src/components/EngineDownloadBanner";
import { Prompt } from "../src/renderer/src/components/screens/Confirm";
import { ConfirmHost, confirm } from "../src/renderer/src/components/atoms/Modal";
import { CommandPalette } from "../src/renderer/src/components/palette/CommandPalette";
import { UpdateBanner } from "../src/renderer/src/components/UpdateBanner";
import { McpPanel } from "../src/renderer/src/components/mcp/McpPanel";

// This suite owns component state preservation. The sole Settings selector and
// persistence bridge are exercised by the Settings/runtime integration suites.
vi.mock("../src/renderer/src/components/atoms/Cube", () => ({ Cube: () => null }));

let language: i18n;
const settingsUpdate = vi.fn().mockResolvedValue({});
const clipboard = vi.fn().mockResolvedValue(undefined);

beforeEach(async () => {
  language = createInstance();
  await language.use(initReactI18next).init({
    lng: "en", fallbackLng: "en", defaultNS: "shell", interpolation: { escapeValue: false },
    resources: {
      en: { common: resources.en.common, shell: enShell, onboarding: enOnboarding, mcp: enMcp, updates: enUpdates },
      "zh-CN": { common: resources["zh-CN"].common, shell: cnShell, onboarding: cnOnboarding, mcp: cnMcp, updates: cnUpdates },
      "zh-TW": { common: resources["zh-TW"].common, shell: twShell, onboarding: twOnboarding, mcp: twMcp, updates: twUpdates },
    },
  });
  vi.clearAllMocks();
  Object.defineProperty(window, "multizen", { configurable: true, value: { settings: { update: settingsUpdate } } });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: clipboard } });
});

afterEach(() => cleanup());

function mount(element: ReactElement) {
  return render(<I18nextProvider i18n={language}>{element}</I18nextProvider>);
}
async function change(next: string) {
  await act(async () => { await language.changeLanguage(next); });
}

describe("shell live language switching", () => {
  it("translates untouched onboarding defaults but preserves a manually edited name", async () => {
    const onCreate = vi.fn().mockResolvedValue(undefined);
    mount(<FirstRun onCreate={onCreate} />);
    fireEvent.click(screen.getByRole("button", { name: enOnboarding.continue }));
    expect(screen.getByText(enOnboarding.nameTitle)).toBeTruthy();
    const input = screen.getByRole("textbox") as HTMLInputElement;
    expect(input.value).toBe(enOnboarding.defaultName);
    await change("zh-CN");
    expect(input.value).toBe(cnOnboarding.defaultName);
    fireEvent.change(input, { target: { value: "Customer – 日本語 / Ω" } });
    await change("zh-TW");
    expect(screen.getByRole("textbox")).toBe(input);
    expect(input.value).toBe("Customer – 日本語 / Ω");
    fireEvent.click(screen.getByRole("button", { name: twOnboarding.create }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith("Customer – 日本語 / Ω", []));
    expect(settingsUpdate).not.toHaveBeenCalled();
  });

  it("preserves an in-progress password prompt across locale changes", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const { container } = mount(<Prompt open title="Archive" inputType="password" onSubmit={onSubmit} onCancel={vi.fn()} />);
    const input = container.querySelector("input")!;
    fireEvent.change(input, { target: { value: "secret-原样-123" } });
    await change("zh-TW");
    expect(container.querySelector("input")).toBe(input);
    expect(input.value).toBe("secret-原样-123");
    fireEvent.click(screen.getByRole("button", { name: twShell.submit }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("secret-原样-123"));
  });

  it("retranslates an already-open descriptor confirmation and resolves its original promise", async () => {
    mount(<ConfirmHost />);
    let choice!: Promise<boolean>;
    act(() => {
      choice = confirm({
        titleMessage: { ns: "onboarding", key: "nameTitle" },
        bodyMessage: { ns: "shell", key: "palette.createNamed", params: { query: "Customer X" } },
        confirmMessage: { ns: "onboarding", key: "create" },
      });
    });
    const dialog = screen.getByRole("dialog");
    expect(screen.getByText(enOnboarding.nameTitle)).toBeTruthy();
    await change("zh-CN");
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(screen.getByText(cnOnboarding.nameTitle)).toBeTruthy();
    expect(screen.getByText(cnShell.palette.createNamed.replace("{{query}}", "Customer X"))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: cnOnboarding.create }));
    await expect(choice).resolves.toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("searches translated command names while preserving the query and action identity", async () => {
    const onAction = vi.fn();
    mount(<CommandPalette open profiles={[]} onClose={vi.fn()} onAction={onAction} />);
    await change("zh-CN");
    const input = screen.getByRole("textbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: cnShell.settings } });
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${cnShell.settings}`) }));
    expect(onAction).toHaveBeenCalledWith({ kind: "settings" });
    await change("en");
    expect(screen.getByRole("textbox")).toBe(input);
    expect(input.value).toBe(cnShell.settings);
    expect(screen.queryByRole("button", { name: /^Settings/ })).toBeNull();
  });

  it("translates an existing update state without subscribing twice or clearing its dismissal", async () => {
    const off = vi.fn();
    const onStatus = vi.fn().mockReturnValue(off);
    const getStatus = vi.fn().mockResolvedValue({ kind: "ready", version: "9.8.7" });
    Object.defineProperty(window, "multizen", { configurable: true, value: { update: { status: getStatus, onStatus } } });
    const { unmount } = mount(<UpdateBanner />);
    await screen.findByRole("button", { name: enUpdates.restart });
    await change("zh-TW");
    expect(screen.getByRole("button", { name: twUpdates.restart })).toBeTruthy();
    expect(onStatus).toHaveBeenCalledTimes(1);
    expect(getStatus).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: twUpdates.later }));
    await change("en");
    expect(screen.queryByRole("button", { name: enUpdates.restart })).toBeNull();
    unmount();
    expect(off).toHaveBeenCalledTimes(1);
  });

  it("preserves endpoint, token and executable MCP snippets while translating copied instructions", async () => {
    const baseUrl = "http://127.0.0.1:8123";
    const token = "test-token-0123456789";
    const { container } = mount(<McpPanel events={[]} profiles={[]} mcpUrl={baseUrl} mcpToken={token} />);
    const before = [...container.querySelectorAll("pre")].map((p) => p.textContent);
    const json = JSON.parse(before[3]!);
    expect(json.mcpServers.multizen.url).toBe(`${baseUrl}/mcp`);
    expect(json.mcpServers.multizen.headers.Authorization).toBe(`Bearer ${token}`);
    const stdio = JSON.parse(before[4]!);
    expect(stdio.mcpServers.multizen.args).toEqual(["mcp-remote", `${baseUrl}/mcp`, "--header", `Authorization: Bearer ${token}`]);
    fireEvent.click(screen.getByRole("button", { name: enMcp.copyPrompt }));
    await waitFor(() => expect(clipboard).toHaveBeenCalledTimes(1));
    const english = clipboard.mock.calls[0]![0] as string;
    await change("zh-CN");
    expect([...container.querySelectorAll("pre")].map((p) => p.textContent)).toEqual(before);
    fireEvent.click(screen.getByRole("button", { name: cnMcp.copyPrompt }));
    await waitFor(() => expect(clipboard).toHaveBeenCalledTimes(2));
    const chinese = clipboard.mock.calls[1]![0] as string;
    expect(chinese).not.toBe(english);
    expect(chinese).toContain(cnMcp.prompt.intro);
    for (const config of before.slice(2)) expect(chinese).toContain(config);
    expect(chinese).toContain(`Authorization: Bearer ${token}`);
  });

  it("retranslates a previously received engine download event without restarting the download", async () => {
    let listener!: (event: unknown) => void;
    const off = vi.fn();
    const onDownloadStatus = vi.fn((callback) => { listener = callback; return off; });
    Object.defineProperty(window, "multizen", { configurable: true, value: { engine: { onDownloadStatus } } });
    const { unmount } = mount(<EngineDownloadBanner />);
    act(() => listener({ engine: "camoufox", status: { kind: "downloading", bytesReceived: 50, bytesTotal: 200, version: "1" } }));
    expect(screen.getByText(enUpdates.engine.downloading.replace("{{engine}}", "Camoufox"))).toBeTruthy();
    await change("zh-CN");
    expect(screen.getByText(cnUpdates.engine.downloading.replace("{{engine}}", "Camoufox"))).toBeTruthy();
    expect(screen.getByText("25%")).toBeTruthy();
    expect(onDownloadStatus).toHaveBeenCalledTimes(1);
    unmount();
    expect(off).toHaveBeenCalledTimes(1);
  });

  it("keeps bootstrap failure and retry live while preventing raw diagnostic secrets from entering the UI", async () => {
    language.addResourceBundle("en", "errors", { UNKNOWN: "Could not complete this operation." });
    language.addResourceBundle("zh-TW", "errors", { UNKNOWN: "無法完成此操作。" });
    const retry = vi.fn().mockResolvedValue(undefined);
    const off = vi.fn();
    const onStatus = vi.fn().mockReturnValue(off);
    Object.defineProperty(window, "multizen", { configurable: true, value: { chromium: {
      status: vi.fn().mockResolvedValue({ kind: "error", message: "https://user:private-password@example.test?token=private-token" }),
      onStatus, retry,
    } } });
    const { container } = mount(<ChromiumBootstrapModal />);
    await screen.findByText(enOnboarding.setup.failed);
    expect(container.textContent).not.toContain("private-password");
    expect(container.textContent).not.toContain("private-token");
    await change("zh-TW");
    expect(screen.getByText(twOnboarding.setup.failed)).toBeTruthy();
    expect(screen.getByText("無法完成此操作。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: twOnboarding.setup.retry }));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenCalledTimes(1);
  });
});
