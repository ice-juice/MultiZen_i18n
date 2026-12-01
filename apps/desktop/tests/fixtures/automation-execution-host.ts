import { app } from "electron";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as tcpServer } from "node:net";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ChromiumBrowserDriver } from "../../src/main/ChromiumBrowserDriver";
import { FirefoxBrowserDriver } from "../../src/main/FirefoxBrowserDriver";
import { EngineRouter } from "../../src/main/engineRouter";
import { AutomationSessionRegistry } from "../../src/main/automation/AutomationSessionRegistry";
import { PlaywrightExecutor } from "@multizen/browser-automation/execution";
import { defaultFingerprint } from "@multizen/profile-manager/fingerprint-probe";
import { camoufoxConfigForProfile } from "../../src/main/firefoxFingerprint";

const config = JSON.parse(await readFile(process.env.MULTIZEN_EXECUTION_PROBE_CONFIG!, "utf8"));
app.setPath("userData", join(config.data, "electron")); app.setPath("sessionData", join(config.data, "session"));
const report: any = { runtime: process.versions, dependencySource: config.dependencySource, startedAt: new Date().toISOString(), checks: [], failures: [], diagnostics: [], modelCalls: 0,
  boundaries: ["Actual product drivers and public borrowing API, synthetic profile catalog and existing verified engine binaries", "Only localhost fixtures; no user profile, credentials, external model or page", "Mutation activates the explicitly scoped task tab; no focus emulation or fingerprint overrides", "Component-level evidence, not DSH/MCP/packaged acceptance or all fingerprint surfaces"] };
const passed = (name: string) => { report.checks.push(name); console.log(`PASS ${name}`); };
const profiles = new Map<string, any>();
const manager: any = { get: (id: string) => profiles.get(id), markOpened: () => {} };
const engines: any = { get: () => ({ ensure: async () => ({ kind: "ready" }), resolveBinaryPath: () => config.cloakBinary }) };
let server: ReturnType<typeof createServer> | undefined;
const surface = () => ({ ua: navigator.userAgent, platform: navigator.platform, language: navigator.language, languages: [...navigator.languages],
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, screen: [screen.width, screen.height], viewport: [innerWidth, innerHeight],
  dpr: devicePixelRatio, hardware: navigator.hardwareConcurrency, webdriver: navigator.webdriver,
  cookie: document.cookie, storage: localStorage.getItem("owner"), draft: (document.querySelector("#order") as HTMLInputElement).value });

