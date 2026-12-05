// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { createInstance } from "i18next";
import { resources } from "../src/shared/i18n/resources";
import { EngineManagement } from "../src/renderer/src/components/screens/EngineManagement";
import { FirstRun } from "../src/renderer/src/components/onboarding/FirstRun";
import { EngineDownloadBanner } from "../src/renderer/src/components/EngineDownloadBanner";
import type { BrowserEngine, ChromiumStatus, KernelTransferStatus } from "@multizen/types";

vi.mock("../src/renderer/src/components/atoms/Cube", () => ({ Cube: () => null }));
const language = createInstance();
let query: ReturnType<typeof vi.fn>;
let download: ReturnType<typeof vi.fn>;
let notify: (event: { engine: BrowserEngine; status: ChromiumStatus }) => void;
let notifyTransfer: (event: { engine: BrowserEngine; status: KernelTransferStatus }) => void;
let off: ReturnType<typeof vi.fn>;
const missing: ChromiumStatus = { kind: "missing" };
const ready = (version: string): ChromiumStatus => ({ kind: "ready", version, binaryPath: "test fixture" });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
beforeEach(async () => {
  await language.init({ lng: "zh-CN", resources, interpolation: { escapeValue: false } });
  query = vi.fn().mockResolvedValue(missing);
  download = vi.fn(); off = vi.fn();
  Object.defineProperty(window, "multizen", { configurable: true, value: {
    engine: { transferStatus: vi.fn().mockResolvedValue({ kind: "idle" }), onTransferStatus: vi.fn(callback => { notifyTransfer = callback; return () => {}; }), exportPackage: vi.fn(), importPackage: vi.fn(), status: query, download, onDownloadStatus: (callback: typeof notify) => { notify = callback; return off; } },
    engineUpdate: { status: vi.fn().mockResolvedValue({ kind: "idle" }), onStatus: vi.fn(() => () => {}), install: vi.fn() },
  } });
});
afterEach(cleanup);
const card = (name: string) => within(screen.getByRole("region", { name }));
async function mount() {
  const select = vi.fn().mockResolvedValue(undefined); const proxy = vi.fn();
  let result!: ReturnType<typeof render>;
  await act(async () => { result = render(<I18nextProvider i18n={language}><EngineManagement defaultEngine="cloakbrowser" onSelect={select} onOpenProxy={proxy} /></I18nextProvider>); });
  return { ...result, select, proxy };
}

it("shows both missing kernels and never downloads on view or default selection", async () => {
  const { select, container } = await mount();
  expect(card("CloakBrowser").getByText("尚未下载内核")).toBeTruthy();
  expect(card("Camoufox").getByText("尚未下载内核")).toBeTruthy();
  expect(container.querySelectorAll(".bg-emerald-400")).toHaveLength(0);
  fireEvent.click(card("Camoufox").getByRole("button", { name: "设为默认内核" }));
  await act(async () => {});
  expect(select).toHaveBeenCalledExactlyOnceWith("camoufox");
  expect(download).not.toHaveBeenCalled();
});

it("shows separate green installed indicators and exact versions from local discovery", async () => {
  query.mockImplementation(async (engine: BrowserEngine) => ready(engine === "cloakbrowser" ? "146.0.7680.177.4" : "152.0.4-beta.30"));
  const { container } = await mount();
  expect(card("CloakBrowser").getByText("已安装：v146.0.7680.177.4")).toBeTruthy();
  expect(card("Camoufox").getByText("已安装：v152.0.4-beta.30")).toBeTruthy();
  expect(container.querySelectorAll(".bg-emerald-400")).toHaveLength(2);
  expect(screen.queryByRole("button", { name: "下载内核" })).toBeNull();
  expect(download).not.toHaveBeenCalled();
});

it("offers offline import for missing engines and export only for installed engines", async () => {
  await mount();
  expect(card("Camoufox").getByRole("button", { name: "导入离线包" })).toBeTruthy();
  expect(screen.getAllByRole("button", { name: "导出离线包" }).every(button => (button as HTMLButtonElement).disabled)).toBe(true);
  vi.mocked(window.multizen.engine.importPackage).mockResolvedValueOnce({ cancelled: false, version: "152.0.4-beta.30" });
  query.mockResolvedValueOnce(ready("152.0.4-beta.30"));
  fireEvent.click(card("Camoufox").getByRole("button", { name: "导入离线包" }));
  await screen.findByText("已安装：v152.0.4-beta.30");
  expect(card("Camoufox").getByRole("button", { name: "导出离线包" })).toBeTruthy();
  expect(window.multizen.engine.importPackage).toHaveBeenCalledExactlyOnceWith("camoufox");
  expect(download).not.toHaveBeenCalled();
});

