import { changeControl } from "./select-control";
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { createI18n } from "../src/shared/i18n/resources";
import { Constellation } from "../src/renderer/src/components/profile/Constellation";
import { emptyProfileFilters, matchesProfileFilters } from "../src/renderer/src/components/profile/profileFilters";
import type { TileData } from "../src/renderer/src/components/profile/ProfileTile";
import type { ProfileSummary, NetworkRouteSummary } from "@multizen/types";
import type { ActivityEvent } from "../src/renderer/src/types";

vi.mock("../src/renderer/src/components/atoms/Cube", () => ({ Cube: () => null }));
vi.mock("../src/renderer/src/lib/emojiTint", () => ({ emojiTint: () => "rgba(148,163,184,0.1)" }));
vi.mock("../src/renderer/src/lib/proxyHealth", () => ({ useProxyHealth: () => ({ health: { status: "direct" }, recheck: vi.fn() }) }));
beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

const profile = (number: number, patch: Partial<ProfileSummary> = {}): ProfileSummary => ({
  id: `uuid-${number}`, profileNumber: number, name: `Shop ${number}`, tags: [], isRunning: false, engine: "cloakbrowser", ...patch,
});
const route = (...hosts: string[]): NetworkRouteSummary => ({ mode: "chain", fingerprint: hosts.join(), hops: hosts.map(host => ({ host, port: 1080, type: "socks5", name: "", hasAuth: false })) });
const source = () => [
  profile(12, { name: "Alpha west", tags: ["sales"], isRunning: true }),
  profile(2, { name: "ALPHA east", tags: ["sales", "east"], engine: "camoufox", proxy: { type: "http", host: "192.0.2.22", port: 80 } }),
  profile(30, { name: "Beta shop", tags: ["support"], engine: "camoufox", isRunning: true }),
  profile(8, { name: "Alpha lab" }),
];
function mount(profiles = source(), recentEvents: ActivityEvent[] = []) {
  const language = createI18n("zh-CN");
  const callbacks = { onSelect: vi.fn(), onCreate: vi.fn(), onLaunch: vi.fn(), onStop: vi.fn(), onExport: vi.fn(), onDelete: vi.fn() };
  const view = (items: ProfileSummary[], events = recentEvents) => <I18nextProvider i18n={language}><Constellation profiles={items} recentEvents={events} {...callbacks} /></I18nextProvider>;
  const rendered = render(view(profiles));
  return { ...rendered, language, refresh: (items: ProfileSummary[], events?: ActivityEvent[]) => rendered.rerender(view(items, events)) };
}
const ids = () => screen.queryAllByLabelText(/^环境编号 \d+$/).map(element => element.textContent);
const input = (label: string, value: string) => changeControl(screen.getByRole("searchbox", { name: label }), { target: { value } });
const status = () => { fireEvent.click(screen.getByRole("button", { name: "环境状态" })); return within(screen.getByRole("group", { name: "环境状态" })); };