app.whenReady().then(async () => {
  const html = await readFile(config.fixture, "utf8");
  server = createServer((req, res) => { res.setHeader("content-type", "text/html; charset=utf-8"); res.end(req.url?.startsWith("/frame") ? '<label>框架输入<input></label><button>框架按钮</button>' : html); });
  await new Promise<void>(r => server!.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as any).port}`;
  const cd = new ChromiumBrowserDriver({ profileManager: manager, engineRegistry: engines, getDefaultEngine: () => "cloakbrowser", extensionStoreRoot: join(config.data, "extensions") });
  const router = new EngineRouter({ profileManager: manager, engineRegistry: engines, getDefaultEngine: () => "cloakbrowser", chromiumDriver: cd });
  const directFirefox = new FirefoxBrowserDriver({ profileManager: manager, browserDataDir: p => join(p.dataDir, "engines/camoufox"), buildFingerprintConfig: camoufoxConfigForProfile });
  for (const engine of ["cloakbrowser", "camoufox"] as const) {
    const id = randomUUID(), dataDir = join(config.data, "profiles", id); await mkdir(dataDir, { recursive: true });
    profiles.set(id, { id, name: `Execution test ${engine}`, tags: [], engine, dataDir, fingerprint: defaultFingerprint(id), startUrl: "about:blank" });
    const driver = engine === "cloakbrowser" ? router : directFirefox;
    const registry = new AutomationSessionRegistry(driver);
    const executor = new PlaywrightExecutor({ pages: registry });
    const resolveElement = executor.snapshots.resolve.bind(executor.snapshots);
    executor.snapshots.resolve = async (...args) => {
      const element = await resolveElement(...args), click = element.handle.click.bind(element.handle);
      element.handle.click = async options => {
        try { return await click(options); }
        catch (error) { report.diagnostics.push({ engine, clickError: String(error), visibility: await element.handle.evaluate(node => node.ownerDocument.visibilityState).catch(() => "unavailable") }); throw error; }
      };
      return element;
    };
    try {
      if (engine === "cloakbrowser") { const probe = tcpServer(); await new Promise<void>((resolve, reject) => { probe.once("error", reject); probe.listen(9222, "127.0.0.1", resolve); }); await new Promise<void>(r => probe.close(() => r())); }
      await driver.launch(id); await driver.navigate(id, origin);
      await driver.evaluateJs(id, "document.cookie='fixture=owner; SameSite=Lax';localStorage.setItem('owner','kept');true");
      const beforeRaw: any = await driver.evaluateJs(id, `JSON.stringify((${surface.toString()})())`);
      const before = JSON.parse(beforeRaw?.result?.value ?? beforeRaw);
      const scope = await registry.resolveScope(id);
      const lease = await registry.borrow(scope);
      const after = await lease.page.evaluate(surface);
      assert.deepEqual(after, before); passed(`${engine}: public borrow preserves measured surfaces, cookie, storage and draft`);
      const legacy: any = await driver.listTabs(id);
      assert.ok(legacy.targetInfos.some((t: any) => t.targetId === scope.tabId)); passed(`${engine}: automation tab ID matches driver tab ID`);
      const snapshot = await executor.snapshot(scope, { query: "订单" }); assert.ok(snapshot.elements.length); passed(`${engine}: new snapshot works without Jev`);
      const batch = await executor.batch(scope, [
        { op: "fill", target: { locator: { kind: "css", value: "#order" } }, text: "真实内核-001" },
        { op: "set_checked", target: { locator: { kind: "css", value: "#checked" } }, checked: true },
        { op: "select_option", target: { locator: { kind: "css", value: "#select" } }, value: "done" },
        { op: "click", target: { locator: { kind: "role", role: "button", name: "查询" } } },
      ]);
      assert.equal(batch.status, "completed"); assert.equal(await lease.page.locator("#search").getAttribute("data-clicks"), "1");
      assert.equal(await lease.page.locator("#result").innerText(), "找到订单"); passed(`${engine}: new executor fill/check/select/click has one effect`);
      await lease.release(); await lease.release();
      assert.equal(driver.isRunning(id), true);
      const value: any = await driver.evaluateJs(id, "document.querySelector('#order').value"); assert.equal(value?.result?.value ?? value, "真实内核-001"); passed(`${engine}: release retains original driver and page`);
      const other = await (await driver.getAutomationContext(id)).context.newPage(); await other.goto(origin + "/other");
      await assert.rejects(registry.resolveScope(id), { code: "TAB_REQUIRED" });
      assert.equal((await executor.execute(scope, { op: "click", target: { locator: { kind: "css", value: "#search" } } })).status, "completed");
      assert.equal(await other.locator("#search").getAttribute("data-clicks"), "0"); passed(`${engine}: unrelated tab does not steal task`);
      await driver.close(id);
      await assert.rejects(registry.borrow(scope)); passed(`${engine}: closed environment invalidates old scope`);
      await driver.launch(id); const newScope = (await registry.listPages(id))[0]!.scope;
      assert.notEqual(newScope.launchGeneration, scope.launchGeneration); await assert.rejects(registry.borrow(scope), { code: "ENVIRONMENT_CHANGED" });
      passed(`${engine}: relaunch changes generation`);
    } catch (error) { report.failures.push({ engine, error: String(error), stack: error instanceof Error ? error.stack : undefined }); }
    finally { executor.dispose(); await driver.close(id).catch((error: unknown) => report.failures.push({ engine, cleanup: String(error) })); }
  }
  await router.closeAll(); await directFirefox.closeAll();
}).catch(error => report.failures.push({ host: String(error) })).finally(async () => {
  await new Promise<void>(r => server ? server.close(() => r()) : r());
  report.finishedAt = new Date().toISOString(); report.result = report.failures.length ? "FAIL" : "PASS";
  await writeFile(join(config.data, "report.json"), JSON.stringify(report, null, 2));
  app.exit(report.failures.length ? 1 : 0);
});
