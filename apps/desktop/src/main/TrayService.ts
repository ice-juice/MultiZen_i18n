import { Menu, nativeImage, Tray } from "electron";
import { nativeText } from "./i18n";

interface TrayOptions {
  iconPath: string;
  onOpen: () => void;
  onQuit: () => void;
}

/** Own the native tray for the lifetime of the app, independently of windows. */
export class TrayService {
  private tray: Tray | null = null;

  constructor(private readonly options: TrayOptions) {}

  get isAvailable(): boolean {
    try { return this.tray !== null && !this.tray.isDestroyed(); }
    catch { return false; }
  }

  enable(): boolean {
    if (this.isAvailable) {
      this.refresh();
      return this.isAvailable;
    }
    this.destroy();
    try {
      const icon = nativeImage.createFromPath(this.options.iconPath);
      if (icon.isEmpty()) return false;
      this.tray = new Tray(icon);
      // Windows primary click restores the same window. Electron owns the
      // native right-click context menu; language refresh does not rebind events.
      this.tray.on("click", this.options.onOpen);
      this.refresh();
      return this.isAvailable;
    } catch {
      this.destroy();
      return false;
    }
  }

  refresh(): void {
    if (!this.isAvailable) return;
    try {
      this.tray!.setToolTip(nativeText("tray.tooltip"));
      this.tray!.setContextMenu(Menu.buildFromTemplate([
        { label: nativeText("tray.open"), click: this.options.onOpen },
        { label: nativeText("tray.quit"), click: this.options.onQuit },
      ]));
    } catch {
      // A broken tray must never leave an apparently recoverable hidden window.
      // The main lifecycle owner checks isAvailable before hiding the window.
      this.destroy();
    }
  }

  destroy(): void {
    const tray = this.tray;
    this.tray = null;
    if (!tray) return;
    try { tray.removeAllListeners(); } catch { /* already disposed by the OS */ }
    try { tray.destroy(); } catch { /* app shutdown must continue */ }
  }
}
