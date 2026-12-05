import { fireEvent, screen, waitFor } from "@testing-library/react";

/** Drive both legacy native selects and the shared popup through user events. */
export async function changeControl(element: HTMLElement, event: { target: { value: string } }): Promise<void> {
  if (element.tagName !== "BUTTON" || element.getAttribute("role") !== "combobox") { fireEvent.change(element, event); return; }
  if (element.matches(":disabled")) await waitFor(() => { if (element.matches(":disabled")) throw new Error("Control is still disabled"); });
  if (element.getAttribute("aria-expanded") !== "true") fireEvent.click(element);
  const findOption = () => screen.queryAllByRole("option").find(item => item.getAttribute("data-value") === event.target.value);
  const option = findOption() ?? await waitFor(() => {
    const match = findOption();
    if (!match) throw new Error(`Option ${event.target.value} not available`);
    return match;
  });
  fireEvent.click(option);
}
export function selectionValue(element: HTMLElement): string {
  return element.tagName === "SELECT" ? (element as HTMLSelectElement).value : element.getAttribute("data-value") ?? "";
}