describe("stable environment list and composed filters", () => {
  it.each(["grid", "list"])("keeps numeric creation order through edits, state changes and refreshed input order (%s)", mode => {
    window.localStorage.setItem("multizen.ui.profilesView", JSON.stringify(mode));
    const items = source(); const page = mount(items);
    expect(ids()).toEqual(["#2", "#8", "#12", "#30"]);
    page.refresh([...items].reverse().map(p => ({ ...p, name: `Renamed ${p.profileNumber}`, isRunning: !p.isRunning, lastOpenedAt: new Date().toISOString() })));
    expect(ids()).toEqual(["#2", "#8", "#12", "#30"]);
    expect(items.map(p => p.profileNumber)).toEqual([12, 2, 30, 8]);
  });

  it("combines case-insensitive partial name, engine, tags, status and proxy address then resets", () => {
    mount(); input("名称 / #ID", "  alpha  ");
    changeControl(screen.getByRole("combobox", { name: "浏览器内核" }), { target: { value: "camoufox" } });
    fireEvent.click(status().getByRole("checkbox", { name: "空闲" }));
    fireEvent.click(screen.getByRole("button", { name: "环境状态" }));
    fireEvent.click(screen.getByRole("button", { name: "标签分组" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "sales" }));
    fireEvent.click(screen.getByRole("button", { name: "标签分组" }));
    input("代理 IP / 域名", "192.0.2.");
    expect(ids()).toEqual(["#2"]);
    expect(within(screen.getByRole("search")).getByRole("status").textContent).toBe("1 / 4");
    fireEvent.click(screen.getByRole("button", { name: "清空筛选" }));
    expect(ids()).toEqual(["#2", "#8", "#12", "#30"]);
  });

  it("uses OR within the status dropdown and preserves selections while switching views", () => {
    mount(); const menu = status();
    fireEvent.click(menu.getByRole("checkbox", { name: "运行中" }));
    expect(ids()).toEqual(["#12", "#30"]);
    fireEvent.click(menu.getByRole("checkbox", { name: "空闲" }));
    expect(ids()).toEqual(["#2", "#8", "#12", "#30"]);
    fireEvent.click(menu.getByRole("checkbox", { name: "运行中" }));
    expect(ids()).toEqual(["#2", "#8"]);
    fireEvent.click(screen.getByRole("button", { name: "环境状态" }));
    fireEvent.click(screen.getByTitle("列表视图"));
    expect(ids()).toEqual(["#2", "#8"]);
    fireEvent.click(status().getByRole("button", { name: "全部状态" }));
    expect(ids()).toHaveLength(4);
  });

  it.each(["text", "row", "count"])("clicks the whole status option without dismissing or double toggling (%s)", async target => {
    mount(); const user = userEvent.setup(); const menu = status();
    const checkbox = menu.getByRole("checkbox", { name: "运行中" });
    const row = checkbox.closest("label") ?? checkbox;
    const hit = target === "text" ? within(row).getByText("运行中") : target === "count" ? within(row).getByText("2") : row;
    await user.click(hit);
    expect(screen.queryByRole("group", { name: "环境状态" })).not.toBeNull();
    expect(ids()).toEqual(["#12", "#30"]);
    await user.click(hit);
    expect(ids()).toEqual(["#2", "#8", "#12", "#30"]);
  });

  it("retains AI and error statuses as independently selectable options", () => {
    const items = source().map(p => ({ ...p, isRunning: true }));
    const events = [
      { id: "a", profileId: "uuid-2", tool: "browser_click", status: "success", timestamp: new Date().toISOString() },
      { id: "b", profileId: "uuid-8", tool: "browser_click", status: "error", timestamp: new Date().toISOString() },
    ] as ActivityEvent[];
    mount(items, events); const menu = status();
    fireEvent.click(menu.getByRole("checkbox", { name: "AI 驱动" }));
    fireEvent.click(menu.getByRole("checkbox", { name: "错误" }));
    expect(ids()).toEqual(["#2", "#8"]);
  });

  it("searches all tags beyond the former twelve-tag limit, unions tags and supports untagged", () => {
    mount([profile(1, { tags: Array.from({ length: 18 }, (_, i) => `tag-${i}`) }), profile(2), profile(3, { tags: ["sales"] })]);
    fireEvent.click(screen.getByRole("button", { name: "标签分组" }));
    input("搜索标签", "tag-17");
    fireEvent.click(screen.getByRole("checkbox", { name: "tag-17" }));
    expect(ids()).toEqual(["#1"]);
    input("搜索标签", "");
    fireEvent.click(screen.getByRole("checkbox", { name: "无标签" }));
    expect(ids()).toEqual(["#1", "#2"]);
    fireEvent.click(screen.getByRole("checkbox", { name: "sales" }));
    expect(ids()).toEqual(["#1", "#2", "#3"]);
  });

  it("selects tag text and row space after typing in tag search without losing focus to dismissal", async () => {
    mount(); const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "标签分组" }));
    await user.type(screen.getByRole("searchbox", { name: "搜索标签" }), "sal");
    const menu = within(screen.getByRole("group", { name: "标签分组" }));
    await user.click(menu.getByText("sales"));
    expect(ids()).toEqual(["#2", "#12"]);
    expect(screen.getByRole("group", { name: "标签分组" })).toBeTruthy();
    await user.click(menu.getByRole("checkbox", { name: "sales" }));
    expect(ids()).toEqual(["#2", "#8", "#12", "#30"]);
  });

  it("keeps an active tag removable after editing away its last matching profile", () => {
    const page = mount([profile(1, { tags: ["old"] })]);
    fireEvent.click(screen.getByRole("button", { name: "标签分组" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "old" }));
    page.refresh([profile(1)]);
    expect(ids()).toEqual([]);
    fireEvent.click(screen.getByRole("checkbox", { name: "old" }));
    expect(ids()).toEqual(["#1"]);
  });

  it("finds exact #ID and supports empty-result recovery", () => {
    mount(); input("名称 / #ID", "#12"); expect(ids()).toEqual(["#12"]);
    input("名称 / #ID", "#1"); expect(ids()).toEqual([]);
    expect(screen.getByText("没有符合当前筛选条件的配置。")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("search")).getByRole("button", { name: "清空筛选" }));
    expect(ids()).toHaveLength(4);
  });

  it("supports keyboard selection, Escape focus return and outside dismissal", async () => {
    mount(); const user = userEvent.setup(); const button = screen.getByRole("button", { name: "环境状态" });
    button.focus(); await user.keyboard("{Enter}");
    await user.keyboard("{ArrowDown} ");
    expect(ids()).toEqual(["#12", "#30"]);
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(button);
    expect(screen.queryByRole("group", { name: "环境状态" })).toBeNull();
    await user.click(button); await user.click(screen.getByRole("searchbox", { name: "名称 / #ID" }));
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps the menu open on panel padding and closes it when keyboard focus leaves", async () => {
    mount(); const user = userEvent.setup(); status();
    await user.click(screen.getByRole("group", { name: "环境状态" }));
    expect(screen.getByRole("group", { name: "环境状态" })).toBeTruthy();
    act(() => screen.getByRole("checkbox", { name: "空闲" }).focus());
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "标签分组" }));
    expect(screen.queryByRole("group", { name: "环境状态" })).toBeNull();
  });

  it("translates an open dropdown without clearing its values", async () => {
    const page = mount(); fireEvent.click(status().getByRole("checkbox", { name: "空闲" }));
    await act(async () => { await page.language.changeLanguage("en"); });
    expect(screen.getByRole("checkbox", { name: "Idle" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("group", { name: "Environment status" })).toBeTruthy();
    await act(async () => { await page.language.changeLanguage("zh-TW"); });
    expect(screen.getByRole("checkbox", { name: "閒置" }).getAttribute("aria-checked")).toBe("true");
  });
});

