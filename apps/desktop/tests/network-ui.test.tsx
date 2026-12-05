import { changeControl, selectionValue } from "./fixtures/select-control";
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { I18nextProvider } from "react-i18next";
import { createInstance } from "i18next";
import { resources } from "../src/shared/i18n/resources";
import { ProxyEditor } from "../src/renderer/src/components/network/ProxyEditor";
import { ProfileNetworkSection } from "../src/renderer/src/components/network/ProfileNetworkSection";
import { ProxyManagement } from "../src/renderer/src/components/screens/ProxyManagement";
import type { ProfileNetwork } from "@multizen/types";

afterEach(() => { cleanup(); localStorage.clear(); });
const a = { id: "a", revision: 1, name: "Front", type: "https", host: "a.invalid", port: 443, hasAuth: false, usage: [] };
const b = { id: "b", revision: 2, name: "Exit", type: "socks5", host: "b.invalid", port: 1080, hasAuth: true, usage: [] };
async function setup() {
  window.localStorage.clear();
  const i18n = createInstance(); await i18n.init({ lng: "zh-CN", resources });
  const listeners = new Set<() => void>();
  const api = {
    list: vi.fn().mockResolvedValue([a, b]), preview: vi.fn().mockResolvedValue({ hops: [], fingerprint: "f" }),
    state: vi.fn().mockResolvedValue({ pending: false }),
    onChanged: (cb: () => void) => { listeners.add(cb); return () => listeners.delete(cb); },
    update: vi.fn().mockRejectedValue({ errorCode: "PROXY_REVISION_CONFLICT" }),
    create: vi.fn().mockResolvedValue({ ...b, id: "new" }),
    testDraft: vi.fn(), testEndpoint: vi.fn(),
  };
  let savedSettings = { appProxyMode: "direct", appProxyUrl: "", appProxyId: "", appXrayInstanceId: "" };
  const settings = { get: vi.fn().mockImplementation(async () => ({ ...savedSettings })),
    update: vi.fn().mockImplementation(async patch => { savedSettings = { ...savedSettings, ...patch }; return { ...savedSettings }; }), testProxy: vi.fn() };
  const xray = { capabilities: vi.fn().mockResolvedValue({ platformKey: "darwin-arm64", availability: "supported" }),
    nodes: vi.fn().mockResolvedValue([]), onChanged: api.onChanged,
    list: vi.fn().mockResolvedValue([{ id: "ready", name: "Shared ONE", nodeName: "VLESS ONE", status: "ready" },
      { id: "other", name: "Shared TWO", nodeName: "VLESS TWO", status: "ready" }]) };
  Object.defineProperty(window, "multizen", { configurable: true, value: { network: api, settings, xray, profiles: { list: vi.fn().mockResolvedValue([]) } } });
  return { api, settings, changed: () => listeners.forEach(cb => cb()), mount: (element: React.ReactNode) => render(<I18nextProvider i18n={i18n}>{element}</I18nextProvider>) };
}
function Selector() {
  const [value, setValue] = useState<ProfileNetwork>({ version: 1, mode: "chain", upstream: { source: "catalog", proxyId: "a" }, exitProxyId: "b" });
  return <><ProfileNetworkSection value={value} onChange={setValue} /><output data-testid="route">{JSON.stringify(value)}</output></>;
}
it("keeps encrypted credentials blank and preserves an edited draft after revision conflict", async () => {
  const { api, mount } = await setup(); const onSaved = vi.fn();
  mount(<ProxyEditor proxy={b as any} onClose={() => {}} onSaved={onSaved} />);
  expect((screen.getByLabelText("密码", { exact: true }) as HTMLInputElement).value).toBe("");
  await changeControl(screen.getByLabelText("代理名称"), { target: { value: "Revised" } });
  fireEvent.click(screen.getByRole("button", { name: "保存代理" }));
  await screen.findByRole("alert");
  expect(api.update).toHaveBeenCalledWith("b", 2, expect.objectContaining({ name: "Revised", username: "", password: "" }));
  expect(onSaved).not.toHaveBeenCalled();
  expect((screen.getByLabelText("代理名称") as HTMLInputElement).value).toBe("Revised");
});
it("filters A/B by role and keeps route drafts when the catalog refreshes", async () => {
  const { mount, changed } = await setup(); mount(<Selector />);
  await waitFor(() => expect(screen.getByRole("combobox", { name: "前置代理 A" }).textContent).toContain("Front"));
  const selectors = screen.getAllByRole("combobox");
  fireEvent.click(selectors[2]!);
  expect(screen.getAllByRole("option").map(o => o.getAttribute("data-value"))).toEqual(["", "a"]);
  fireEvent.keyDown(selectors[2]!, { key: "Escape" });
  fireEvent.click(selectors[3]!);
  expect(screen.getAllByRole("option").map(o => o.getAttribute("data-value"))).toEqual(["", "b"]);
  fireEvent.keyDown(selectors[3]!, { key: "Escape" });
  await act(async () => changed());
  expect(screen.getByTestId("route").textContent).toContain('"proxyId":"a"');
  expect(screen.getByTestId("route").textContent).toContain('"exitProxyId":"b"');
});
it("discards an in-flight draft result after the route changes", async () => {
  const { api, mount } = await setup(); let finish!: (value: unknown) => void;
  api.testDraft.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  mount(<Selector />);
  const test = await screen.findByRole("button", { name: resources["zh-CN"].proxy.manager.testDraft });
  await waitFor(() => expect((test as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(test);
  await changeControl(screen.getAllByRole("combobox")[0]!, { target: { value: "direct" } });
  await act(async () => finish({ geo: { ip: "192.0.2.99", countryName: "stale" } }));
  expect(screen.queryByText(/192\.0\.2\.99/)).toBeNull();
});
it("program proxy selection survives catalog notifications and can return to direct", async () => {
  const { settings, mount, changed } = await setup(); mount(<ProxyManagement initialTab="program" />);
  await waitFor(() => expect((screen.getByLabelText("联网方式") as HTMLSelectElement).disabled).toBe(false));
  await changeControl(screen.getByLabelText("联网方式"), { target: { value: "catalog" } });
  await changeControl(screen.getByLabelText("请选择代理", { exact: true }), { target: { value: "a" } });
  await act(async () => changed());
  expect(selectionValue(screen.getByLabelText("请选择代理", { exact: true }))).toBe("a");
  fireEvent.click(screen.getByRole("button", { name: "保存代理" }));
  await waitFor(() => expect(settings.update).toHaveBeenCalledWith({ appProxyMode: "catalog", appProxyId: "a" }));
  await screen.findByText("代理已保存");
  settings.get.mockResolvedValue({ appProxyMode: "catalog", appProxyUrl: "", appProxyId: "a", appXrayInstanceId: "" });
  await act(async () => changed());
  expect(screen.getByText("代理已保存")).toBeTruthy();
});

it("distinguishes an empty catalog from filtered results and restores results without mutating proxies", async () => {
  window.localStorage.clear();
  const { api, mount } = await setup();
  const view = mount(<ProxyManagement />);
  await screen.findByRole("article", { name: "Front" });
  await changeControl(screen.getByRole("textbox", { name: "搜索名称或地址" }), { target: { value: "no-match" } });
  expect(screen.getByText("没有匹配的代理")).toBeTruthy();
  expect(screen.queryByText("暂无代理")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
  expect(screen.getByRole("article", { name: "Front" })).toBeTruthy();
  expect(api.create).not.toHaveBeenCalled();
  expect(api.update).not.toHaveBeenCalled();
  view.unmount();
  api.list.mockResolvedValue([]);
  mount(<ProxyManagement />);
  await waitFor(() => expect(screen.getByText("暂无代理")).toBeTruthy());
  expect(screen.queryByRole("button", { name: "清除筛选" })).toBeNull();
});

it.each([["before-reply", "catalog"], ["after-reply", "catalog"], ["before-reply", "xray"], ["after-reply", "xray"]])("retains the saved route acknowledgement when its own network notification arrives %s for %s", async (order, mode) => {
  const { settings, mount, changed } = await setup();
  settings.update.mockImplementation(async patch => {
    const saved = { appProxyMode: "direct", appProxyUrl: "", appProxyId: "", appXrayInstanceId: "", ...patch };
    settings.get.mockResolvedValue(saved);
    if (order === "before-reply") changed();
    return saved;
  });
  mount(<ProxyManagement initialTab="program" />);
  await waitFor(() => expect((screen.getByLabelText("联网方式") as HTMLSelectElement).disabled).toBe(false));
  await changeControl(screen.getByLabelText("联网方式"), { target: { value: mode } });
  if (mode === "xray") await waitFor(() => expect(screen.getByRole("combobox", { name: "选择已启用的 Xray 实例" })).toBeTruthy());
  await changeControl(screen.getByLabelText(mode === "xray" ? "选择已启用的 Xray 实例" : "请选择代理", { exact: true }), { target: { value: mode === "xray" ? "ready" : "a" } });
  fireEvent.click(screen.getByRole("button", { name: "保存代理" }));
  await screen.findByText("代理已保存", { exact: true });
  if (order === "after-reply") await act(async () => changed());
  expect(screen.getByText("代理已保存", { exact: true })).toBeTruthy();
  expect(await settings.get()).toMatchObject(mode === "xray" ? { appProxyMode: mode, appXrayInstanceId: "ready" } : { appProxyMode: mode, appProxyId: "a" });
  expect((screen.getByRole("button", { name: "保存代理" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "测试更新连接" }) as HTMLButtonElement).disabled).toBe(false);
});

it("clears a saved acknowledgement for a genuinely different external route and retains later dirty edits", async () => {
  const { settings, mount, changed } = await setup(); mount(<ProxyManagement initialTab="program" />);
  await waitFor(() => expect((screen.getByLabelText("联网方式") as HTMLSelectElement).disabled).toBe(false));
  await changeControl(screen.getByLabelText("联网方式"), { target: { value: "catalog" } });
  await changeControl(screen.getByLabelText("请选择代理", { exact: true }), { target: { value: "a" } });
  fireEvent.click(screen.getByRole("button", { name: "保存代理" }));
  await screen.findByText("代理已保存", { exact: true });
  settings.get.mockResolvedValue({ appProxyMode: "system", appProxyUrl: "", appProxyId: "", appXrayInstanceId: "" });
  await act(async () => changed());
  expect(screen.queryByText("代理已保存", { exact: true })).toBeNull();
  expect(selectionValue(screen.getByLabelText("联网方式"))).toBe("system");
  await changeControl(screen.getByLabelText("联网方式"), { target: { value: "catalog" } });
  await changeControl(screen.getByLabelText("请选择代理", { exact: true }), { target: { value: "a" } });
  await act(async () => changed());
  expect(selectionValue(screen.getByLabelText("联网方式"))).toBe("catalog");
  expect(selectionValue(screen.getByLabelText("请选择代理", { exact: true }))).toBe("a");
  expect((screen.getByRole("button", { name: "保存代理" }) as HTMLButtonElement).disabled).toBe(false);
  expect(screen.queryByText("代理已保存", { exact: true })).toBeNull();
});

it("rejects a stale refresh completed after saving and keeps a failed save visible without a false acknowledgement", async () => {
  const { settings, mount, changed } = await setup(); mount(<ProxyManagement initialTab="program" />);
  await waitFor(() => expect((screen.getByLabelText("联网方式") as HTMLSelectElement).disabled).toBe(false));
  await changeControl(screen.getByLabelText("联网方式"), { target: { value: "catalog" } });
  await changeControl(screen.getByLabelText("请选择代理", { exact: true }), { target: { value: "a" } });
  let finish!: (value: any) => void;
  settings.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => changed());
  fireEvent.click(screen.getByRole("button", { name: "保存代理" }));
  await screen.findByText("代理已保存", { exact: true });
  await act(async () => finish({ appProxyMode: "direct", appProxyUrl: "", appProxyId: "", appXrayInstanceId: "" }));
  expect(screen.getByText("代理已保存", { exact: true })).toBeTruthy();
  expect(selectionValue(screen.getByLabelText("联网方式"))).toBe("catalog");
  await changeControl(screen.getByLabelText("联网方式"), { target: { value: "system" } });
  settings.update.mockRejectedValueOnce({ errorCode: "SETTINGS_SAVE_FAILED" });
  fireEvent.click(screen.getByRole("button", { name: "保存代理" }));
  await screen.findByRole("alert");
  await act(async () => changed());
  expect(screen.queryByText("代理已保存", { exact: true })).toBeNull();
  expect(selectionValue(screen.getByLabelText("联网方式"))).toBe("system");
  expect((screen.getByRole("button", { name: "保存代理" }) as HTMLButtonElement).disabled).toBe(false);
});

it("invalidates the acknowledgement when an external save selects another Xray instance in the same mode", async () => {
  const { settings, mount, changed } = await setup(); mount(<ProxyManagement initialTab="program" />);
  await waitFor(() => expect((screen.getByLabelText("联网方式") as HTMLSelectElement).disabled).toBe(false));
  await changeControl(screen.getByLabelText("联网方式"), { target: { value: "xray" } });
  await waitFor(() => expect(screen.getByRole("combobox", { name: "选择已启用的 Xray 实例" })).toBeTruthy());
  await changeControl(screen.getByLabelText("选择已启用的 Xray 实例", { exact: true }), { target: { value: "ready" } });
  fireEvent.click(screen.getByRole("button", { name: "保存代理" }));
  await screen.findByText("代理已保存", { exact: true });
  settings.get.mockResolvedValue({ appProxyMode: "xray", appXrayInstanceId: "other", appProxyId: "", appProxyUrl: "" });
  await act(async () => changed());
  expect(screen.queryByText("代理已保存", { exact: true })).toBeNull();
  expect(selectionValue(screen.getByLabelText("选择已启用的 Xray 实例", { exact: true }))).toBe("other");
});

it.each([
  [404, "release-unavailable", "releaseUnavailable"],
  [403, "access-denied", "accessDenied"],
  [429, "rate-limited", "rateLimited"],
  [407, "proxy-auth-required", "proxyAuthRequired"],
  [502, "http-error", "httpError"],
] as const)("program network shows HTTP %s meaning without rewriting the catalog route", async (httpStatus, outcome, key) => {
  const { settings, mount } = await setup();
  settings.get.mockResolvedValue({ appProxyMode: "catalog", appProxyUrl: "", appProxyId: "a" });
  settings.testProxy.mockResolvedValue({ httpStatus, outcome, latencyMs: 56 });
  mount(<ProxyManagement initialTab="program" />);
  const button = await screen.findByRole("button", { name: "测试更新连接" });
  await waitFor(() => expect(button.closest("fieldset")?.disabled).toBe(false));
  fireEvent.click(button);
  const result = await screen.findByRole("status");
  expect(result.textContent).toBe(resources["zh-CN"].settings.network[key].replace("{{status}}", String(httpStatus)).replace("{{ms}}", "56"));
  expect(result.className).toContain("text-amber-300");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(selectionValue(screen.getByLabelText("请选择代理", { exact: true }))).toBe("a");
  expect(settings.update).not.toHaveBeenCalled(); expect(settings.testProxy).toHaveBeenCalledOnce();
});

it("program network still shows transport failure as an error", async () => {
  const { settings, mount } = await setup();
  settings.testProxy.mockRejectedValue({ errorCode: "APP_PROXY_TEST_FAILED" });
  mount(<ProxyManagement initialTab="program" />);
  const button = await screen.findByRole("button", { name: "测试更新连接" });
  await waitFor(() => expect(button.closest("fieldset")?.disabled).toBe(false)); fireEvent.click(button);
  expect((await screen.findByRole("alert")).textContent).toBe(resources["zh-CN"].errors.APP_PROXY_TEST_FAILED);
  expect(screen.queryByRole("status")).toBeNull(); expect(settings.update).not.toHaveBeenCalled();
});
