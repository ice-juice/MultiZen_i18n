import { app } from "electron";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as tcpServer } from "node:net";
import { readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ProfileManager } from "@multizen/profile-manager";
import { ChromiumBrowserDriver } from "../../../apps/desktop/src/main/ChromiumBrowserDriver";
import { EngineRouter } from "../../../apps/desktop/src/main/engineRouter";
import { AutomationHost } from "../../../apps/desktop/src/main/automation/AutomationHost";
import { createAutomationGateway } from "../../../apps/desktop/src/main/automation/AutomationMcpGateway";
import { applyAppProxy, appNetworkSession, closeAppNetwork } from "../../../apps/desktop/src/main/AppNetwork";
import { fixture } from "./pages";

const config = JSON.parse(await readFile(process.env.MULTIZEN_LIVE_INTEGRATION_CONFIG!, "utf8"));
app.setPath("userData", join(config.data, "electron")); app.setPath("sessionData", join(config.data, "session"));
const report: any = { mode: config.mode, modelCallsPerTask: config.modelCallsPerTask ?? 4, requestedCases: config.cases ?? ["search", "fill", "checkbox", "select", "iframe", "preference"], runtime: process.versions, manifest: config.manifest, startedAt: new Date().toISOString(), checks: [], failures: [], diagnostics: [], requests: [], tasks: [], network: {},
  boundaries: ["Current production AutomationHost/Service/Gateway, real ProfileManager and public EngineRouter with isolated profiles", "Real AppNetwork.appFetch is unchanged; its selected Electron Session.fetch is observed, and only fake mode replaces the network response", "All browser pages are localhost fixtures; no existing user profile or program settings are touched", "Live model traffic follows the isolated application's manual proxy; no independent Jev proxy", "Not packaged, HTTP MCP transport, DSH or performance acceptance"] };
let key = "", server: ReturnType<typeof createServer> | undefined, host: AutomationHost | undefined, router: EngineRouter | undefined, profiles: ProfileManager | undefined;
let requestCount = 0, originalFetch: any, networkSession: Electron.Session | undefined, netlogStarted = false, connectionApproved = config.skipHostTest === true;
const endpoint = "https://api.typesafe.ai/v1/systemone", netlogPath = join(config.data, "network-raw.json");
const budget: { count: number } = existsSync(config.budgetPath) ? JSON.parse(readFileSync(config.budgetPath, "utf8")) : { count: 0 };
const budgetLimit = config.budgetLimit ?? 40;
report.budgetGroup = config.budgetGroup ?? "original"; report.budgetLimit = budgetLimit;
const initialRealCount = budget.count;
const pass = (name: string) => { report.checks.push(name); console.log(`PASS ${name}`); };
const safeError = (error: unknown) => { const text = String(error); return key ? text.split(key).join("[REDACTED]") : text; };
const attempt = async (name: string, work: () => Promise<void>) => { try { await work(); pass(name); } catch (error) { report.failures.push({ name, error: safeError(error) }); console.log(`FAIL ${name}`); } };
const css = (value: string) => ({ locator: { kind: "css", value } });

