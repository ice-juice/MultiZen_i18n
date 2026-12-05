// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { createI18n } from "../src/shared/i18n/resources";
import { Select, MultiSelect } from "../src/renderer/src/components/atoms/Select";
import { Modal } from "../src/renderer/src/components/atoms/Modal";

afterEach(cleanup);
function Single({ disabled = false }: { disabled?: boolean }) {
  const [value, setValue] = useState("a");
  return <Select aria-label="Engine" value={value} disabled={disabled} onValueChange={setValue}>
    <option value="a">Alpha</option><option disabled value="b">Unavailable</option><option value="c">Gamma</option>
  </Select>;
}
function mount(element: React.ReactNode) { return render(<I18nextProvider i18n={createI18n("en")}>{element}</I18nextProvider>); }
describe("shared choice menus", () => {
  it("commits exactly one single choice and restores focus", async () => {
    mount(<Single />); const user = userEvent.setup(); const trigger = screen.getByRole("combobox");
    await user.click(trigger); await user.click(screen.getByRole("option", { name: "Gamma" }));
    expect(trigger.getAttribute("value")).toBe("c"); expect(screen.queryByRole("listbox")).toBeNull(); expect(document.activeElement).toBe(trigger);
  });
  it("keeps multiple choices open and clears with the all row", async () => {
    function Multiple() { const [values, setValues] = useState<string[]>([]); return <MultiSelect aria-label="Status" values={values} onChange={setValues} allLabel="All statuses" options={[{ value: "a", label: "Running", count: 2 }, { value: "b", label: "Idle", count: 3 }]} />; }
    mount(<Multiple />); const user = userEvent.setup(); await user.click(screen.getByRole("button", { name: "Status" }));
    for (const name of ["Running", "Idle"]) await user.click(screen.getByRole("checkbox", { name }));
    expect(screen.getAllByRole("checkbox").every(row => row.getAttribute("aria-checked") === "true")).toBe(true);
    await user.click(screen.getByRole("button", { name: "All statuses" }));
    expect(screen.getAllByRole("checkbox").every(row => row.getAttribute("aria-checked") === "false")).toBe(true);
  });
  it("supports arrows, skips disabled choices and closes with Escape without committing", async () => {
    mount(<Single />); const user = userEvent.setup(); screen.getByRole("combobox").focus();
    await user.keyboard("{ArrowDown}{ArrowDown}"); expect(document.activeElement?.textContent).toBe("Gamma");
    await user.keyboard("{Escape}"); expect(screen.getByRole("combobox").getAttribute("value")).toBe("a");
    await user.keyboard("{ArrowUp}{Enter}"); expect(screen.getByRole("combobox").getAttribute("value")).toBe("c");
  });
  it("keeps the containing modal open on the first Escape", async () => {
    const onClose = vi.fn(); mount(<Modal open onClose={onClose}><Single /></Modal>); const user = userEvent.setup();
    await user.click(screen.getByRole("combobox")); await user.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled(); expect(screen.queryByRole("listbox")).toBeNull();
    await user.keyboard("{Escape}"); expect(onClose).toHaveBeenCalledOnce();
  });
  it("searches long lists and exposes the empty state", async () => {
    mount(<Select aria-label="Locale" value="1" onValueChange={() => {}} options={Array.from({ length: 30 }, (_, i) => ({ value: String(i), label: `Locale ${i}` }))} />);
    const user = userEvent.setup(); await user.click(screen.getByRole("combobox")); await user.type(screen.getByRole("searchbox"), "Locale 29");
    expect(screen.getAllByRole("option")).toHaveLength(1); await user.type(screen.getByRole("searchbox"), "missing"); expect(screen.getByRole("status").textContent).toBe("No matching options");
  });
  it("honors disabled fields and inherited disabled fieldsets", async () => {
    mount(<><Single disabled /><fieldset disabled><Single /></fieldset></>); const user = userEvent.setup();
    for (const trigger of screen.getAllByRole("combobox")) await user.click(trigger);
    expect(screen.queryByRole("listbox")).toBeNull();
  });
  it("moves from search to the last choice with ArrowUp and opens the first choice with Home", async () => {
    mount(<Select aria-label="Locale" value="15" onValueChange={() => {}} options={Array.from({ length: 30 }, (_, i) => ({ value: String(i), label: `Locale ${i}` }))} />);
    const user = userEvent.setup(); await user.click(screen.getByRole("combobox"));
    await user.keyboard("{ArrowUp}"); expect(document.activeElement?.textContent).toBe("Locale 29");
    await user.keyboard("{Escape}{Home}"); expect(document.activeElement?.textContent).toBe("Locale 0");
  });
  it("closes the previous menu and dismisses on an outside click", async () => {
    mount(<><Single /><Single /><button>Outside</button></>); const user = userEvent.setup();
    const triggers = screen.getAllByRole("combobox"); await user.click(triggers[0]!); await user.click(triggers[1]!);
    expect(screen.getAllByRole("listbox")).toHaveLength(1); expect(triggers[0]!.getAttribute("aria-expanded")).toBe("false");
    await user.click(screen.getByRole("button", { name: "Outside" })); expect(screen.queryByRole("listbox")).toBeNull();
  });
});
