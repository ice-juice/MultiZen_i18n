// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { resources } from "../src/shared/i18n/resources";
import { ProfileNetworkSection } from "../src/renderer/src/components/network/ProfileNetworkSection";
import { VlessEditor } from "../src/renderer/src/components/network/VlessEditor";
import { ProxyManagement } from "../src/renderer/src/components/screens/ProxyManagement";
import { Select } from "../src/renderer/src/components/atoms/Select";
import { IconButton } from "../src/renderer/src/components/atoms/IconButton";
import { changeControl, selectionValue } from "./fixtures/select-control";
import type { ProfileNetwork } from "@multizen/types";

afterEach(() => { cleanup(); localStorage.clear(); });
const connection = { type: "vless", name: "Seattle", host: "node.example", port: 443, uuid: "a6e30136-b46b-486f-b650-59f3c3bb9b0e", vless: { version: 1, transport: "tcp", security: "tls", serverName: "tls.example", fingerprint: "chrome", flow: "", alpn: [] } };
async function fixture() {
  const language = createInstance(); await language.init({ lng: "zh-CN", resources });
  const network = { list: vi.fn().mockResolvedValue([{ id: "exit", name: "Exit", type: "socks5", host: "exit.example", port: 1080, hasAuth: false, revision: 1, usage: [] }]), onChanged: () => () => {}, preview: vi.fn().mockResolvedValue({ fingerprint: "route", hops: [] }) };
  const xray = { onChanged: () => () => {}, capabilities: vi.fn().mockResolvedValue({ platformKey: "darwin-arm64", availability: "supported" }),
    list: vi.fn().mockResolvedValue([{ id: "ready", name: "Seattle", nodeName: "Node", status: "ready", consumers: [], references: [] }]), nodes: vi.fn().mockResolvedValue([]),
    parse: vi.fn().mockResolvedValue(connection), createConfigured: vi.fn().mockResolvedValue({ instance: { id: "created", name: "Seattle", proxyId: "node", enabled: false }, nodeReused: false, instanceReused: false }), action: vi.fn().mockResolvedValue(undefined) };
  Object.defineProperty(window, "multizen", { configurable: true, value: { network, xray, profiles: { list: vi.fn().mockResolvedValue([]) } } });
  return { network, xray, mount: (ui: React.ReactNode) => render(<I18nextProvider i18n={language}>{ui}</I18nextProvider>) };
}
function Form() {
  const [value, setValue] = useState<ProfileNetwork>({ version: 1, mode: "chain", upstream: { source: "app" }, exitProxyId: "" });
  return <ProfileNetworkSection value={value} onChange={setValue} />;
}
it("keeps instance selection below its source, preserves drafts and only previews a complete route", async () => {
  const { network, mount } = await fixture(); mount(<Form />);
  await changeControl(screen.getByRole("combobox", { name: "前置来源" }), { target: { value: "xray" } });
  expect(screen.getAllByRole("combobox").map(el => el.getAttribute("aria-label"))).toEqual(["联网方式", "前置来源", "选择已启用的 Xray 实例", "出口代理 B"]);
  expect(network.preview).not.toHaveBeenCalled(); expect(screen.queryByRole("alert")).toBeNull();
  await changeControl(screen.getByRole("combobox", { name: "选择已启用的 Xray 实例" }), { target: { value: "ready" } });
  expect(network.preview).not.toHaveBeenCalled();
  await changeControl(screen.getByRole("combobox", { name: "出口代理 B" }), { target: { value: "exit" } });
  await waitFor(() => expect(network.preview).toHaveBeenCalledWith({ version: 1, mode: "chain", upstream: { source: "xray", instanceId: "ready" }, exitProxyId: "exit" }));
  await changeControl(screen.getByRole("combobox", { name: "联网方式" }), { target: { value: "direct" } });
  await changeControl(screen.getByRole("combobox", { name: "联网方式" }), { target: { value: "chain" } });
  expect(selectionValue(screen.getByRole("combobox", { name: "选择已启用的 Xray 实例" }))).toBe("ready");
  expect(selectionValue(screen.getByRole("combobox", { name: "出口代理 B" }))).toBe("exit");
});
it("supports search, disabled options and keyboard selection without stealing the following field", async () => {
  const { mount } = await fixture(); const changed = vi.fn();
  mount(<><Select aria-label="实例" value="" onValueChange={changed} searchable><option value="">请选择</option><option value="stopped" disabled>Disabled</option><option value="a" data-description="US exit.example">Seattle</option><option value="b">Tokyo</option></Select><button>Next</button></>);
  const combo = screen.getByRole("combobox"); fireEvent.click(combo);
  const search = screen.getByRole("searchbox"); fireEvent.change(search, { target: { value: "exit.example" } });
  expect(screen.getAllByRole("option")).toHaveLength(1);
  fireEvent.keyDown(search, { key: "Enter" }); expect(changed).toHaveBeenCalledWith("a"); expect(document.activeElement).toBe(combo);
  fireEvent.click(combo); fireEvent.click(screen.getByRole("option", { name: "Disabled" })); expect(changed).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Escape" }); expect(screen.queryByRole("listbox")).toBeNull(); expect(document.activeElement).toBe(combo);
});
it("combines saving with optional startup and retries a failed start using the saved instance", async () => {
  const { xray, mount } = await fixture(); const saved = vi.fn(); xray.action.mockRejectedValueOnce({ errorCode: "XRAY_START_FAILED" });
  mount(<VlessEditor createInstance onClose={() => {}} onSaved={saved} />);
  fireEvent.click(screen.getByRole("button", { name: resources["zh-CN"].proxy.xray.parse }));
  await waitFor(() => expect((screen.getByLabelText("实例名称") as HTMLInputElement).value).toBe("Seattle"));
  fireEvent.click(screen.getByRole("button", { name: "保存并启动" }));
  await screen.findByRole("button", { name: "重试启动" }); expect(saved).not.toHaveBeenCalled();
  expect(xray.createConfigured).toHaveBeenCalledExactlyOnceWith(connection, false);
  expect((screen.getByLabelText("实例名称") as HTMLInputElement).closest("fieldset")?.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "重试启动" }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(xray.action).toHaveBeenNthCalledWith(2, "created", "enable"); expect(xray.createConfigured).toHaveBeenCalledOnce();
});
it("keeps VLESS out of environment proxies and offers only one instance creation entry", async () => {
  const { mount } = await fixture(); mount(<ProxyManagement />);
  expect(screen.getAllByRole("tab").map(el => el.textContent)).toEqual(["环境代理", "程序代理", "Xray 实例"]);
  expect(screen.queryByText("VLESS 节点")).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Xray 实例" }));
  expect(await screen.findByRole("button", { name: "新建 Xray 实例" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "新增 VLESS 节点" })).toBeNull();
});
it("labels icon actions, reveals their tooltip on focus and cannot activate a disabled action", async () => {
  const { mount } = await fixture(), action = vi.fn();
  mount(<IconButton label="导出离线包" disabled disabledReason="安装此内核后可导出" onClick={action}><span aria-hidden>↗</span></IconButton>);
  const button = screen.getByRole("button", { name: "导出离线包" }); fireEvent.click(button); expect(action).not.toHaveBeenCalled();
  fireEvent.focus(button.parentElement!); expect(screen.getByRole("tooltip").textContent).toContain("安装此内核后可导出");
});
