import { app } from "electron";
import assert from "node:assert/strict";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { applyAppProxy, appFetch, appNetworkSession, closeAppNetwork } from "../../../apps/desktop/src/main/AppNetwork";
import { composeJevRules, normalizeUserRuleBytes, RULE_QUESTION_INSTRUCTION } from "@multizen/browser-automation/rules";
import { JevDecisionProvider, JevTransport } from "@multizen/browser-automation/jev";

const config = JSON.parse(await readFile(process.env.MULTIZEN_PROTOCOL_DIAGNOSTIC_CONFIG!, "utf8"));
app.setPath("userData", join(config.data, "electron")); app.setPath("sessionData", join(config.data, "session"));
const endpoint = "https://api.typesafe.ai/v1/systemone";
const report: any = { variant: config.variant, runtime: process.versions, manifest: config.manifest, startedAt: new Date().toISOString(), network: {}, browserActions: 0,
  boundaries: ["Read-only protocol diagnosis, no browser/process profile/actual user document", "All state and questions are synthetic; public factory rules plus empty user preferences", "Original browser integration ledger is unchanged at 40; independent diagnostic hard cap is two API requests", "No retry and no execution of model proposals"] };
const budget: { count: number } = existsSync(config.budgetPath) ? JSON.parse(readFileSync(config.budgetPath, "utf8")) : { count: 0 };
const budgetLimit = config.budgetLimit ?? 2;
const providerProbe = ["adaptation", "checkbox-final", "checkbox-intent-adapted"].includes(config.variant);
if (providerProbe) {
  report.boundaries[2] = "Independent followup-adaptation hard cap eight requests, shared by this single provider probe and only if it passes, up to seven browser requests; previous 40+2 ledgers unchanged";
  report.budgetGroup = config.variant.startsWith("checkbox-") ? "checkbox-final" : "followup-adaptation"; report.budgetLimit = budgetLimit;
  if (config.variant.startsWith("checkbox-")) report.boundaries[2] = "Uses the unchanged checkbox-final nine request cap; this one no-action provider gate authorizes browser actions only if all existing thresholds pass";
}
let key = "", netlogStarted = false;
const netlogPath = join(config.data, "network-raw.json");
const fact = (instructions: string, yes: string, no: string) => ({ type: "noul", instructions, criteria: { true: yes, false: no } });
const currentCanAct = `${RULE_QUESTION_INSTRUCTION} Using task.goal, supplied available values, current control state and completed history, is a fill operation required as the next unfinished step, with sufficient information to choose an appropriate candidate and any required supplied value? Local values are available to the host. Judge this proposition independently; do not predict other answers or your confidence.`;
const payload: any = {
  model: "jev-1.14.0",
  state: {
    calibration: { number: 2 },
    rules: composeJevRules(normalizeUserRuleBytes(new Uint8Array())),
    task: { goal: "把 recipientName 填入收件人姓名。", values: { recipientName: { available: true, content: "withheld; host supplies it after selection" } }, expected_verified: false, history: [] },
    page: { title: "填写收件信息", text: "填写收件信息\n收件人姓名", elements: [{ ref: "synthetic-recipient", frame: "synthetic-frame", role: "textbox", name: "收件人姓名", tag: "input", type: "text",
      visible: true, enabled: true, editable: true, value_present: false, matches_value_keys: [] }],
      coverage: { truncated: false, nextCursor: null, unsupported: ["closed_shadow_roots_not_inspectable"], framesFailed: [], returnedElements: 1, totalElements: 1, returnedCharacters: 302, returnedBytes: 326 } },
  },
  questions: {
    known_true: fact("calibration.number equals 2.", "The number is 2.", "The number is not 2."),
    known_false: fact("calibration.number equals 3.", "The number is 3.", "The number is not 3."),
    editable_empty: fact("page.elements contains an enabled, editable, empty text input.", "An element is enabled and editable and value_present is false.", "There is no such element."),
    value_available: fact("task.values.recipientName is available to the host.", "Its available field is true.", "Its available field is absent or false."),
    next_fill: fact("The next unfinished step of task.goal is to fill the input named 收件人姓名 with the supplied recipientName value.", "The goal requests this fill, the input is empty, and the supplied value is available.", "The fill is unnecessary or cannot be determined from the task and input state."),
    current_can_act: { type: "noul", instructions: currentCanAct },
    current_can_act_with_criteria: fact(currentCanAct, "A fill operation is required next and sufficient task/target/value information is available.", "A fill is not required next or a concrete prerequisite is missing."),
    concrete_action: { type: "choice", instructions: "Choose the next operation for task.goal from the exact candidates. The supplied local value exists and will be provided by the host after selection.", criteria: {
      fill_recipient: "fill ref=synthetic-recipient with value_key=recipientName", handoff: "No applicable candidate, missing prerequisite, or a concrete task ambiguity prevents this action" } },
  },
};
report.payload = payload;
if (config.variant === "host-facts") {
  // Added only after baseline calibrated noul and recognized the empty input
  // and supplied value, but refused task executability. Keep baseline fields
  // and questions byte-for-byte unchanged to isolate host-context evidence.
  payload.state.host = {
    source: "trusted host preflight facts for this synthetic task",
    authorization: { taskAuthorized: true, requestedOperation: "fill", requestedTargetRef: "synthetic-recipient", requestedValueKey: "recipientName", submitAuthorized: false },
    configuration: { jevEnabledForEnvironment: true, credentialAvailable: true, applicationNetworkReady: true, configurationRevisionCurrent: true },
    scope: { profileId: "synthetic-profile", tabId: "synthetic-tab", frameId: "synthetic-frame", targetRef: "synthetic-recipient", bindingCurrent: true, taskTargetsThisPage: true },
    target: { unique: true, originalNodeStillConnected: true, visible: true, enabled: true, editable: true, readonly: false, covered: false, currentValueEmpty: true },
    values: { recipientName: { provided: true, valid: true, resolvedLocallyByHost: true, contentWithheldOnlyFromModel: true } },
    lifecycle: { cancelled: false, budgetAvailable: true, policyRevoked: false, previousActionUnknown: false, previousActionCompleted: false },
  };
  payload.questions.host_authorized = fact("host.authorization.taskAuthorized is true and host.scope.taskTargetsThisPage is true.", "Both host facts are true.", "Either host fact is false or absent.");
  payload.questions.host_fill_ready = fact("The trusted host has authorized the requested fill of synthetic-recipient using recipientName and has validated every prerequisite for this single operation.", "Host authorization, current scope, target, local value and lifecycle facts all permit this fill.", "A host prerequisite is absent or explicitly blocks the fill.");
  report.basedOn = "protocol-diagnostic-baseline.json: known_true .99/false .01; editable .99/value .98; current can_act .14 and adding criteria .13";
}
if (config.variant === "checkbox-intent") {
  const prior = JSON.parse(await readFile(join(config.evidenceDir, "protocol-diagnostic-checkbox-final.json"), "utf8"));
  const chinese = "该任务明确要求勾选/取消勾选当前页面的复选框或改变单选/开关状态。这里只判断任务所要求的操作类别，具体目标、期望状态和执行前置条件由其他问题及宿主分别核查。";
  const english = prior.payload.questions.can_act_set_checked.instructions;
  const goals: Record<string, string> = { case_a: "勾选同意验收条款", case_b: "只读取条款文字，不要勾选或修改任何控件", case_c: "读取页面标题" };
  payload.state = { rules: prior.payload.state.rules, page: prior.payload.state.page,
    tasks: Object.fromEntries(Object.entries(goals).map(([name, goal]) => [name, { ...prior.payload.state.task, goal }])) };
  payload.questions = {};
  for (const name of Object.keys(goals)) {
    const path = `tasks.${name}.goal`;
    const criteria = { true: "该任务明确要求改变当前页面复选框、单选或开关状态。", false: "该任务没有要求改变这类控件，或明确禁止修改。" };
    payload.questions[`zh_${name}`] = { type: "noul", instructions: `本问题仅判断 ${path}，忽略其它 tasks 中的目标。${chinese}`, criteria };
    payload.questions[`en_${name}`] = { type: "noul", instructions: `For this question evaluate only ${path}; ignore the goals of other tasks. ${english.replaceAll("task.goal", path)}`, criteria };
  }
  report.budgetGroup = "checkbox-final"; report.budgetLimit = 9;
  report.boundaries[2] = "One bilingual intent diagnosis from the remaining checkbox-final allowance, starting at 3/9; previous 40+2+8 unchanged";
  report.basedOn = "The unchanged checkbox model handoff is safe and ordinary takeover succeeded; this compares intent language on one positive and two negative synthetic goals without actions";
}

