import { app } from "electron";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as tcpServer } from "node:net";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ProfileManager } from "@multizen/profile-manager";
import { ChromiumBrowserDriver } from "../../../apps/desktop/src/main/ChromiumBrowserDriver";
import { EngineRouter } from "../../../apps/desktop/src/main/engineRouter";
import { AutomationHost } from "../../../apps/desktop/src/main/automation/AutomationHost";
import { createAutomationGateway } from "../../../apps/desktop/src/main/automation/AutomationMcpGateway";
import { applyAppProxy, appNetworkSession, closeAppNetwork } from "../../../apps/desktop/src/main/AppNetwork";

const config = JSON.parse(await readFile(process.env.MULTIZEN_LIVE_INTEGRATION_CONFIG!, "utf8"));
app.setPath("userData", join(config.data, "electron")); app.setPath("sessionData", join(config.data, "session"));
const budget = JSON.parse(readFileSync(config.budgetPath, "utf8")), initialCount = budget.count;
if (config.mode === "live") assert.equal(initialCount, 1, "This one-time handoff run may only consume two requests after the original checkbox probe");
const report: any = { mode: config.mode, startedAt: new Date().toISOString(), manifest: config.manifest, runtime: process.versions,
  checks: [], failures: [], requests: [], flows: [], network: {}, budgetGroup: "checkbox-final", perRunRequestLimit: 2,
  boundaries: [`${config.mode === "live" ? "Real" : "Synthetic transport"} low-confidence Jev handoff followed by ordinary Gateway tools on the same profile/context/page/tab`, "Synthetic isolated profiles and localhost only; unrelated unsaved textarea is in an inactive hidden panel", "No model success claim: Jev checkbox loop must complete zero actions; ordinary takeover independently verifies checked", "Uses remaining checkbox group allowance, no Host.test or extra connection request", "Not HTTP MCP transport, DSH, packaged UI or full T39 acceptance"] };
const endpoint = "https://api.typesafe.ai/v1/systemone", rawLog = join(config.data, "network-raw.json");
let host: AutomationHost | undefined, router: EngineRouter | undefined, profiles: ProfileManager | undefined, server: ReturnType<typeof createServer> | undefined;
let key = "", requests = 0, network: Electron.Session | undefined, originalFetch: any, logging = false;
const pass = (name: string) => { report.checks.push(name); console.log(`PASS ${name}`); };
const errorText = (error: unknown) => key ? String(error).split(key).join("[REDACTED]") : String(error);
const state = () => ({ cookie: document.cookie, localStorage: localStorage.getItem("owner"), sessionStorage: sessionStorage.getItem("owner"), draft: (document.querySelector("#draft") as HTMLTextAreaElement).value, url: location.href });
const fake = (body: any) => ({ answers: Object.fromEntries(Object.entries(body.questions).map(([name, q]: [string, any]) => {
  if (q.type === "noul") return [name, { noul: name.startsWith("can_act_") ? .77 : 0 }];
  const keys = Object.keys(q.criteria), selected = name === "checked" ? "true" : name === "action" ? "set_checked" : keys[0];
  return [name, { choice: selected, probabilities: Object.fromEntries(keys.map(k => [k, k === selected ? 1 : 0])) }];
})), usage: { input_tokens: 0, output_tokens: 0 } });

