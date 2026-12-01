import { beforeAll, afterAll, beforeEach, afterEach, describe, expect, test } from "vitest";
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { AutomationExecutionError, PlaywrightExecutor, SnapshotRegistry, type AutomationContextBinding,
  type BrowserAction, type PageScope, type ElementTarget } from "@multizen/browser-automation/execution";
import { AutomationSessionRegistry } from "../src/main/automation/AutomationSessionRegistry";

let browser: Browser, server: Server, origin: string, context: BrowserContext, page: Page;
let registry: AutomationSessionRegistry, executor: PlaywrightExecutor, scope: PageScope;
let binding: AutomationContextBinding, controller: AbortController, generation: string;
const css = (value: string): ElementTarget => ({ locator: { kind: "css", value } });
const role = (name: string): ElementTarget => ({ locator: { kind: "role", role: "button", name } });

beforeAll(async () => {
  const html = await readFile(new URL("./fixtures/automation-execution.html", import.meta.url), "utf8");
  server = createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(req.url?.startsWith("/frame") ? '<html><body><label>框架输入<input id="frame-input"></label><button onclick="window.pressed=true">框架按钮</button></body></html>' : html);
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch({ executablePath: process.env.MULTIZEN_TEST_BROWSER ?? "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
});
afterAll(async () => { await browser?.close(); await new Promise<void>(r => server?.close(() => r())); });
beforeEach(async () => {
  context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  page = await context.newPage(); await page.goto(origin); await page.frameLocator("#frame").getByLabel("框架输入").waitFor();
  controller = new AbortController(); generation = randomUUID();
  const ids = new WeakMap<Page, string>(); let id = 0;
  binding = { profileId: "fixture", launchGeneration: generation, context, signal: controller.signal,
    assertCurrent() { if (controller.signal.aborted || generation !== binding.launchGeneration) throw new AutomationExecutionError("ENVIRONMENT_CHANGED"); },
    async tabId(p) { if (!ids.has(p)) ids.set(p, `tab-${++id}`); return ids.get(p)!; } };
  registry = new AutomationSessionRegistry({ getAutomationContext: async () => binding }, { serviceGeneration: "service-fixture" });
  scope = await registry.resolveScope("fixture");
  executor = new PlaywrightExecutor({ pages: registry });
});
afterEach(async () => { executor.dispose(); controller.abort(); await context.close(); });

describe("ordinary execution independent of Jev", () => {
  test("T01 snapshot and ordinary form actions work without provider", async () => {
    const snap = await executor.snapshot(scope, { query: "订单" });
    expect(snap.elements.some(e => e.name === "订单编号")).toBe(true);
    let dispatches = 0;
    const options = { beforeDispatch: () => { dispatches++; } };
    const actions: BrowserAction[] = [
      { op: "fill", target: { locator: { kind: "label", value: "订单编号" } }, text: "订单-中文001" },
      { op: "set_checked", target: css("#checked"), checked: true },
      { op: "select_option", target: css("#select"), value: "done" },
      { op: "click", target: role("查询") },
      { op: "wait_for", assertion: { kind: "text", target: css("#result"), equals: "找到订单" } },
      { op: "assert", assertion: { kind: "checked", target: css("#checked"), expected: true } },
    ];
    const result = await executor.batch(scope, actions, options);
    expect(result.status).toBe("completed"); expect(dispatches).toBe(4);
    expect(await page.locator("#order").inputValue()).toBe("订单-中文001");
  });
  test("T02 T03 borrowing release preserves page context cookie storage draft and viewport", async () => {
    await context.addCookies([{ name: "fixture", value: "local-only", url: origin }]);
    await page.evaluate(() => localStorage.setItem("fixture", "stored"));
    const lease = await registry.borrow(scope); expect(lease.page).toBe(page);
    await lease.release(); await lease.release();
    expect(page.isClosed()).toBe(false); expect(page.context()).toBe(context);
    expect(page.viewportSize()).toEqual({ width: 1200, height: 800 });
    expect(await page.locator("#order").inputValue()).toBe("草稿");
    expect(await page.evaluate(() => localStorage.getItem("fixture"))).toBe("stored");
    expect((await context.cookies(origin))[0]?.value).toBe("local-only");
    await page.locator("#search").click(); expect(await page.evaluate(() => (window as any).clicks)).toBe(1);
  });
  test("T04 old service/launch/tab/document scopes cannot act", async () => {
    expect((await executor.execute({ ...scope, serviceGeneration: "old" }, { op: "click", target: role("查询") })).code).toBe("ENVIRONMENT_CHANGED");
    const snap = await executor.snapshot(scope, { query: "查询" }); const ref = snap.elements.find(e => e.name === "查询")!.ref;
    await page.reload();
    expect((await executor.execute(scope, { op: "click", target: { ref } })).code).toBe("STALE_REF");
    expect(await page.evaluate(() => (window as any).clicks)).toBe(0);
    generation = randomUUID(); expect((await executor.execute(scope, { op: "click", target: role("查询") })).code).toBe("ENVIRONMENT_CHANGED");
  });
  test("T05 replacement node cannot inherit a ref by copying attributes and name", async () => {
    const snap = await executor.snapshot(scope, { query: "查询" }); const ref = snap.elements.find(e => e.name === "查询")!.ref;
    await page.locator("#search").evaluate(el => { const replacement = el.cloneNode(true) as HTMLButtonElement; replacement.onclick = () => (window as any).replacements++; el.replaceWith(replacement); });
    let dispatched = 0;
    const result = await executor.execute(scope, { op: "click", target: { ref } }, { beforeDispatch: () => { dispatched++; } });
    expect(result.status).toBe("not_dispatched"); expect(result.code).toBe("STALE_REF"); expect(dispatched).toBe(0);
    expect(await page.evaluate(() => (window as any).replacements)).toBe(0);
  });
  test("T06 changed names, disabled state, readonly and user values refuse old refs", async () => {
    for (const change of ["name", "disabled", "readonly", "value", "secret"] as const) {
      await page.goto(origin);
      const snap = await executor.snapshot(scope);
      const target = snap.elements.find(e => e.name === (change === "secret" ? "密码" : change === "name" || change === "disabled" ? "查询" : "订单编号"))!;
      await page.evaluate(kind => {
        if (kind === "name") document.querySelector("#search")!.textContent = "别的操作";
        if (kind === "disabled") (document.querySelector("#search") as HTMLButtonElement).disabled = true;
        if (kind === "readonly") (document.querySelector("#order") as HTMLInputElement).readOnly = true;
        if (kind === "value") (document.querySelector("#order") as HTMLInputElement).value = "用户新值";
        if (kind === "secret") (document.querySelector("#password") as HTMLInputElement).value = "changed-secret";
      }, change);
      const result = await executor.execute(scope, change === "name" || change === "disabled" ? { op: "click", target: { ref: target.ref } } : { op: "fill", target: { ref: target.ref }, text: "不要覆盖" });
      expect(result.status).toBe("not_dispatched"); expect(result.code).toBe("TARGET_CHANGED");
    }
  });
  test("T06 covered target is rejected before dispatch", async () => {
    const snap = await executor.snapshot(scope, { query: "查询" }); const ref = snap.elements.find(e => e.name === "查询")!.ref;
    await page.evaluate(() => { const cover = document.createElement("div"); cover.style.cssText = "position:fixed;inset:0;background:red;z-index:99999"; document.body.append(cover); });
    expect((await executor.execute(scope, { op: "click", target: { ref } })).code).toBe("TARGET_COVERED");
    expect(await page.evaluate(() => (window as any).clicks)).toBe(0);
  });
  test("T07 cross-origin iframe and open shadow operate, coverage gaps are reported", async () => {
    const snap = await executor.snapshot(scope, { maxElements: 1000, maxChars: 64000 });
    expect(snap.frames.length).toBe(2); expect(snap.coverage.unsupported).toContain("canvas_content");
    expect(snap.coverage.unsupported).toContain("closed_shadow_roots_not_inspectable");
    const framed = snap.elements.find(e => e.name === "框架输入");
    // The iframe may be after a large main-frame page; query makes coverage explicit.
    const found = framed ?? (await executor.snapshot(scope, { query: "框架输入" })).elements[0]!;
    expect((await executor.execute(scope, { op: "fill", target: { ref: found.ref }, text: "跨源填写" })).status).toBe("completed");
    expect(await page.frameLocator("#frame").getByLabel("框架输入").inputValue()).toBe("跨源填写");
    const shadow = (await executor.snapshot(scope, { query: "影子输入" })).elements[0]!;
    expect((await executor.execute(scope, { op: "fill", target: { ref: shadow.ref }, text: "shadow" })).status).toBe("completed");
  });
  test("T04 iframe navigation invalidates previous frame references", async () => {
    const old = (await executor.snapshot(scope, { query: "框架按钮" })).elements[0]!;
    const frame = page.frames().find(f => f !== page.mainFrame())!;
    await frame.goto(origin.replace("127.0.0.1", "localhost") + "/frame?new-document=1");
    let dispatches = 0;
    const result = await executor.execute(scope, { op: "click", target: { ref: old.ref } }, { beforeDispatch: () => { dispatches++; } });
    expect(result).toMatchObject({ status: "not_dispatched", code: "STALE_REF" }); expect(dispatches).toBe(0);
    expect(await frame.evaluate(() => (window as any).pressed)).toBeUndefined();
  });
  test("T06 iframe ancestor overlay prevents dispatch", async () => {
    const old = (await executor.snapshot(scope, { query: "框架按钮" })).elements[0]!;
    await page.locator("#frame").evaluate(el => {
      const rect = el.getBoundingClientRect(), cover = document.createElement("div");
      cover.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;background:red;z-index:99999`;
      document.body.append(cover);
    });
    let dispatches = 0;
    const result = await executor.execute(scope, { op: "click", target: { ref: old.ref } }, { beforeDispatch: () => { dispatches++; } });
    expect(result).toMatchObject({ status: "not_dispatched", code: "TARGET_COVERED" }); expect(dispatches).toBe(0);
  });
  test("T08 pagination reaches trailing elements, duplicates reject, expired cursor rejects", async () => {
    const first = await executor.snapshot(scope, { query: "个", maxElements: 100, maxChars: 64000 });
    expect(first.elements).toHaveLength(100); expect(first.coverage.nextCursor).toBeTruthy();
    const second = await executor.snapshot(scope, { cursor: first.coverage.nextCursor!, maxElements: 100, maxChars: 64000 });
    expect(second.elements[0]!.name).toBe("第100个");
    expect((await executor.snapshot(scope, { query: "第319个" })).elements).toHaveLength(1);
    expect((await executor.execute(scope, { op: "click", target: role("重复") })).code).toBe("TARGET_AMBIGUOUS");
    await page.reload(); await expect(executor.snapshot(scope, { cursor: second.coverage.nextCursor! })).rejects.toMatchObject({ code: "STALE_CURSOR" });
  });
  test("T09 unrelated tab does not retarget a borrowed task and ambiguous default is refused", async () => {
    const other = await context.newPage(); await other.goto(origin + "/other");
    await expect(registry.resolveScope("fixture")).rejects.toMatchObject({ code: "TAB_REQUIRED" });
    expect((await executor.execute(scope, { op: "click", target: role("查询") })).status).toBe("completed");
    expect(await page.evaluate(() => (window as any).clicks)).toBe(1); expect(await other.evaluate(() => (window as any).clicks)).toBe(0);
  });
  test("snapshot references expire and only the newest three observations remain usable", async () => {
    let now = 1000;
    const snapshots = new SnapshotRegistry({ now: () => now, ttlMs: 100 });
    const controlled = new PlaywrightExecutor({ pages: registry, snapshots });
    try {
      const observations = [];
      for (let i = 0; i < 4; i++) observations.push(await controlled.snapshot(scope, { query: "查询" }));
      expect((await controlled.execute(scope, { op: "click", target: { ref: observations[0]!.elements[0]!.ref } })).code).toBe("STALE_REF");
      const lease = await registry.borrow(scope);
      try {
        for (const observation of observations.slice(1)) await snapshots.assertSnapshotCurrent(lease, observation.snapshotId);
        now += 100;
        await expect(snapshots.assertSnapshotCurrent(lease, observations[3]!.snapshotId)).rejects.toMatchObject({ code: "STALE_REF" });
      } finally { await lease.release(); }
      expect((await controlled.execute(scope, { op: "click", target: { ref: observations[3]!.elements[0]!.ref } })).code).toBe("STALE_REF");
      expect(await page.evaluate(() => (window as any).clicks)).toBe(0);
    } finally { controlled.dispose(); }
  });
  test("reconciliation snapshot check revalidates actual nodes and exact page scope", async () => {
    const snapshot = await executor.snapshot(scope, { query: "查询" });
    const lease = await registry.borrow(scope);
    try {
      await executor.snapshots.assertSnapshotCurrent(lease, snapshot.snapshotId);
      const other = await context.newPage(); await other.goto(origin);
      const otherScope = (await registry.listPages("fixture")).find(p => p.scope.tabId !== scope.tabId)!.scope;
      const otherLease = await registry.borrow(otherScope);
      try { await expect(executor.snapshots.assertSnapshotCurrent(otherLease, snapshot.snapshotId)).rejects.toMatchObject({ code: "STALE_REF" }); }
      finally { await otherLease.release(); }
      await page.locator("#search").evaluate(el => el.replaceWith(el.cloneNode(true)));
      await expect(executor.snapshots.assertSnapshotCurrent(lease, snapshot.snapshotId)).rejects.toMatchObject({ code: "STALE_REF" });
    } finally { await lease.release(); }
  });
  test("T11 batch stops on preflight failure with precise completed count", async () => {
    const result = await executor.batch(scope, [{ op: "click", target: role("查询") }, { op: "click", target: role("查询") },
      { op: "click", target: css("#missing") }, { op: "click", target: role("查询") }]);
    expect(result.status).toBe("stopped"); expect(result.completed).toBe(2); expect(result.nextIndex).toBe(2); expect(result.unattempted).toBe(1);
    expect(await page.evaluate(() => (window as any).clicks)).toBe(2);
  });
  test("dispatch admission failure is not dispatched; detached after admission is unknown", async () => {
    let calls = 0;
    const denied = await executor.execute(scope, { op: "click", target: role("查询") }, { beforeDispatch: () => { calls++; throw Object.assign(Error("denied"), { code: "JOURNAL_FAILED" }); } });
    expect(denied).toMatchObject({ status: "not_dispatched", code: "JOURNAL_FAILED" });
    expect(await page.evaluate(() => (window as any).clicks)).toBe(0); expect(calls).toBe(1);
    const mockSnapshots = new SnapshotRegistry();
    const originalResolve = mockSnapshots.resolve.bind(mockSnapshots);
    mockSnapshots.resolve = async (...params) => {
      const result = await originalResolve(...params); const original = result.handle.click.bind(result.handle);
      result.handle.click = async opts => { await original(opts); throw Error("simulated missing response after actual click"); };
      return result;
    };
    const fault = new PlaywrightExecutor({ pages: registry, snapshots: mockSnapshots });
    const result = await fault.batch(scope, [{ op: "click", target: role("查询") }, { op: "click", target: role("查询") }]);
    expect(result.status).toBe("outcome_unknown"); expect(result.completed).toBe(0); expect(result.unattempted).toBe(1);
    expect(await page.evaluate(() => (window as any).clicks)).toBe(1); fault.dispose();
  });
  test("read-only wait/assert never dispatch; cancellation checks before mutation", async () => {
    let calls = 0; const beforeDispatch = () => { calls++; };
    const falseAssert = await executor.execute(scope, { op: "assert", assertion: { kind: "text", target: css("#result"), equals: "wrong" } }, { beforeDispatch });
    expect(falseAssert.assertion?.passed).toBe(false);
    const wait = await executor.execute(scope, { op: "wait_for", assertion: { kind: "value", target: css("#order"), equals: "never" }, timeoutMs: 80 }, { beforeDispatch });
    expect(wait.code).toBe("WAIT_TIMEOUT"); expect(calls).toBe(0);
    const signal = AbortSignal.abort(); expect((await executor.execute(scope, { op: "click", target: role("查询") }, { signal, beforeDispatch })).code).toBe("CANCELLED");
    expect(calls).toBe(0);
  });
  test("wait_for observes a locator that appears asynchronously without retrying an ambiguous target", async () => {
    await page.evaluate(() => { setTimeout(() => { const p = document.createElement("p"); p.id = "async-result"; p.textContent = "异步完成"; document.body.append(p); }, 100); });
    let dispatches = 0;
    const result = await executor.execute(scope, { op: "wait_for", assertion: { kind: "text", target: css("#async-result"), equals: "异步完成" }, timeoutMs: 2000 }, { beforeDispatch: () => { dispatches++; } });
    expect(result).toMatchObject({ status: "completed", dispatched: false, assertion: { passed: true } });
    expect(dispatches).toBe(0);
    expect((await executor.execute(scope, { op: "wait_for", assertion: { kind: "visible", target: role("重复"), expected: true }, timeoutMs: 2000 })).code).toBe("TARGET_AMBIGUOUS");
  });
  test("T17 T29 cancellation waits for in-flight mutation and prevents the next batch step", async () => {
    const cancelled = new AbortController();
    let observeApplied!: () => void, finishInvocation!: () => void, settled = false;
    const applied = new Promise<void>(r => { observeApplied = r; });
    const held = new Promise<void>(r => { finishInvocation = r; });
    const snapshots = new SnapshotRegistry(), resolveElement = snapshots.resolve.bind(snapshots);
    snapshots.resolve = async (...args) => {
      const element = await resolveElement(...args), click = element.handle.click.bind(element.handle);
      element.handle.click = async options => { await click(options); observeApplied(); await held; };
      return element;
    };
    const controlled = new PlaywrightExecutor({ pages: registry, snapshots });
    let task: ReturnType<PlaywrightExecutor["batch"]> | undefined;
    try {
      task = controlled.batch(scope, [{ op: "click", target: role("查询") }, { op: "click", target: role("查询") }], { signal: cancelled.signal });
      void task.finally(() => { settled = true; });
      await applied; cancelled.abort();
      expect(await page.locator("#search").getAttribute("data-clicks")).toBe("1");
      expect(settled).toBe(false);
      finishInvocation();
      const result = await task;
      expect(result).toMatchObject({ status: "stopped", completed: 1, nextIndex: 1 });
      expect(result.actions[1]!.result).toMatchObject({ status: "not_dispatched", code: "CANCELLED" });
      expect(await page.locator("#search").getAttribute("data-clicks")).toBe("1");
    } finally { finishInvocation(); await task; controlled.dispose(); }
  });
  test("cancellation during tab activation is unknown and never sends the actual click", async () => {
    const cancelled = new AbortController(), activate = page.bringToFront.bind(page);
    page.bringToFront = async () => { await activate(); cancelled.abort(); };
    try {
      const result = await executor.execute(scope, { op: "click", target: role("查询") }, { signal: cancelled.signal });
      expect(result).toMatchObject({ status: "outcome_unknown", dispatched: true });
      expect(await page.locator("#search").getAttribute("data-clicks")).toBe("0");
    } finally { page.bringToFront = activate; }
  });
  test("tab activation revalidates the original node before sending a click", async () => {
    const activate = page.bringToFront.bind(page);
    page.bringToFront = async () => { await activate(); await page.locator("#search").evaluate(node => node.replaceWith(node.cloneNode(true))); };
    try {
      const result = await executor.execute(scope, { op: "click", target: role("查询") });
      expect(result).toMatchObject({ status: "outcome_unknown", dispatched: true });
      expect(await page.locator("#search").getAttribute("data-clicks")).toBe("0");
    } finally { page.bringToFront = activate; }
  });
});
