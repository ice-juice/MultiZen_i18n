// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { resources } from "../src/shared/i18n/resources";
import { NetworkDiagnostics } from "../src/renderer/src/components/network/NetworkDiagnostics";
import type { NetworkDiagnosticReport } from "@multizen/types";
afterEach(cleanup);
const failure: NetworkDiagnosticReport = { version: 1, startedAt: "2026-12-05T00:00:00.000Z", durationMs: 80, platform: "win32-x64", client: "application-network", target: "connectivity", targetHost: "www.cloudflare.com", scope: "catalog", routeMode: "profile", hopTypes: ["socks5"], dns: "proxy", dnsLeakMeasured: false, status: "failed", steps: [{ phase: "exitConnect", status: "passed", durationMs: 20 }, { phase: "targetTls", status: "failed", durationMs: 60, code: "TLS_FAILED" }] };
async function fixture() {
  const language = createInstance(); await language.init({ lng: "zh-CN", resources });
  const diagnose = vi.fn().mockResolvedValue(failure);
  Object.defineProperty(window, "multizen", { configurable: true, value: { network: { diagnose, onChanged: () => () => {} } } });
  const view = (id: string, disabled = false) => <I18nextProvider i18n={language}><NetworkDiagnostics request={{ scope: "catalog", proxyId: id, target: "connectivity" }} disabled={disabled} /></I18nextProvider>;
  return { diagnose, view };
}
async function expand() { fireEvent.click(screen.getByText("分阶段网络诊断 · 环境代理")); await screen.findByRole("button", { name: "开始诊断" }); }
it("shows the actual failure stage and scope without presenting a DNS verdict", async () => {
  const { view, diagnose } = await fixture(); render(view("proxy"));
  expect(screen.queryByRole("combobox")).toBeNull(); await expand();
  fireEvent.click(screen.getByRole("button", { name: "开始诊断" }));
  await screen.findByText("目标 TLS 握手"); expect(screen.getByText(/TLS 握手或证书校验失败/)).toBeTruthy();
  expect(screen.getByText(/不代表 DNS 泄漏检测通过/)).toBeTruthy(); expect(screen.getByRole("button", { name: "导出诊断报告" })).toBeTruthy();
  expect(diagnose).toHaveBeenCalledWith({ scope: "catalog", proxyId: "proxy", target: "connectivity" });
});
it("discards a result when the selected route changes and prevents duplicate requests", async () => {
  const { view, diagnose } = await fixture(); let finish!: (value: NetworkDiagnosticReport) => void;
  diagnose.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const rendered = render(view("old")); await expand();
  const button = screen.getByRole("button", { name: "开始诊断" }); fireEvent.click(button); fireEvent.click(button);
  expect(diagnose).toHaveBeenCalledTimes(1); rendered.rerender(view("new")); finish(failure);
  await waitFor(() => expect(screen.getByRole("button", { name: "开始诊断" }).hasAttribute("disabled")).toBe(false));
  expect(screen.queryByText("目标 TLS 握手")).toBeNull();
});
it("does not diagnose an incomplete route", async () => {
  const { view, diagnose } = await fixture(); render(view("proxy", true)); await expand();
  fireEvent.click(screen.getByRole("button", { name: "开始诊断" })); expect(diagnose).not.toHaveBeenCalled();
});