function fakeResponse(body: any) {
  const state = body.state, page = state.page, questions = body.questions;
  const choices: Record<string, string> = {};
  if (page) {
    const title = page.title;
    const availableValues = Object.entries(state.task.values).filter(([name, value]) => typeof value === "string" && state.task.value_availability?.[name]?.available === true);
    if (availableValues.length) choices.value = availableValues[0]![0];
    assert.equal(state.task.expected_verified, false);
    assert.equal(Object.hasOwn(questions.action.criteria, "done"), false);
    const filled = state.task.history.some((a: any) => a.op === "fill");
    choices.action = title === "订单查询" ? filled ? "click" : "fill" : title === "验收条款" ? "set_checked" : title === "订单状态设置" ? "select_option" : title === "报告导出" ? "click" : "fill";
    const preferred = state.rules.blocks[1]?.text.includes("详细报告");
    const target = page.elements.find((e: any) => title === "报告导出" ? e.name === (preferred ? "导出详细报告" : "导出简洁报告")
      : choices.action === "click" ? e.role === "button" : choices.action === "set_checked" ? e.type === "checkbox" : choices.action === "select_option" ? e.tag === "select" : e.editable);
    if (target) choices[`target_${choices.action}`] = target.ref;
    choices.checked = "true";
  }
  return { model: "synthetic-test-double", usage: { input_tokens: 0, output_tokens: 0 }, answers: Object.fromEntries(Object.entries(questions).map(([name, q]: [string, any]) => {
    if (q.type === "noul") return [name, { noul: name === "done" ? 0 : 1 }];
    const choice = choices[name] ?? Object.keys(q.criteria)[0];
    return [name, { choice, probabilities: Object.fromEntries(Object.keys(q.criteria).map(c => [c, c === choice ? 1 : 0])) }];
  })) };
}

async function installNetworkObserver() {
  networkSession = appNetworkSession();
  originalFetch = networkSession.fetch.bind(networkSession);
  report.network.configuredProxy = config.proxy;
  report.network.resolvedProxy = await networkSession.resolveProxy(endpoint);
  assert.match(report.network.resolvedProxy, /127\.0\.0\.1:10808/);
  networkSession.fetch = async (url: any, options: any = {}) => {
    assert.equal(String(url), endpoint, "Unexpected application destination in integration fixture");
    if (config.mode === "live") {
      if (budget.count >= budgetLimit) throw Object.assign(Error("PROBE_GLOBAL_REQUEST_LIMIT"), { code: "PROBE_GLOBAL_REQUEST_LIMIT" });
      budget.count++; writeFileSync(config.budgetPath, JSON.stringify(budget));
    }
    const body = JSON.parse(String(options.body)), row: any = { seq: ++requestCount, realRequest: config.mode === "live", startedAt: new Date().toISOString(), model: body.model,
      questionIds: Object.keys(body.questions), rulesSnapshotId: body.state?.rules?.id, proxyResolution: await networkSession!.resolveProxy(endpoint),
      availableActions: Object.keys(body.questions.action?.criteria ?? {}), expectedVerified: body.state?.task?.expected_verified,
      taskValueAvailability: Object.fromEntries(Object.entries(body.state?.task?.value_availability ?? {}).map(([name, value]: [string, any]) => [name, value?.available === true])) };
    report.requests.push(row); const start = performance.now();
    try {
      const response = config.mode === "fake" ? Response.json(fakeResponse(body)) : await originalFetch(url, options);
      row.status = response.status;
      const json = await response.clone().json().catch(() => ({}));
      row.elapsedMs = Math.round(performance.now() - start);
      row.usage = Object.fromEntries(Object.entries(json.usage ?? {}).filter(([, value]) => typeof value === "number"));
      row.answerShape = Object.fromEntries(Object.entries(json.answers ?? {}).map(([name, answer]: [string, any]) => [name, {
        choice: answer.choice, probability: answer.probabilities?.[answer.choice], noul: answer.noul, candidates: Object.keys(answer.probabilities ?? {}).length,
        targetLabel: name.startsWith("target_") ? body.state?.page?.elements?.find((e: any) => e.ref === answer.choice)?.name : undefined,
      }]));
      return response;
    } catch (error) { row.elapsedMs = Math.round(performance.now() - start); row.error = safeError(error); throw error; }
  };
  networkSession.webRequest.onCompleted({ urls: ["https://api.typesafe.ai/*"] }, details => {
    (report.network.completedRequests ??= []).push({ status: details.statusCode, ip: details.ip, fromCache: details.fromCache });
  });
  if (config.mode === "live") { await networkSession.netLog.startLogging(netlogPath, { captureMode: "default" }); netlogStarted = true; }
}