it("prevents duplicate transfer clicks and preserves the installed version after a cancelled import", async () => {
  query.mockResolvedValue(ready("146.0.7680.177.4"));
  const importing = deferred<{ cancelled: true }>(); vi.mocked(window.multizen.engine.importPackage).mockReturnValueOnce(importing.promise);
  await mount();
  const button = card("CloakBrowser").getByRole("button", { name: "导入离线包" }) as HTMLButtonElement;
  fireEvent.click(button); fireEvent.click(button); expect(button.disabled).toBe(true);
  expect(window.multizen.engine.importPackage).toHaveBeenCalledOnce();
  expect((card("Camoufox").getByRole("button", { name: "导入离线包" }) as HTMLButtonElement).disabled).toBe(false);
  await act(async () => importing.resolve({ cancelled: true }));
  expect(card("CloakBrowser").getByText("已安装：v146.0.7680.177.4")).toBeTruthy(); expect(button.disabled).toBe(false);
  expect(card("CloakBrowser").queryByText(/已导入/)).toBeNull();
});

it("shows progress, export completion and localized import failure without losing readiness", async () => {
  query.mockResolvedValue(ready("146.0.7680.177.4")); await mount();
  act(() => notifyTransfer({ engine: "cloakbrowser", status: { kind: "exporting", phase: "packing", completedBytes: 50, totalBytes: 100 } }));
  expect(card("CloakBrowser").getByText("正在导出内核… 50%")).toBeTruthy();
  expect((card("CloakBrowser").getByRole("button", { name: "导出离线包" }) as HTMLButtonElement).disabled).toBe(true);
  act(() => notifyTransfer({ engine: "cloakbrowser", status: { kind: "exported", version: "146.0.7680.177.4", fileName: "share.mzkernel" } }));
  expect(card("CloakBrowser").getByText("已导出：share.mzkernel")).toBeTruthy();
  act(() => notifyTransfer({ engine: "cloakbrowser", status: { kind: "error", errorCode: "KERNEL_CHECKSUM_FAILED" } }));
  expect(card("CloakBrowser").getByRole("alert").textContent).toBe(resources["zh-CN"].errors.KERNEL_CHECKSUM_FAILED);
  await act(async () => { await language.changeLanguage("en"); });
  expect(card("CloakBrowser").getByRole("alert").textContent).toBe(resources.en.errors.KERNEL_CHECKSUM_FAILED);
  expect(card("CloakBrowser").getByText("Installed: v146.0.7680.177.4")).toBeTruthy();
});

it("tracks simultaneous downloads independently, prevents duplicate clicks, and supports failure recovery", async () => {
  const cloak = deferred<ChromiumStatus>(); const camoufox = deferred<ChromiumStatus>();
  download.mockImplementation((engine: BrowserEngine) => engine === "cloakbrowser" ? cloak.promise : camoufox.promise);
  const { proxy, container } = await mount();
  fireEvent.click(card("CloakBrowser").getByRole("button", { name: "下载内核" }));
  fireEvent.click(card("CloakBrowser").getByRole("button", { name: "正在下载…" }));
  fireEvent.click(card("Camoufox").getByRole("button", { name: "下载内核" }));
  expect(download.mock.calls).toEqual([["cloakbrowser"], ["camoufox"]]);
  act(() => notify({ engine: "camoufox", status: { kind: "downloading", version: "152", bytesReceived: 40, bytesTotal: 100 } }));
  expect(card("Camoufox").getByText("正在下载 · 40%")).toBeTruthy();
  await act(async () => { cloak.reject(new Error("https://user:secret@example.test")); camoufox.resolve(ready("152.0.4-beta.30")); });
  expect(card("Camoufox").getByText("已安装：v152.0.4-beta.30")).toBeTruthy();
  expect(card("CloakBrowser").getByRole("alert").textContent).toBe(resources["zh-CN"].errors.ENGINE_DOWNLOAD_FAILED);
  expect(container.textContent).not.toContain("secret");
  fireEvent.click(card("CloakBrowser").getByRole("button", { name: resources["zh-CN"].proxy.manager.openManager }));
  expect(proxy).toHaveBeenCalledOnce();
  download.mockResolvedValueOnce(ready("146.0.7680.177.4"));
  fireEvent.click(card("CloakBrowser").getByRole("button", { name: "重试下载" }));
  await screen.findByText("已安装：v146.0.7680.177.4");
  expect(download).toHaveBeenLastCalledWith("cloakbrowser");
});