describe("proxy address filtering", () => {
  const routed = (saved: NetworkRouteSummary, running?: NetworkRouteSummary): TileData => ({
    ...profile(1), state: "idle", network: { version: 1, mode: "app" }, networkState: { saved, running, pending: !!running },
  });
  it.each(["192.0.2.", " EXAMPLE.NET ", "2001:db8:"])("finds any chain host, IPv6 or domain fragment: %s", query => {
    const p = routed(route("192.0.2.1", "exit.example.net", "2001:db8::1"));
    expect(matchesProfileFilters(p, { ...emptyProfileFilters(), proxy: query })).toBe(true);
  });
  it("matches a still-running route when the saved proxy has changed", () => {
    const p = routed(route("new.example.net"), route("old.example.net"));
    expect(matchesProfileFilters(p, { ...emptyProfileFilters(), proxy: "old." })).toBe(true);
    expect(matchesProfileFilters(p, { ...emptyProfileFilters(), proxy: "new." })).toBe(true);
  });
  it("never matches stale legacy values, proxy names, credentials or direct connections", () => {
    const p = { ...routed(route()), proxy: { host: "192.0.2.5", port: 80, type: "http" as const, username: "user", password: "secret" } };
    expect(matchesProfileFilters(p, { ...emptyProfileFilters(), proxy: "192.0.2.5" })).toBe(false);
    const legacy = { ...p, network: undefined };
    expect(matchesProfileFilters(legacy, { ...emptyProfileFilters(), proxy: "secret" })).toBe(false);
    expect(matchesProfileFilters({ ...profile(2), state: "idle" }, { ...emptyProfileFilters(), proxy: "192." })).toBe(false);
  });
});
