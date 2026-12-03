import { afterAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer, type Server } from "node:http";
import { chromium, type Browser } from "playwright-core";
import CDP from "chrome-remote-interface";
import { applyChromiumSearchProvider } from "../src/main/search/chromiumSearch";

const binary = process.env.MULTIZEN_SEARCH_LIVE_CLOAK_BINARY;
const runs = resolve("../../scripts/search-engine-p0/.runtime");
const active = new Set<{ child: ChildProcess; browser: Browser }>();
const fixtures = new Set<Server>();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function open(profile: string) {
  const child = spawn(binary!, [`--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--disable-backgrounding-occluded-windows", "about:blank"], {
    windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SystemRoot|WINDIR|SystemDrive|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|PROGRAMFILES|PATHEXT)$/i.test(key))),
  });
  let stderr = "";
  const endpoint = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(Error("CDP launch timeout")); }, 20000);
    child.stderr!.on("data", data => { stderr += data; const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (match) { clearTimeout(timer); resolve(match[1]!); } });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("exit", code => { clearTimeout(timer); reject(Error(`Owned browser exited ${code}`)); });
  });
  const browser = await chromium.connectOverCDP(endpoint);
  const record = { child, browser }; active.add(record);
  const close = async () => {
    if (browser.isConnected()) { const session = await browser.newBrowserCDPSession(); await session.send("Browser.close").catch(() => {}); }
    if (child.exitCode === null) await Promise.race([new Promise<void>(resolve => child.once("exit", () => resolve())), sleep(5000)]);
    if (child.exitCode === null) child.kill();
    active.delete(record); await sleep(750);
  };
  return { browser, endpoint, close };
}
afterAll(async () => {
  for (const fixture of fixtures) { fixture.closeAllConnections(); await new Promise<void>(resolve => fixture.close(() => resolve())); }
  for (const { child, browser } of active) {
    if (browser.isConnected()) { const session = await browser.newBrowserCDPSession(); await session.send("Browser.close").catch(() => {}); }
    if (child.exitCode === null) child.kill();
  }
});

describe.skipIf(!binary)("owned real CloakBrowser search adapter", () => {
  it("applies search while a user target's first document remains held, preserving other tabs and allowing its original navigation to finish", async () => {
    await mkdir(runs, { recursive: true });
    const data = await mkdtemp(join(runs, "v2-pending-startup-"));
    let release!: () => void, observed!: () => void;
    let responseReleased = false;
    const requested = new Promise<void>(resolve => { observed = resolve; });
    const fixture = createServer((request, response) => {
      if (request.url !== "/held-start") { response.end("owned fixture"); return; }
      release = () => { responseReleased = true; response.setHeader("Content-Type", "text/html"); response.end('<!doctype html><title>Original startup completed</title><p>Owned start page</p>'); };
      observed();
    });
    fixtures.add(fixture); await new Promise<void>(resolve => fixture.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(fixture.address() as { port: number }).port}/held-start`;
    const child = spawn(binary!, [`--user-data-dir=${join(data, "profile")}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--disable-backgrounding-occluded-windows", "--no-proxy-server", "about:blank"], {
      windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SystemRoot|WINDIR|SystemDrive|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|PROGRAMFILES|PATHEXT)$/i.test(key))),
    });
    let control: CDP.Client | undefined;
    let stderr = "";
    try {
      const endpoint = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error("CDP launch timeout")), 20000);
        child.stderr!.on("data", bytes => { stderr += bytes; const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr); if (match) { clearTimeout(timer); resolve(match[1]!); } });
        child.once("error", error => { clearTimeout(timer); reject(error); });
        child.once("exit", code => { clearTimeout(timer); reject(Error(`Owned browser exited ${code}`)); });
      });
      control = await CDP({ target: endpoint, local: true });
      const held = await control.Target.createTarget({ url, background: true });
      await Promise.race([requested, sleep(60000).then(() => { throw Error("Startup fixture was not requested"); })]);
      const original = (await control.Target.getTargets()).targetInfos.find(target => target.targetId === held.targetId && target.url === url);
      expect(original).toBeTruthy();
      const draft = await control.Target.createTarget({ url: 'data:text/html,<title>Other%20draft</title><input id=draft value=keep-me>', background: true });
      const attached = await control.Target.attachToTarget({ targetId: draft.targetId, flatten: true });
      const evaluate = async (sessionId: string, expression: string) => (await control!.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId)).result?.value;
      const deadline = Date.now() + 10000;
      while (await evaluate(attached.sessionId, "document.querySelector('#draft')?.value") !== "keep-me") { expect(Date.now()).toBeLessThan(deadline); await sleep(50); }
      await control.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }, attached.sessionId);
      await control.send("Emulation.setFocusEmulationEnabled", { enabled: false }, attached.sessionId);
      const focus = await evaluate(attached.sessionId, "document.hasFocus()");
      const before = (await control.Target.getTargets()).targetInfos.filter(target => target.type === "page").map(target => target.targetId).sort();
      const started = Date.now();
      const result = await applyChromiumSearchProvider({ cdpEndpoint: endpoint, binaryPath: binary!, engineVersion: "146.0.7680.177", profile: { searchProviderManaged: true, searchProvider: "google" } });
      const elapsedMs = Date.now() - started;
      expect(result).toMatchObject({ state: "applied", actualProvider: "google", adapterVersion: "native-settings-v2" });
      expect(responseReleased).toBe(false);
      expect((await control.Target.getTargets()).targetInfos.filter(target => target.type === "page").map(target => target.targetId).sort()).toEqual(before);
      expect(await evaluate(attached.sessionId, "document.querySelector('#draft').value")).toBe("keep-me");
      expect(await evaluate(attached.sessionId, "document.hasFocus()")).toBe(focus);
      expect(await evaluate(attached.sessionId, "matchMedia('(prefers-reduced-motion: reduce)').matches")).toBe(true);
      release();
      const originalSession = await control.Target.attachToTarget({ targetId: original!.targetId, flatten: true });
      const completedBy = Date.now() + 15000;
      while (await evaluate(originalSession.sessionId, "document.title") !== "Original startup completed") { expect(Date.now()).toBeLessThan(completedBy); await sleep(50); }
      expect(await evaluate(originalSession.sessionId, "location.href")).toBe(url);
      await writeFile(join(data, "report.json"), JSON.stringify({ result: "PASS", application: result, elapsedMs, appliedBeforeResponseReleased: true,
        originalUrlCompleted: true, userTargetsPreserved: true, draftPreserved: true, focusPreserved: true, mediaPreserved: true,
        boundary: "Own real Chromium and permanently held local startup response until search applied. No native address-bar or external results-page claim." }, null, 2));
      console.log(`V2 pending startup evidence: ${data}`);
    } finally {
      if (control) { await control.Browser.close().catch(() => {}); await control.close().catch(() => {}); }
      if (child.exitCode === null) await Promise.race([new Promise<void>(resolve => child.once("exit", () => resolve())), sleep(3000)]);
      if (child.exitCode === null) child.kill();
      await writeFile(join(data, "startup-stderr.log"), stderr);
      fixture.closeAllConnections(); await new Promise<void>(resolve => fixture.close(() => resolve())); fixtures.delete(fixture);
    }
  }, 120000);

  it("sets three providers idempotently without disturbing user tabs or closing the browser", async () => {
    await mkdir(runs, { recursive: true });
    const data = await mkdtemp(join(runs, "p2-adapter-"));
    const profile = join(data, "profile");
    let live = await open(profile);
    const context = live.browser.contexts()[0]!;
    const userPage = context.pages()[0] ?? await context.waitForEvent("page");
    await userPage.goto("data:text/html,<title>Owned%20draft</title><input id=draft value=keep-me>");
    const pageSession = await context.newCDPSession(userPage);
    await pageSession.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await pageSession.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    const focusBefore = await userPage.evaluate(() => document.hasFocus());
    const browserSession = await live.browser.newBrowserCDPSession();
    await browserSession.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });
    const downloads: Array<{ state: string }> = [];
    browserSession.on("Browser.downloadProgress", event => downloads.push({ state: event.state }));
    const fixture = createServer((_request, response) => {
      response.setHeader("Content-Type", "application/octet-stream");
      response.setHeader("Content-Disposition", 'attachment; filename="owned-search-probe.txt"');
      response.end("owned probe");
    });
    fixtures.add(fixture);
    await new Promise<void>(resolve => fixture.listen(0, "127.0.0.1", resolve));
    const address = fixture.address() as { port: number };
    const before = context.pages().map(page => page.url());
    const results = [];
    for (const provider of ["google", "bing", "duckduckgo", "duckduckgo"] as const) {
      const result = await applyChromiumSearchProvider({ cdpEndpoint: live.endpoint, binaryPath: binary!, engineVersion: live.browser.version(), profile: { searchProviderManaged: true, searchProvider: provider } });
      results.push(result);
      expect(result).toMatchObject({ state: "applied", requestedProvider: provider, actualProvider: provider, capability: "configuration-proven" });
      expect(live.browser.isConnected()).toBe(true);
      expect(await userPage.locator("#draft").inputValue()).toBe("keep-me");
      expect(await userPage.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(true);
      expect(await userPage.evaluate(() => document.hasFocus())).toBe(focusBefore);
      expect(context.pages().map(page => page.url())).toEqual(before);
    }
    try {
      await userPage.goto(`http://127.0.0.1:${address.port}/download`, { timeout: 5000 }).catch(() => {});
      await sleep(300);
      expect(downloads.some(event => event.state === "canceled")).toBe(true);
      expect(downloads.some(event => event.state === "completed")).toBe(false);
    } finally { await new Promise<void>(resolve => fixture.close(() => resolve())); fixtures.delete(fixture); }
    await pageSession.detach(); await browserSession.detach();
    let omniboxProbe: unknown;
    if (process.env.MULTIZEN_SEARCH_OMNIBOX_PROBE === "1") {
      const scratch = await context.newPage();
      const navigations: string[] = [];
      scratch.on("request", request => { if (request.isNavigationRequest()) navigations.push(request.url()); });
      await scratch.keyboard.press("Control+l");
      await scratch.keyboard.type("multizen p4 search probe 中文 & +", { delay: 15 });
      await scratch.keyboard.press("Enter");
      await sleep(2500);
      omniboxProbe = { input: "multizen p4 search probe 中文 & +", url: scratch.url(), navigations, method: "Playwright CDP keyboard Control+l, type, Enter; native toolbar acceptance not assumed." };
      await scratch.close();
    }
    const settings = await context.newPage(); await settings.goto("chrome://settings/searchEngines");
    const items = await settings.locator("settings-search-engines-page").evaluate(async el => {
      const proxy = (el as unknown as { browserProxy_: { getSearchEnginesList(): Promise<{ defaults: unknown[]; actives: unknown[]; others: unknown[] }> } }).browserProxy_;
      const list = await proxy.getSearchEnginesList(); return [...list.defaults, ...list.actives, ...list.others] as Array<{ keyword: string; default: boolean; name: string }>;
    });
    // A built-in exact Bing template is intentionally reused instead of duplicated.
    const ownedEntryCount = items.filter(item => item.keyword.startsWith("multizen-")).length;
    expect(ownedEntryCount).toBeLessThanOrEqual(3);
    expect(items.filter(item => item.default)).toHaveLength(1);
    await settings.close(); await live.close();
    live = await open(profile);
    const restored = await applyChromiumSearchProvider({ cdpEndpoint: live.endpoint, binaryPath: binary!, engineVersion: live.browser.version(), profile: { searchProviderManaged: true, searchProvider: "duckduckgo" } });
    expect(restored).toMatchObject({ state: "applied", actualProvider: "duckduckgo" });
    await live.close();
    await writeFile(join(data, "report.json"), JSON.stringify({ results, ownedEntryCount, restart: restored, browserRemainedAlive: true, userDraftPreserved: true, mediaOverridePreserved: true, focusPreserved: true, downloadsRemainDenied: true, omniboxProbe, boundary: "Native configuration adapter only; real omnibox input and external search page acceptance require separate evidence." }, null, 2));
    console.log(`P2 adapter evidence: ${data}`);
  }, 120000);
});