app.whenReady().then(async () => {
  await applyAppProxy({ appProxyMode: "manual", appProxyUrl: config.proxy });
  network = appNetworkSession(); originalFetch = network.fetch.bind(network);
  report.network.resolvedProxy = await network.resolveProxy(endpoint); assert.match(report.network.resolvedProxy, /127\.0\.0\.1:10808/);
  network.fetch = async (url: any, options: any = {}) => {
    assert.equal(String(url), endpoint);
    if (requests >= 2 || (config.mode === "live" && budget.count >= 9)) throw Error("HANDOFF_REQUEST_LIMIT");
    if (config.mode === "live") { budget.count++; writeFileSync(config.budgetPath, JSON.stringify(budget)); }
    const row: any = { seq: ++requests, startedAt: new Date().toISOString() }, body = JSON.parse(String(options.body)), start = performance.now(); report.requests.push(row);
    const response = config.mode === "fake" ? Response.json(fake(body)) : await originalFetch(url, options);
    const json = await response.clone().json(); row.status = response.status; row.elapsedMs = Math.round(performance.now() - start); row.usage = json.usage;
    row.canActSetChecked = json.answers?.can_act_set_checked?.noul; row.action = json.answers?.action?.choice; row.actionProbability = json.answers?.action?.probabilities?.[row.action];
    return response;
  };
  network.webRequest.onCompleted({ urls: ["https://api.typesafe.ai/*"] }, details => { (report.network.completedRequests ??= []).push({ status: details.statusCode, ip: details.ip, fromCache: details.fromCache }); });
  if (config.mode === "live") { await network.netLog.startLogging(rawLog, { captureMode: "default" }); logging = true; }
  const probe = tcpServer(); await new Promise<void>((done, reject) => { probe.once("error", reject); probe.listen(9222, "127.0.0.1", done); }); await new Promise<void>(done => probe.close(() => done()));
  server = createServer((_req, res) => { res.setHeader("content-type", "text/html; charset=utf-8"); res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>验收条款</title><body><h1>验收条款</h1><label><input id="accept" type="checkbox">同意验收条款</label><section hidden><textarea id="draft">保留的未提交草稿</textarea></section></body></html>'); });
  await new Promise<void>(done => server!.listen(0, "127.0.0.1", done)); const origin = `http://127.0.0.1:${(server.address() as any).port}`;
  profiles = new ProfileManager({ dbPath: join(config.data, "profiles.db"), profilesRoot: join(config.data, "profiles") });
  const engines: any = { get: () => ({ ensure: async () => ({ kind: "ready" }), resolveBinaryPath: () => config.cloakBinary }) };
  const chromium = new ChromiumBrowserDriver({ profileManager: profiles, engineRegistry: engines, getDefaultEngine: () => "cloakbrowser", extensionStoreRoot: join(config.data, "extensions") });
  router = new EngineRouter({ profileManager: profiles, engineRegistry: engines, getDefaultEngine: () => "cloakbrowser", chromiumDriver: chromium });
  host = new AutomationHost({ userDataDir: join(config.data, "host"), profiles, driver: router, track: work => work() }); await host.initialize();
  if (config.mode === "fake") key = "synthetic-not-a-real-key";
  else { const raw = await readFile(config.credentialFile, "utf8"), match = /^\s*api_key\s*=\s*(.+?)\s*$/m.exec(raw); if (!match) throw Error("CREDENTIAL_FORMAT"); key = match[1]!.replace(/^['"]|['"]$/g, "").trim(); }
  await host.saveKey(key); const gateway = createAutomationGateway(host);
  for (const engine of ["cloakbrowser", "camoufox"] as const) {
    const profile = profiles.create({ name: `Handoff ${engine}`, engine, startUrl: "about:blank" });
    const flow: any = { engine, jevCompleted: 0, ordinaryCompleted: false, independentDomVerified: false }; report.flows.push(flow);
    try {
      await router.launch(profile.id); await router.navigate(profile.id, origin);
      host.profileSet(profile.id, profiles.getAutomationPolicy(profile.id).revision, true);
      const first: any = await gateway.call("browser_snapshot", { profile_id: profile.id }); const wireScope = first.page_scope;
      const scope = await host.service.scope(profile.id, wireScope.tab_id), lease = await host.sessions.borrow(scope), originalContext = lease.page.context();
      try {
        await lease.page.evaluate(() => { document.cookie = "handoff=kept; SameSite=Lax"; localStorage.setItem("owner", "kept-local"); sessionStorage.setItem("owner", "kept-session"); });
        const baseline = await lease.page.evaluate(state), callsBefore = requests;
        const jobRequestId = randomUUID();
        let result: any = await gateway.call("browser_run", { page_scope: wireScope, request_id: jobRequestId, goal: "勾选同意验收条款。", values: {},
          expected: { type: "checked", target: { css: "#accept" }, value: true }, budget: { max_actions: 1, max_seconds: 30, max_model_calls: 1 } });
        const deadline = Date.now() + 45000;
        while (["running", "cancelling"].includes(result.state) && Date.now() < deadline)
          result = await gateway.call("browser_job_status", { profile_id: profile.id, job_id: result.job_id, wait_ms: 10000 });
        flow.jevState = result.state; flow.jevReason = result.reason; flow.jevCompleted = result.completed_actions.length; flow.unresolved = result.unresolved_actions.length; flow.jevCalls = requests - callsBefore;
        assert.equal(result.state, "needs_host"); assert.equal(result.reason, "AMBIGUOUS_TARGET"); assert.equal(flow.jevCompleted, 0); assert.equal(flow.unresolved, 0); assert.equal(flow.jevCalls, 1);
        assert.equal(await lease.page.locator("#accept").isChecked(), false); assert.deepEqual(await lease.page.evaluate(state), baseline);
        const fresh: any = await gateway.call("browser_snapshot", { profile_id: profile.id, page_scope: wireScope });
        assert.notEqual(fresh.snapshot_id, first.snapshot_id); assert.deepEqual(fresh.page_scope, wireScope);
        const candidates = fresh.elements.filter((e: any) => e.role === "checkbox" && e.name === "同意验收条款"); assert.equal(candidates.length, 1);
        const actionRequestId = randomUUID(); assert.notEqual(actionRequestId, jobRequestId);
        const action: any = await gateway.call("browser_action", { page_scope: fresh.page_scope, request_id: actionRequestId,
          action: { op: "set_checked", target: { ref: candidates[0].ref, snapshot_id: fresh.snapshot_id }, checked: true } });
        assert.equal(action.state, "succeeded"); assert.equal(action.completed_actions.length, 1); assert.equal(action.unresolved_actions.length, 0);
        assert.equal(await lease.page.locator("#accept").isChecked(), true); assert.deepEqual(await lease.page.evaluate(state), baseline);
        const again = await host.sessions.borrow(scope);
        try { assert.equal(again.page, lease.page); assert.equal(again.page.context(), originalContext); } finally { await again.release(); }
        const tabs: any = await gateway.legacy("list_tabs", { profile_id: profile.id }, async () => { throw Error("Fallback forbidden"); });
        assert.equal(tabs.targetInfos.length, 1); assert.equal(tabs.targetInfos[0].targetId, wireScope.tab_id);
        await gateway.call("browser_snapshot", { profile_id: profile.id, page_scope: wireScope });
        assert.equal(requests - callsBefore, 1);
        flow.ordinaryCompleted = true; flow.independentDomVerified = true; flow.preserved = { sameProfile: true, sameContext: true, samePage: true, sameTab: true, cookie: true, localStorage: true, sessionStorage: true, inactiveDraft: true };
        flow.finalJevCalls = requests - callsBefore;
        pass(`${engine}: ${config.mode === "live" ? "real" : "synthetic"} low-confidence handoff then ordinary fresh-ref takeover preserves the session`);
      } finally { await lease.release(); }
    } catch (error) { flow.error = errorText(error); report.failures.push({ engine, error: flow.error }); }
    finally { host.service.cancelProfile(profile.id, "PROBE_FINISHED"); await host.service.drain(); await router.close(profile.id); }
  }
}).catch(error => report.failures.push({ name: "host", error: errorText(error) })).finally(async () => {
  try {
    host?.beginShutdown(); await host?.drain(); await host?.deleteKey(); await router?.closeAll(); host?.close(); profiles?.close();
    if (logging && network) {
      await network.netLog.stopLogging(); logging = false;
      const log = JSON.parse(await readFile(rawLog, "utf8")), names = Object.fromEntries(Object.entries(log.constants?.logEventTypes ?? {}).map(([name, id]) => [String(id), name]));
      report.network.proxyTcpEvents = (log.events ?? []).filter((e: any) => /TCP_CONNECT/.test(String(names[String(e.type)])) && JSON.stringify(e.params ?? {}).includes("127.0.0.1:10808"))
        .map((e: any) => ({ event: names[String(e.type)], sourceId: e.source?.id, proxy: "127.0.0.1:10808" })); await unlink(rawLog);
    }
    if (network && originalFetch) network.fetch = originalFetch;
    await closeAppNetwork();
  } catch (error) { report.failures.push({ name: "cleanup", error: errorText(error) }); }
  await new Promise<void>(done => server ? server.close(() => done()) : done());
  report.finishedAt = new Date().toISOString(); report.realRequestCount = config.mode === "live" ? requests : 0; report.fakeRequestCount = config.mode === "fake" ? requests : 0;
  report.checkboxGroupCount = budget.count; report.totalRequestCount = 40 + 2 + 8 + budget.count;
  report.summary = { jevInternalCompleted: report.flows.reduce((sum: number, flow: any) => sum + flow.jevCompleted, 0), ordinaryTakeovers: report.flows.filter((f: any) => f.ordinaryCompleted && f.independentDomVerified).length, engines: report.flows.length };
  report.result = report.failures.length ? "FAIL" : "PASS";
  const text = JSON.stringify(report, null, 2); assert.ok(!key || !text.includes(key)); await writeFile(join(config.data, "report.json"), text);
  app.exit(report.failures.length ? 1 : 0);
});
