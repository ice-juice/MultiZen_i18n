import { fireEvent } from "@testing-library/react";

/** Exercise the same option click a user performs; retain input change support. */
export function changeControl(control: HTMLElement, event: { target: { value: string } }): void {
  if (control.getAttribute("role") !== "combobox") { fireEvent.change(control, event); return; }
  if (control.matches(":disabled")) return;
  if (control.getAttribute("aria-expanded") !== "true") fireEvent.click(control);
  const option = Array.from(control.parentElement!.querySelectorAll<HTMLElement>('[role="option"]'))
    .find(row => row.dataset.value === String(event.target.value));
  if (!option) throw new Error(`Option not found: ${event.target.value}`);
  fireEvent.click(option);
}
