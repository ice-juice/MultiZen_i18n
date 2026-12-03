import { randomUUID } from "node:crypto";
import {
  AutomationExecutionError,
  type AutomationContextSource, type AutomationPageProvider,
  type BorrowedAutomationPage, type PageScope, type RuntimePageSummary,
} from "@multizen/browser-automation/execution";

/** The registry borrows the driver's context; it never owns its lifetime. */
export class AutomationSessionRegistry implements AutomationPageProvider {
  readonly serviceGeneration: string;
  constructor(private readonly source: AutomationContextSource, options: { serviceGeneration?: string } = {}) {
    this.serviceGeneration = options.serviceGeneration ?? randomUUID();
  }

  async listPages(profileId: string): Promise<RuntimePageSummary[]> {
    const binding = await this.source.getAutomationContext(profileId);
    binding.assertCurrent();
    const results: RuntimePageSummary[] = [];
    // Scope selection cannot wait indefinitely for a renderer context created
    // by a failed navigation. Titles are optional summaries, never identity.
    const titleDeadline = Date.now() + 250;
    for (const page of binding.context.pages()) {
      if (page.isClosed()) continue;
      const tabId = await binding.tabId(page);
      let timer: ReturnType<typeof setTimeout> | undefined, navigated = false;
      const changed = () => { navigated = true; };
      page.on("framenavigated", changed);
      let title = "";
      try {
        const remaining = titleDeadline - Date.now();
        if (remaining > 0) title = await Promise.race([page.title().catch(() => ""), new Promise<string>(resolve => {
          timer = setTimeout(() => resolve(""), remaining);
        })]);
      } finally { clearTimeout(timer); page.off("framenavigated", changed); }
      binding.assertCurrent();
      if (page.isClosed()) continue;
      if (navigated) title = ""; // Never pair an old title with a new document URL.
      results.push({ scope: { serviceGeneration: this.serviceGeneration, profileId,
        launchGeneration: binding.launchGeneration, tabId }, url: page.url(), title });
    }
    return results;
  }

  async borrow(scope: PageScope): Promise<BorrowedAutomationPage> {
    if (scope.serviceGeneration !== this.serviceGeneration) throw new AutomationExecutionError("ENVIRONMENT_CHANGED");
    const binding = await this.source.getAutomationContext(scope.profileId);
    if (binding.launchGeneration !== scope.launchGeneration) throw new AutomationExecutionError("ENVIRONMENT_CHANGED");
    binding.assertCurrent();
    let selected;
    for (const page of binding.context.pages()) {
      if (!page.isClosed() && await binding.tabId(page) === scope.tabId) { selected = page; break; }
    }
    if (!selected) throw new AutomationExecutionError("TAB_NOT_FOUND");
    const page = selected;
    const controller = new AbortController();
    let released = false;
    const abort = () => controller.abort(new AutomationExecutionError("ENVIRONMENT_CHANGED"));
    binding.signal.addEventListener("abort", abort, { once: true });
    page.once("close", abort);
    if (binding.signal.aborted || page.isClosed()) abort();
    const assertCurrent = () => {
      if (released || controller.signal.aborted || page.isClosed()) throw new AutomationExecutionError("ENVIRONMENT_CHANGED");
      binding.assertCurrent();
    };
    return {
      scope: { ...scope }, page, signal: controller.signal, assertCurrent,
      async release() {
        if (released) return;
        released = true;
        binding.signal.removeEventListener("abort", abort);
        page.off("close", abort);
        // Releasing a lease must not close Page/Context/Browser or disconnect
        // a shared driver client. Only this lease's listeners are discarded.
      },
    };
  }

  async resolveScope(profileId: string, tabId?: string): Promise<PageScope> {
    const pages = await this.listPages(profileId);
    if (tabId) {
      const match = pages.find(p => p.scope.tabId === tabId);
      if (!match) throw new AutomationExecutionError("TAB_NOT_FOUND");
      return match.scope;
    }
    if (pages.length > 1) throw new AutomationExecutionError("TAB_REQUIRED");
    if (!pages[0]) throw new AutomationExecutionError("TAB_NOT_FOUND");
    return pages[0].scope;
  }
}
