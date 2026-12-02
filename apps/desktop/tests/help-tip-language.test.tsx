// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { createI18n } from "../src/shared/i18n/resources";
import { HelpTip } from "../src/renderer/src/components/atoms/HelpTip";
import { Modal } from "../src/renderer/src/components/atoms/Modal";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
function mount(content: React.ReactNode) {
  const i18n = createI18n("zh-CN");
  return { ...render(<I18nextProvider i18n={i18n}>{content}</I18nextProvider>), i18n };
}

it("keeps help hidden, supports moving from the icon into the bubble, and dismisses on leave", () => {
  vi.useFakeTimers();
  mount(<HelpTip label="代理">仅影响新连接</HelpTip>);
  const button = screen.getByRole("button", { name: "代理说明" });
  expect(screen.queryByText("仅影响新连接")).toBeNull();
  fireEvent.pointerEnter(button, { pointerType: "mouse" });
  const tip = screen.getByRole("tooltip");
  expect(button.getAttribute("aria-describedby")).toBe(tip.id);
  fireEvent.pointerLeave(button);
  fireEvent.pointerEnter(tip);
  act(() => vi.advanceTimersByTime(200));
  expect(screen.getByRole("tooltip")).toBe(tip);
  fireEvent.pointerLeave(tip);
  act(() => vi.advanceTimersByTime(200));
  expect(screen.queryByRole("tooltip")).toBeNull();
});

it("pins on click, closes on a second click or outside press, and only opens one bubble", () => {
  mount(
    <>
      <HelpTip label="代理">连接范围</HelpTip>
      <HelpTip label="内核">内核差异</HelpTip>
    </>,
  );
  const proxy = screen.getByRole("button", { name: "代理说明" });
  fireEvent.click(proxy);
  expect(screen.getByRole("tooltip").textContent).toBe("连接范围");
  fireEvent.click(proxy);
  expect(screen.queryByRole("tooltip")).toBeNull();
  fireEvent.click(proxy);
  fireEvent.click(screen.getByRole("button", { name: "内核说明" }));
  expect(screen.getAllByRole("tooltip")).toHaveLength(1);
  expect(screen.getByRole("tooltip").textContent).toBe("内核差异");
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole("tooltip")).toBeNull();
});

it("uses focus and Escape without closing its parent dialog or submitting a form", () => {
  const close = vi.fn();
  const submit = vi.fn((event) => event.preventDefault());
  mount(
    <Modal open onClose={close} title="编辑代理">
      <form onSubmit={submit}>
        <input aria-label="代理名称" defaultValue="保留草稿" />
        <HelpTip label="代理">连接范围</HelpTip>
      </form>
    </Modal>,
  );
  const button = screen.getByRole("button", { name: "代理说明" });
  act(() => button.focus());
  expect(screen.getByRole("tooltip")).toBeTruthy();
  fireEvent.click(button);
  expect(submit).not.toHaveBeenCalled();
  fireEvent.keyDown(button, { key: "Escape" });
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(close).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(button);
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("保留草稿");
  fireEvent.keyDown(button, { key: "Escape" });
  expect(close).toHaveBeenCalledTimes(1);
});

it("does not automatically open header help when a dialog receives initial focus", () => {
  vi.useFakeTimers();
  mount(
    <Modal
      open
      onClose={vi.fn()}
      title={
        <>
          编辑代理<HelpTip label="代理">连接范围</HelpTip>
        </>
      }
    >
      <input aria-label="代理名称" />
    </Modal>,
  );
  act(() => vi.advanceTimersByTime(80));
  expect(screen.queryByRole("tooltip")).toBeNull();
});

it("translates the help control in place without touching a nearby draft", async () => {
  const { i18n } = mount(
    <>
      <input aria-label="draft" defaultValue="unsaved" />
      <HelpTip label="MCP">HTTP</HelpTip>
    </>,
  );
  const button = screen.getByRole("button", { name: "MCP说明" });
  fireEvent.click(button);
  await act(async () => {
    await i18n.changeLanguage("en");
  });
  expect(screen.getByRole("button", { name: "About MCP" })).toBe(button);
  expect(screen.getByRole("tooltip").textContent).toBe("HTTP");
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("unsaved");
});
