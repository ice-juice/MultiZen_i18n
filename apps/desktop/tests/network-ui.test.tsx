import { changeControl } from "./select-control";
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

afterEach(() => { cleanup(); window.localStorage.clear(); });
const a = { id: "a", revision: 1, name: "Front", type: "https", host: "a.invalid", port: 443, hasAuth: false, usage: [] };
const b = { id: "b", revision: 2, name: "Exit", type: "socks5", host: "b.invalid", port: 1080, hasAuth: true, usage: [] };
async function setup() {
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
  const settings = { get: vi.fn().mockResolvedValue({ appProxyMode: "direct", appProxyUrl: "" }), update: vi.fn().mockResolvedValue({}), testProxy: vi.fn() };
  Object.defineProperty(window, "multizen", { configurable: true, value: { network: api, settings, profiles: { list: vi.fn().mockResolvedValue([]) } } });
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
  changeControl(screen.getByLabelText("代理名称"), { target: { value: "Revised" } });
  fireEvent.click(screen.getByRole("button", { name: "保存代理" }));
  await screen.findByRole("alert");
  expect(api.update).toHaveBeenCalledWith("b", 2, expect.objectContaining({ name: "Revised", username: "", password: "" }));
  expect(onSaved).not.toHaveBeenCalled();
  expect((screen.getByLabelText("代理名称") as HTMLInputElement).value).toBe("Revised");
});
it("filters A/B by role and keeps route drafts when the catalog refreshes", async () => {
  const { mount, changed } = await setup(); mount(<Selector />);
  const selectors = screen.getAllByRole("combobox");
  await waitFor(() => expect(selectors[2]!.textContent).toContain("Front"));
  fireEvent.click(selectors[2]!);
  expect(screen.getAllByRole("option").map(o => o.getAttribute("data-value"))).toEqual(["", "a"]);
  fireEvent.click(selectors[3]!);
  expect(screen.getAllByRole("option").map(o => o.getAttribute("data-value"))).toEqual(["", "b"]);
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
  changeControl(screen.getAllByRole("combobox")[0]!, { target: { value: "direct" } });
  await act(async () => finish({ geo: { ip: "192.0.2.99", countryName: "stale" } }));
  expect(screen.queryByText(/192\.0\.2\.99/)).toBeNull();
});
it("program proxy selection survives catalog notifications and can return to direct", async () => {
  const { settings, mount, changed } = await setup(); mount(<ProxyManagement initialTab="program" />);
  await waitFor(() => expect((screen.getByLabelText("联网方式") as HTMLSelectElement).disabled).toBe(false));
  changeControl(screen.getByLabelText("联网方式"), { target: { value: "catalog" } });
  changeControl(screen.getByLabelText("请选择代理", { exact: true }), { target: { value: "a" } });
  await act(async () => changed());
  expect((screen.getByLabelText("请选择代理", { exact: true }) as HTMLSelectElement).value).toBe("a");
  fireEvent.click(screen.getByRole("button", { name: "保存代理" }));
  await waitFor(() => expect(settings.update).toHaveBeenCalledWith({ appProxyMode: "catalog", appProxyId: "a" }));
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
  expect((screen.getByLabelText("请选择代理", { exact: true }) as HTMLSelectElement).value).toBe("a");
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