it("keeps newer progress when an older initial snapshot arrives late", async () => {
  const stale = deferred<ChromiumStatus>();
  query.mockImplementation((engine: BrowserEngine) => engine === "cloakbrowser" ? stale.promise : Promise.resolve(missing));
  await mount();
  act(() => notify({ engine: "cloakbrowser", status: { kind: "extracting", version: "146" } }));
  await act(async () => stale.resolve(missing));
  expect(card("CloakBrowser").getByText("正在安装…")).toBeTruthy();
  expect(card("CloakBrowser").queryByRole("button", { name: "下载内核" })).toBeNull();
});

it("distinguishes an unreadable status from an absent engine and permits a read-only retry", async () => {
  query.mockRejectedValueOnce(new Error("offline IPC"));
  await mount();
  expect(card("CloakBrowser").getByText("无法读取安装状态")).toBeTruthy();
  expect(card("CloakBrowser").queryByRole("button", { name: "下载内核" })).toBeNull();
  query.mockResolvedValueOnce(ready("146"));
  fireEvent.click(card("CloakBrowser").getByRole("button", { name: "刷新状态" }));
  await screen.findByText("已安装：v146");
  expect(download).not.toHaveBeenCalled();
});

it("restores progress after navigating back and translates failures without restarting a download", async () => {
  query.mockImplementation(async (engine: BrowserEngine) => engine === "cloakbrowser"
    ? { kind: "error", message: "token=secret" } : { kind: "extracting", version: "152" });
  const first = await mount(); first.unmount();
  await mount();
  expect(card("Camoufox").getByText("正在安装…")).toBeTruthy();
  for (const locale of ["en", "zh-TW", "zh-CN"] as const) {
    await act(async () => { await language.changeLanguage(locale); });
    expect(card("CloakBrowser").getByRole("alert").textContent).toBe(resources[locale].errors.ENGINE_DOWNLOAD_FAILED);
  }
  expect(download).not.toHaveBeenCalled();
  expect(off).toHaveBeenCalledOnce();
});

it("shows both active downloads in the nonblocking banner", async () => {
  query.mockResolvedValue({ kind: "downloading", version: "test", bytesReceived: 50, bytesTotal: 100 });
  await act(async () => { render(<I18nextProvider i18n={language}><EngineDownloadBanner /></I18nextProvider>); });
  expect(screen.getByText(resources["zh-CN"].updates.engine.downloading.replace("{{engine}}", "CloakBrowser"))).toBeTruthy();
  expect(screen.getByText(resources["zh-CN"].updates.engine.downloading.replace("{{engine}}", "Camoufox"))).toBeTruthy();
  act(() => notify({ engine: "cloakbrowser", status: ready("146") }));
  expect(screen.getByText(resources["zh-CN"].updates.engine.downloading.replace("{{engine}}", "Camoufox"))).toBeTruthy();
});

it.each([1, 2])("allows skipping onboarding step %s without creating a profile", async step => {
  const create = vi.fn(); const skip = vi.fn();
  render(<I18nextProvider i18n={language}><FirstRun onCreate={create} onSkip={skip} /></I18nextProvider>);
  if (step === 2) fireEvent.click(screen.getByRole("button", { name: "继续" }));
  fireEvent.click(screen.getByRole("button", { name: "跳过教学，进入主界面" }));
  expect(skip).toHaveBeenCalledOnce(); expect(create).not.toHaveBeenCalled(); expect(download).not.toHaveBeenCalled();
});

it("waits for a pending creation, then permits skipping after a failed creation", async () => {
  const creating = deferred<void>(); const create = vi.fn(() => creating.promise); const skip = vi.fn();
  render(<I18nextProvider i18n={language}><FirstRun onCreate={create} onSkip={skip} /></I18nextProvider>);
  fireEvent.click(screen.getByRole("button", { name: "继续" }));
  fireEvent.click(screen.getByRole("button", { name: "创建配置" }));
  expect((screen.getByRole("button", { name: "跳过教学，进入主界面" }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => creating.reject(new Error("create failed")));
  expect(screen.getByRole("alert")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "跳过教学，进入主界面" }));
  expect(skip).toHaveBeenCalledOnce();
});
