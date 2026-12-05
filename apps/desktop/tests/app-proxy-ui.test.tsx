import { changeControl } from "./select-control";
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AppProxySettings } from "../src/renderer/src/components/screens/AppProxySettings";
import { I18nextProvider } from "react-i18next";
import { createInstance } from "i18next";
import { resources } from "../src/shared/i18n/resources";

afterEach(cleanup);
async function mount(fail = false) {
  const i18n = createInstance();
  await i18n.init({ lng: "zh-CN", resources });
  const update = vi.fn(async (patch) => {
    if (fail) throw { errorCode: "APP_PROXY_INVALID" };
    return { appProxyUrl: "", ...patch };
  });
  const testProxy = vi.fn().mockResolvedValue({ latencyMs: 42, httpStatus: 200, outcome: "ok" });
  Object.defineProperty(window, "multizen", { configurable: true, value: { settings: { update, testProxy } } });
  render(<I18nextProvider i18n={i18n}><AppProxySettings initialSettings={{ appProxyMode: "system", appProxyUrl: "" }} /></I18nextProvider>);
  await waitFor(() => expect(screen.getByRole("combobox").closest("fieldset")?.disabled).toBe(false));
  return { update, testProxy, i18n };
}
it("saves only network fields, gates testing on save, and reports actual probe latency", async () => {
  const { update, testProxy } = await mount();
  changeControl(screen.getByRole("combobox"), { target: { value: "manual" } });
  changeControl(screen.getByRole("textbox", { name: "代理地址" }), { target: { value: "http://127.0.0.1:7890" } });
  expect((screen.getByRole("button", { name: "测试更新连接" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "保存代理" }));
  await screen.findByText("代理已保存，新连接将使用此设置。");
  expect(update).toHaveBeenCalledExactlyOnceWith({ appProxyMode: "manual", appProxyUrl: "http://127.0.0.1:7890" });
  fireEvent.click(screen.getByRole("button", { name: "测试更新连接" }));
  await screen.findByText("已连接 GitHub 更新接口（42 毫秒）。");
  expect(testProxy).toHaveBeenCalledOnce();
  changeControl(screen.getByRole("textbox"), { target: { value: "http://127.0.0.1:7891" } });
  expect(screen.queryByText("已连接 GitHub 更新接口（42 毫秒）。")).toBeNull();
});
it("keeps an invalid draft visible and shows a translated save error", async () => {
  await mount(true);
  changeControl(screen.getByRole("combobox"), { target: { value: "manual" } });
  changeControl(screen.getByRole("textbox"), { target: { value: "invalid" } });
  fireEvent.click(screen.getByRole("button", { name: "保存代理" }));
  expect((await screen.findByRole("alert")).textContent).toBe(resources["zh-CN"].errors.APP_PROXY_INVALID);
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("invalid");
  expect((screen.getByRole("button", { name: "测试更新连接" }) as HTMLButtonElement).disabled).toBe(true);
});
it("can return to direct mode even when the unsaved manual endpoint is invalid", async () => {
  const { update } = await mount();
  changeControl(screen.getByRole("combobox"), { target: { value: "manual" } });
  changeControl(screen.getByRole("textbox"), { target: { value: "invalid" } });
  changeControl(screen.getByRole("combobox"), { target: { value: "direct" } });
  fireEvent.click(screen.getByRole("button", { name: "保存代理" }));
  await screen.findByText("代理已保存，新连接将使用此设置。");
  expect(update).toHaveBeenCalledExactlyOnceWith({ appProxyMode: "direct" });
});

it("explains a reachable 404 in three languages without declaring an update or proxy failure", async () => {
  const { testProxy, update, i18n } = await mount();
  testProxy.mockResolvedValueOnce({ latencyMs: 42, httpStatus: 404, outcome: "release-unavailable" });
  fireEvent.click(screen.getByRole("button", { name: "测试更新连接" }));
  await screen.findByRole("status");
  for (const language of ["zh-CN", "zh-TW", "en"] as const) {
    await act(async () => { await i18n.changeLanguage(language); });
    expect(screen.getByRole("status").textContent).toBe(resources[language].settings.network.releaseUnavailable.replace("{{status}}", "404").replace("{{ms}}", "42"));
    expect(screen.getByRole("status").className).toContain("text-amber-300");
    expect(screen.queryByRole("alert")).toBeNull();
  }
  expect(update).not.toHaveBeenCalled(); expect(testProxy).toHaveBeenCalledOnce();
});

it("keeps a transport error distinct from an HTTP response and clears the previous result", async () => {
  const { testProxy } = await mount();
  fireEvent.click(screen.getByRole("button", { name: "测试更新连接" })); await screen.findByRole("status");
  testProxy.mockRejectedValueOnce({ errorCode: "APP_PROXY_TEST_FAILED" });
  fireEvent.click(screen.getByRole("button", { name: "测试更新连接" }));
  expect((await screen.findByRole("alert")).textContent).toBe(resources["zh-CN"].errors.APP_PROXY_TEST_FAILED);
  expect(screen.queryByRole("status")).toBeNull();
});
