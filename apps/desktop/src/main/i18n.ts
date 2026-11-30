import { Menu, type MenuItemConstructorOptions } from "electron";
import { createI18n } from "../shared/i18n/resources";
import type { ResolvedUiLanguage } from "../shared/i18n/types";

const mainI18n = createI18n("en");
export function setMainLanguage(language: ResolvedUiLanguage): void {
  // All resources are statically bundled; languageChanged has no network work.
  void mainI18n.changeLanguage(language);
}
export function nativeText(key: string, options: Record<string, string | number> = {}): string {
  return String(mainI18n.t(key, { ...options, ns: "native" }));
}

/** Electron's default application menu does not follow our display language. */
export function refreshApplicationMenu(): void {
  const item = (role: MenuItemConstructorOptions["role"], key: string = role ?? ""): MenuItemConstructorOptions => ({ role, label: nativeText(`menu.${key}`) });
  const template: MenuItemConstructorOptions[] = [];
  if (process.platform === "darwin") {
    template.push({ label: "MultiZen", submenu: [item("about"), { type: "separator" }, item("services"), { type: "separator" }, item("hide"), item("hideOthers"), item("unhide"), { type: "separator" }, item("quit")] });
  }
  template.push(
    { label: nativeText("menu.file"), submenu: [item("close"), ...(process.platform === "darwin" ? [] : [item("quit")])] },
    { label: nativeText("menu.edit"), submenu: [item("undo"), item("redo"), { type: "separator" }, item("cut"), item("copy"), item("paste"), item("selectAll")] },
    { label: nativeText("menu.view"), submenu: [item("reload"), item("forceReload"), item("toggleDevTools", "devTools"), { type: "separator" }, item("resetZoom"), item("zoomIn"), item("zoomOut"), { type: "separator" }, item("togglefullscreen", "fullScreen")] },
    { label: nativeText("menu.window"), submenu: [item("minimize"), item("zoom"), ...(process.platform === "darwin" ? [item("front")] : [])] },
    { label: nativeText("menu.help"), submenu: [item("about")] },
  );
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