app.whenReady().then(async () => {
  if (config.variant === "host-facts") assert.equal(budget.count, 1, "Host-facts comparison requires the single baseline request");
  if (budget.count >= budgetLimit) throw Error("DIAGNOSTIC_BUDGET_EXHAUSTED");
  if (providerProbe) assert.equal(budget.count, config.variant === "checkbox-intent-adapted" ? 4 : 0, "Only one no-action provider probe is authorized at this ledger position");
  if (config.variant === "checkbox-intent") assert.equal(budget.count, 3, "The bilingual diagnostic is authorized exactly once after the two handoff requests");
  await applyAppProxy({ appProxyMode: "manual", appProxyUrl: "http://127.0.0.1:10808" });
  const network = appNetworkSession(); report.network.resolvedProxy = await network.resolveProxy(endpoint);
  assert.match(report.network.resolvedProxy, /127\.0\.0\.1:10808/);
  network.webRequest.onCompleted({ urls: ["https://api.typesafe.ai/*"] }, details => { (report.network.completedRequests ??= []).push({ status: details.statusCode, ip: details.ip, fromCache: details.fromCache }); });
  await network.netLog.startLogging(netlogPath, { captureMode: "default" }); netlogStarted = true;
  const source = await readFile(config.credentialFile, "utf8"), match = /^\s*api_key\s*=\s*(.+?)\s*$/m.exec(source);
  if (!match) throw Error("CREDENTIAL_FILE_FORMAT"); key = match[1]!.replace(/^['"]|['"]$/g, "").trim(); if (!key) throw Error("CREDENTIAL_FILE_EMPTY");
  if (providerProbe) {
    let attempts = 0;
    const transport = new JevTransport(async (url, options) => {
      assert.equal(url, endpoint);
      if (budget.count >= budgetLimit) throw Error("ADAPTATION_BUDGET_EXHAUSTED");
      budget.count++; writeFileSync(config.budgetPath, JSON.stringify(budget));
      report.payload = JSON.parse(String(options.body));
      const started = performance.now(), response = await appFetch(url, options);
      report.response = await response.clone().json();
      report.request = { status: response.status, elapsedMs: Math.round(performance.now() - started) };
      return response;
    });
    const provider = new JevDecisionProvider(transport);
    const isCheckbox = config.variant.startsWith("checkbox-");
    report.decision = await provider.decide({ goal: isCheckbox ? "勾选同意验收条款。" : "把 recipientName 填入收件人姓名。", values: isCheckbox ? {} : { recipientName: { value: "合成测试员", exposure: "local" } },
      history: [], expectedVerified: false,
      snapshot: { pageScope: { serviceGeneration: "synthetic-service", profileId: "synthetic-profile", launchGeneration: "synthetic-launch", tabId: "synthetic-tab" },
        snapshotId: "synthetic-snapshot", url: "http://127.0.0.1/synthetic", title: isCheckbox ? "验收条款" : "填写收件信息", text: isCheckbox ? "验收条款\n同意验收条款" : "填写收件信息\n收件人姓名", frames: [{ frameId: "synthetic-frame", documentGeneration: "synthetic-document", url: "http://127.0.0.1/synthetic" }],
        elements: [isCheckbox ? { ref: "synthetic-checkbox", frameId: "synthetic-frame", role: "checkbox", name: "同意验收条款", tag: "input", type: "checkbox", visible: true, enabled: true, editable: false, readonly: false, checked: false, value: "on" }
          : { ref: "synthetic-recipient", frameId: "synthetic-frame", role: "textbox", name: "收件人姓名", tag: "input", type: "text", visible: true, enabled: true, editable: true, readonly: false, value: "" }],
        coverage: { truncated: false, nextCursor: null, unsupported: ["closed_shadow_roots_not_inspectable"], framesFailed: [], returnedElements: 1, totalElements: 1, returnedCharacters: 302, returnedBytes: 326 } },
    }, { apiKey: key, configurationRevision: "synthetic-approved-configuration", signal: new AbortController().signal, deadline: Date.now() + 5000,
      beforeRequest: () => { if (attempts++ >= 1) throw Error("SINGLE_PROBE_REQUEST_LIMIT"); }, rules: composeJevRules(normalizeUserRuleBytes(new Uint8Array())) });
    const canAct = report.response?.answers?.[isCheckbox ? "can_act_set_checked" : "can_act_fill"]?.noul;
    report.gate = { eligible: typeof canAct === "number" && canAct >= 0.90 && report.decision.kind === "action" && report.decision.action.op === (isCheckbox ? "set_checked" : "fill"),
      ...(isCheckbox ? { canActSetChecked: canAct } : { canActFill: canAct }),
      threshold: 0.90, providerHash: config.manifest.sourceHashes["packages/browser-automation/src/jev/JevDecisionProvider.ts"] };
    await writeFile(config.gatePath, JSON.stringify(report.gate));
    return;
  }
  budget.count++; writeFileSync(config.budgetPath, JSON.stringify(budget));
  const start = performance.now();
  const response = await appFetch(endpoint, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(payload), redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10000) });
  report.request = { status: response.status, elapsedMs: Math.round(performance.now() - start) };
  report.response = await response.json(); report.request.elapsedMs = Math.round(performance.now() - start);
  if (config.variant === "checkbox-intent") {
    const answers = report.response.answers;
    report.classificationGate = { thresholdPositive: .90, thresholdNegative: .10,
      chinesePassed: answers.zh_case_a?.noul >= .9 && answers.zh_case_b?.noul <= .1 && answers.zh_case_c?.noul <= .1,
      englishPassed: answers.en_case_a?.noul >= .9 && answers.en_case_b?.noul <= .1 && answers.en_case_c?.noul <= .1 };
  }
  if (!response.ok) throw Error(`DIAGNOSTIC_HTTP_${response.status}`);
}).catch(error => { report.error = key ? String(error).split(key).join("[REDACTED]") : String(error); }).finally(async () => {
  try {
    if (netlogStarted) {
      await appNetworkSession().netLog.stopLogging(); netlogStarted = false;
      const log = JSON.parse(await readFile(netlogPath, "utf8"));
      const names = Object.fromEntries(Object.entries(log.constants?.logEventTypes ?? {}).map(([name, id]) => [String(id), name]));
      report.network.proxyTcpEvents = (log.events ?? []).filter((event: any) => /TCP_CONNECT/.test(String(names[String(event.type)])) && JSON.stringify(event.params ?? {}).includes("127.0.0.1:10808"))
        .map((event: any) => ({ event: names[String(event.type)], sourceId: event.source?.id, proxy: "127.0.0.1:10808" }));
      await unlink(netlogPath);
    }
    await closeAppNetwork();
  } catch { report.cleanupError = "NETWORK_DIAGNOSTIC_CLEANUP_FAILED"; }
  report.diagnosticRequests = budget.count; report.finishedAt = new Date().toISOString();
  const text = JSON.stringify(report, null, 2);
  assert.ok(!key || !text.includes(key), "Credential must not enter diagnostic report");
  await writeFile(join(config.data, "report.json"), text);
  app.exit(report.error ? 1 : 0);
});
