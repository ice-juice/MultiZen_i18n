export type QuitReason = "quit" | "install-update" | "session-end";
type Phase = "running" | "preparing" | "ready";

export interface LifecycleOptions {
  beginShutdown: () => void;
  drainServices: () => Promise<void>;
  closeBrowsers: () => Promise<void>;
  stopTransport: () => Promise<void>;
  closeStore: () => void;
  destroyTray: () => void;
  finish: (reason: QuitReason) => void;
  forceExit: () => void;
  onSlowShutdown: (signal: AbortSignal) => Promise<"wait" | "force">;
  reportFailure: (stage: string) => void;
  timeoutMs?: number;
}

/** Closing a window never enters this coordinator. Only explicit application
 * exit does. Accepted work drains before its database/services are disposed. */
export class AppLifecycle {
  private phase: Phase = "running";
  private pending = new Set<Promise<unknown>>();
  private shutdown: Promise<void> | null = null;
  private forced = false;
  private sessionEnding = false;
  constructor(private readonly options: LifecycleOptions) {}
  get isRunning(): boolean { return this.phase === "running"; }
  get canQuit(): boolean { return this.phase === "ready" || this.sessionEnding; }

  run<T>(task: () => T | Promise<T>): Promise<T> {
    if (!this.isRunning) return Promise.reject(new Error("Application is shutting down"));
    const operation = Promise.resolve().then(task);
    this.pending.add(operation);
    void operation.then(() => this.pending.delete(operation), () => this.pending.delete(operation));
    return operation;
  }

  requestQuit(reason: QuitReason = "quit"): Promise<void> {
    if (reason === "session-end") this.sessionEnding = true;
    if (this.shutdown) return this.shutdown;
    this.phase = "preparing";
    // Establish the promise before invoking any callbacks that may re-enter.
    this.shutdown = Promise.resolve().then(() => this.shutdownOnce(reason));
    return this.shutdown;
  }

  private async shutdownOnce(reason: QuitReason): Promise<void> {
    try { this.options.beginShutdown(); }
    catch { this.options.reportFailure("begin-shutdown"); }
    let complete = false;
    const cleanup = this.cleanup().finally(() => { complete = true; });
    while (!complete) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([cleanup, new Promise<void>(resolve => {
        timer = setTimeout(resolve, this.options.timeoutMs ?? 15000);
      })]).finally(() => clearTimeout(timer));
      if (complete) break;
      let decision: "wait" | "force" = "force";
      if (!this.sessionEnding) {
        const controller = new AbortController();
        try { decision = await Promise.race([
          this.options.onSlowShutdown(controller.signal),
          cleanup.then(() => "wait" as const),
        ]); }
        catch { this.options.reportFailure("shutdown-prompt"); }
        finally { controller.abort(); }
      }
      // A pending cleanup may finish while the dialog is open.
      if (complete) break;
      if (decision === "force") {
        this.forced = true;
        this.phase = "ready";
        this.options.forceExit();
        return;
      }
    }
    if (this.forced) return;
    this.phase = "ready";
    this.options.finish(reason);
  }

  private async cleanup(): Promise<void> {
    // Rejections are already delivered to their callers; drain is about
    // completion, not rethrowing business errors during application teardown.
    while (this.pending.size) await Promise.allSettled([...this.pending]);
    try { await this.options.drainServices(); }
    catch {
      this.options.reportFailure("drain-services");
      // Unknown work must not race database disposal. Exit watchdog offers a
      // force option instead of claiming a safe drain after an unexpected error.
      await new Promise<void>(() => {});
    }
    const steps: [string, () => unknown | Promise<unknown>][] = [
      ["close-browsers", this.options.closeBrowsers],
      ["stop-transport", this.options.stopTransport],
      ["close-database", this.options.closeStore],
      ["destroy-tray", this.options.destroyTray],
    ];
    for (const [name, action] of steps) {
      if (this.forced) return;
      try { await action(); } catch { this.options.reportFailure(name); }
    }
  }
}