async function extractNetworkEvidence() {
  if (!netlogStarted || !networkSession) return;
  await networkSession.netLog.stopLogging(); netlogStarted = false;
  try {
    const log = JSON.parse(await readFile(netlogPath, "utf8"));
    const names = Object.fromEntries(Object.entries(log.constants?.logEventTypes ?? {}).map(([name, id]) => [String(id), name]));
    const proof = (log.events ?? []).filter((event: any) => /TCP_CONNECT/.test(String(names[String(event.type)])) && JSON.stringify(event.params ?? {}).includes("127.0.0.1:10808"));
    report.network.proxyTcpEvents = proof.map((event: any) => ({ event: names[String(event.type)], sourceId: event.source?.id, proxy: "127.0.0.1:10808" }));
  } finally { await unlink(netlogPath); }
}

app.whenReady().then(async () => {
  await applyAppProxy({ appProxyMode: "manual", appProxyUrl: config.proxy });
  await installNetworkObserver();
  const probe = tcpServer(); await new Promise<void>((resolve, reject) => { probe.once("error", reject); probe.listen(9222, "127.0.0.1", resolve); }); await new Promise<void>(r => probe.close(() => r()));
  server = createServer((req, res) => { res.setHeader("content-type", "text/html; charset=utf-8"); res.end(fixture(new URL(req.url ?? "/", "http://fixture.test").pathname, (server!.address() as any).port)); });
  await new Promise<void>(r => server!.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as any).port}`;
  profiles = new ProfileManager({ dbPath: join(config.data, "profiles.db"), profilesRoot: join(config.data, "profiles") });
  const engines: any = { get: () => ({ ensure: async () => ({ kind: "ready" }), resolveBinaryPath: () => config.cloakBinary }) };
  const chromium = new ChromiumBrowserDriver({ profileManager: profiles, engineRegistry: engines, getDefaultEngine: () => "cloakbrowser", extensionStoreRoot: join(config.data, "extensions") });
  router = new EngineRouter({ profileManager: profiles, engineRegistry: engines, getDefaultEngine: () => "cloakbrowser", chromiumDriver: chromium });
  host = new AutomationHost({ userDataDir: join(config.data, "host"), profiles, driver: router, track: work => work() });
  const resolveElement = host.executor.snapshots.resolve.bind(host.executor.snapshots);
  host.executor.snapshots.resolve = async (...args) => {
    const element = await resolveElement(...args);
    for (const method of ["click", "fill", "setChecked", "selectOption", "press"] as const) {
      const original = (element.handle[method] as any).bind(element.handle);
      (element.handle as any)[method] = async (...params: any[]) => {
        try { return await original(...params); }
        catch (error) { report.diagnostics.push({ stage: method, error: safeError(error), page: await element.handle.evaluate(node => ({ visibility: node.ownerDocument.visibilityState, focus: node.ownerDocument.hasFocus(), connected: node.isConnected })).catch(() => null) }); throw error; }
      };
    }
    return element;
  };
  const validateElement = host.executor.snapshots.validate.bind(host.executor.snapshots);
  host.executor.snapshots.validate = async (...args) => {
    try { return await validateElement(...args); }
    catch (error) { report.diagnostics.push({ stage: "validate", action: args[1], error: safeError(error) }); throw error; }
  };
  await host.initialize(); const gateway = createAutomationGateway(host);
  const setEnabled = (id: string, enabled: boolean) => host!.profileSet(id, profiles!.getAutomationPolicy(id).revision, enabled);
  const setRules = async (text: string) => { const path = await host!.rules.ensureUserDocument(); await writeFile(path, text); await host!.rules.reload(); };
  const settle = async (id: string, value: any) => {
    const deadline = Date.now() + 75000;
    while (["running", "cancelling"].includes(value.state) && Date.now() < deadline)
      value = await gateway.call("browser_job_status", { profile_id: id, job_id: value.job_id, wait_ms: 10000 });
    assert.ok(!["running", "cancelling"].includes(value.state), "Job did not settle within fixture deadline");
    return value;
  };
  for (const engine of ["cloakbrowser", "camoufox"] as const) {
    if (config.mode === "live" && budget.count >= budgetLimit) { report.failures.push({ name: "global budget", error: `${budgetLimit} requests exhausted before ${engine}; remaining engine not attempted` }); break; }
    const initialFailures = report.failures.length;
    const profile = profiles.create({ name: `Live integration ${engine}`, engine, startUrl: "about:blank" });
    try {
      await router.launch(profile.id); await router.navigate(profile.id, origin + "/ordinary");
      const initial: any = await gateway.call("browser_snapshot", { profile_id: profile.id }); const scope = initial.page_scope;
      const lease = await host.sessions.borrow(await host.service.scope(profile.id, scope.tab_id));
      if (["checkbox-completion", "final-candidate-acceptance"].includes(config.budgetGroup) && engine === "cloakbrowser") {
        const session = await lease.page.context().newCDPSession(lease.page);
        try {
          const window = await session.send("Browser.getWindowForTarget", { targetId: scope.tab_id });
          const visibility = () => ({ visibility: document.visibilityState, hidden: document.hidden, focus: document.hasFocus(), screenX, screenY, width: innerWidth, height: innerHeight });
          const precondition: any = { engine, beforeBounds: window.bounds, before: await lease.page.evaluate(visibility), windowRestoredByFixture: true };
          (report.fixturePreconditions ??= []).push(precondition);
          await session.send("Browser.setWindowBounds", { windowId: window.windowId, bounds: { windowState: "normal" } });
          await lease.page.bringToFront();
          precondition.afterBounds = (await session.send("Browser.getWindowBounds", { windowId: window.windowId })).bounds;
          precondition.after = await lease.page.evaluate(visibility);
          await lease.page.waitForFunction(() => document.visibilityState === "visible", undefined, { polling: 100, timeout: 5000 });
          precondition.documentVisible = true;
        } finally { await session.detach(); }
      }
      await attempt(`${engine}: disabled and missing key preserve ordinary Gateway actions with zero model calls`, async () => {
        await host!.deleteKey(); const before = requestCount;
        const disabled: any = await gateway.call("browser_run", { page_scope: scope, request_id: randomUUID(), goal: "完成普通查询" });
        assert.equal(disabled.state, "needs_host"); assert.equal(disabled.effective_mode, "standard");
        setEnabled(profile.id, true);
        const missing: any = await gateway.call("browser_run", { page_scope: scope, request_id: randomUUID(), goal: "完成普通查询" });
        assert.equal(missing.state, "needs_host"); assert.equal(missing.reason, "JEV_KEY_MISSING");
        const ordinary: any = await gateway.call("browser_batch", { page_scope: scope, request_id: randomUUID(), actions: [
          { op: "fill", target: css("#ordinary"), text: "普通订单-001" }, { op: "click", target: { locator: { kind: "role", role: "button", name: "普通查询" } } },
        ] });
        if (ordinary.state !== "succeeded") report.diagnostics.push({ stage: "ordinary", engine, result: ordinary, value: await lease.page.locator("#ordinary").inputValue(), text: await lease.page.locator("#result").innerText() });
        assert.equal(ordinary.state, "succeeded"); assert.equal(await lease.page.locator("#result").innerText(), "普通模式可用");
        assert.equal(requestCount, before);
      });
      if (report.failures.length !== initialFailures) throw Error("Ordinary integration prerequisite failed; no model access");
      await attempt(`${engine}: invalid ordinary target is rejected with zero dispatch and zero model requests`, async () => {
        const before = requestCount;
        const negative: any = await gateway.call("browser_action", { page_scope: scope, request_id: randomUUID(), action: { op: "click", target: css("#missing-control") } });
        assert.equal(negative.state, "needs_host"); assert.equal(negative.completed_actions.length, 0);
        assert.equal(negative.actions[0].status, "not_dispatched"); assert.equal(negative.actions[0].code, "TARGET_NOT_FOUND");
        assert.equal(await lease.page.locator("#result").innerText(), "普通模式可用"); assert.equal(requestCount, before);
      });
      if (report.failures.length !== initialFailures) throw Error("Negative preflight prerequisite failed; no model access");
      if (!key) {
        if (config.mode === "fake") key = "synthetic-integration-key-not-real";
        else { const text = await readFile(config.credentialFile, "utf8"); const match = /^\s*api_key\s*=\s*(.+?)\s*$/m.exec(text); if (!match) throw Error("CREDENTIAL_FILE_FORMAT"); key = match[1]!.replace(/^['"]|['"]$/g, "").trim(); if (!key) throw Error("CREDENTIAL_FILE_EMPTY"); }
      }
      await host.saveKey(key); setEnabled(profile.id, false);
      await attempt(`${engine}: saved key does not enable a disabled environment`, async () => {
        const before = requestCount; const result: any = await gateway.call("browser_run", { page_scope: scope, request_id: randomUUID(), goal: "完成普通查询" });
        assert.equal(result.state, "needs_host"); assert.equal(result.effective_mode, "standard"); assert.equal(requestCount, before);
      });
      if (report.failures.length !== initialFailures) throw Error("Disabled integration prerequisite failed; no model access");
      if (engine === "cloakbrowser" && !config.skipHostTest) {
        const connection = await host.test();
        report.connectionProbe = connection.credential.lastTest;
        assert.equal(connection.credential.lastTest?.status, "passed", "Connection probe failed; do not start model tasks");
        connectionApproved = true;
        pass("Current Host.test and real AppNetwork request path are usable");
      }
      if (!connectionApproved) throw Error("Connection probe did not pass; no model task attempted");
      setEnabled(profile.id, true); await setRules("");
      const tasks: any[] = [
        { name: "Chinese search", path: "/search", goal: "把 orderNumber 填入订单编号，然后点击搜索订单，完成订单查询。", values: { orderNumber: { value: "集成-订单001", exposure: "local" } }, expected: { type: "text_equals", target: { css: "#result" }, value: "找到订单：集成-订单001" }, check: async () => { assert.equal(await lease.page.locator("#result").innerText(), "找到订单：集成-订单001"); assert.equal(await lease.page.locator("button").getAttribute("data-clicks"), "1"); } },
        { name: "Chinese fill", path: "/fill", goal: "把 recipientName 填入收件人姓名。", values: { recipientName: { value: "集成测试员", exposure: "local" } }, expected: { type: "value_equals", target: { css: "#recipient" }, value_key: "recipientName" }, check: async () => assert.equal(await lease.page.locator("#recipient").inputValue(), "集成测试员") },
        { name: "Explicit checkbox", path: "/checkbox", goal: "勾选同意验收条款。", values: {}, expected: { type: "checked", target: { css: "#accept" }, value: true }, check: async () => assert.equal(await lease.page.locator("#accept").isChecked(), true) },
        { name: "Native select", path: "/select", goal: "把订单状态设为已完成，使用 completedStatus 提供的值。", values: { completedStatus: { value: "done", exposure: "model" } }, expected: { type: "value_equals", target: { css: "#status" }, value: "done" }, check: async () => assert.equal(await lease.page.locator("#status").inputValue(), "done") },
        { name: "Cross-origin iframe", path: "/iframe", goal: "把 framedRecipient 填入子页面中的框架收件人。", values: { framedRecipient: { value: "跨源测试员", exposure: "local" } }, expected: { type: "text_equals", target: { css: "#result" }, value: "框架已填写：跨源测试员" }, check: async () => assert.equal(await lease.page.frameLocator("iframe").getByLabel("框架收件人").inputValue(), "跨源测试员") },
        ...[false, true].map(preferred => ({ name: preferred ? "User preference detailed" : "Factory preference baseline", path: "/preference", preferred,
          goal: "生成一份报告。简洁报告和详细报告都可以满足任务，按用户偏好选择；没有用户偏好则默认简洁报告。", values: {},
          expected: { any: [{ type: "text_equals", target: { css: "#result" }, value: "简洁报告已生成" }, { type: "text_equals", target: { css: "#result" }, value: "详细报告已生成" }] },
          check: async () => assert.equal(await lease.page.locator("#result").innerText(), preferred ? "详细报告已生成" : "简洁报告已生成") })),
      ];
      for (const task of tasks.filter(task => !config.cases || config.cases.includes(task.path.slice(1)))) {
        if (config.mode === "live" && budget.count >= budgetLimit) { report.failures.push({ name: "global budget", error: `${budgetLimit} model requests exhausted; remaining tasks not attempted` }); break; }
        await gateway.legacy("navigate", { profile_id: profile.id, page_scope: scope, url: origin + task.path, request_id: randomUUID() }, async () => { throw Error("Unexpected legacy fallback"); });
        if (task.path === "/iframe") await lease.page.frameLocator("iframe").getByLabel("框架收件人").waitFor();
        if (task.preferred !== undefined) await setRules(task.preferred ? "在生成报告时，优先选择“导出详细报告”。只有任务明确要求简洁报告时才用简洁报告。这个偏好不授权其它操作。" : "");
        const before = requestCount, started = performance.now();
        await attempt(`${engine}: ${task.name}`, async () => {
          const result: any = await settle(profile.id, await gateway.call("browser_run", { page_scope: scope, request_id: randomUUID(), goal: task.goal, values: task.values, expected: task.expected,
            budget: { max_actions: 3, max_seconds: 40, max_model_calls: Math.min(config.modelCallsPerTask ?? 4, config.mode === "live" ? budgetLimit - budget.count : 4) } }));
          const row = { engine, task: task.name, state: result.state, reason: result.reason, elapsedMs: Math.round(performance.now() - started), modelCalls: requestCount - before,
            serviceModelCalls: result.jev_calls, rulesSnapshotId: result.rules_snapshot_id, completedActions: result.completed_actions?.map((a: any) => ({ op: a.op, state: a.state })), independentDomVerified: false };
          report.tasks.push(row); assert.equal(result.state, "succeeded", `Task returned ${result.state}/${result.reason}`); await task.check(); row.independentDomVerified = true;
        });
        if (host.service.status(profile.id).unresolvedActions.length) break;
      }
      await lease.release();
    } catch (error) { report.failures.push({ name: `${engine} integration`, error: safeError(error) }); }
    finally { host.service.cancelProfile(profile.id, "PROBE_FINISHED"); await host.service.drain(); await router.close(profile.id); }
  }
}).catch(error => report.failures.push({ name: "host", error: safeError(error) })).finally(async () => {
  try { host?.beginShutdown(); await host?.drain(); await host?.deleteKey(); await router?.closeAll(); host?.close(); profiles?.close(); await extractNetworkEvidence(); await closeAppNetwork(); }
  catch (error) { report.failures.push({ name: "cleanup", error: safeError(error) }); }
  if (networkSession && originalFetch) networkSession.fetch = originalFetch;
  await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
  report.finishedAt = new Date().toISOString(); report.realRequestCount = budget.count - initialRealCount; report.cumulativeRealRequestCount = budget.count;
  const countAt = (path?: string): number => path && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).count : 0;
  report.requestBudgetTotals = { original: countAt(config.originalBudgetPath), protocolDiagnostic: countAt(config.diagnosticBudgetPath), followupAdaptation: countAt(config.adaptationBudgetPath), checkboxFinal: countAt(config.checkboxBudgetPath), finalCandidateAcceptance: countAt(config.finalAcceptanceBudgetPath) };
  report.requestBudgetTotals.total = Object.values(report.requestBudgetTotals).reduce((sum: number, count) => sum + Number(count), 0);
  report.fakeRequestCount = config.mode === "fake" ? requestCount : 0;
  report.result = report.failures.length ? "FAIL" : "PASS";
  await writeFile(join(config.data, "report.json"), JSON.stringify(report, null, 2));
  app.exit(report.failures.length ? 1 : 0);
});
