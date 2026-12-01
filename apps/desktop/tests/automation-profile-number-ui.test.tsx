// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { createI18n } from "../src/shared/i18n/resources";
import { ProfileTile, type TileData } from "../src/renderer/src/components/profile/ProfileTile";
import { ProfileRow } from "../src/renderer/src/components/profile/ProfileRow";
import { CommandPalette } from "../src/renderer/src/components/palette/CommandPalette";

vi.mock("../src/renderer/src/components/atoms/Cube", () => ({ Cube: () => null }));
vi.mock("../src/renderer/src/lib/emojiTint", () => ({ emojiTint: () => "rgba(148,163,184,0.1)" }));

afterEach(cleanup);
const profile = (id: string, number: number): TileData => ({ id, profileNumber: number, name: "同名环境", tags: [], isRunning: false, state: "idle" });

describe("visible stable environment numbers", () => {
  it.each([ProfileTile, ProfileRow])("identifies same-name environments and keeps their numbers when reordered (%s)", Component => {
    const first = profile("uuid-a", 7), second = profile("uuid-b", 19), selected = vi.fn();
    const i18n = createI18n("zh-CN");
    const view = (items: TileData[]) => <I18nextProvider i18n={i18n}>{items.map(p => <Component key={p.id} profile={p}
      onOpen={() => selected(p.id)} onLaunch={vi.fn()} onStop={vi.fn()} onExport={vi.fn()} onDelete={vi.fn()} />)}</I18nextProvider>;
    const { rerender } = render(view([first, second]));
    expect(screen.getByLabelText("环境编号 7").textContent).toBe("#7");
    fireEvent.click(screen.getByLabelText("环境编号 19"));
    expect(selected).toHaveBeenLastCalledWith("uuid-b");
    rerender(view([second, { ...first, name: "已改名" }]));
    fireEvent.click(screen.getByLabelText("环境编号 7"));
    expect(selected).toHaveBeenLastCalledWith("uuid-a");
    expect(screen.getByLabelText("环境编号 7").title).toContain("uuid-a");
  });
  it("finds an exact #number in the command palette without confusing it with a name or UUID", () => {
    const chosen = profile("uuid-target", 12), other = { ...profile("uuid-with-12", 123), name: "名称包含12" };
    const onAction = vi.fn();
    render(<I18nextProvider i18n={createI18n("zh-CN")}><CommandPalette open profiles={[other, chosen]} onClose={vi.fn()} onAction={onAction} /></I18nextProvider>);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "#12" } });
    expect(screen.queryByText("名称包含12", { exact: false })).toBeNull();
    const label = screen.getByText(/环境编号 12/);
    const button = label.closest("button")!;
    expect(within(button).getByText(/同名环境/)).toBeDefined();
    fireEvent.click(button);
    expect(onAction).toHaveBeenCalledWith({ kind: "launch", profileId: "uuid-target" });
  });
});
