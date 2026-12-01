import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const here = dirname(fileURLToPath(import.meta.url)), workspace = resolve(here, "../../.."), runtime = join(here, ".runtime/final-offline");
await mkdir(runtime, { recursive: true });
const require = createRequire(join(workspace, "apps/desktop/package.json")), { build } = require("esbuild");
const baseline = JSON.parse(await readFile(join(here, "evidence/checkbox-completion-results.json"), "utf8"));
const providerPath = join(workspace, "packages/browser-automation/src/jev/JevDecisionProvider.ts"), rulePath = join(workspace, "packages/browser-automation/src/rules/index.ts");
const sha = value => createHash("sha256").update(value).digest("hex");
const sourceHashes = {};
for (const [path, expected] of Object.entries(baseline.manifest.sourceHashes)) {
  if (path.startsWith("scripts/")) continue;
  const actual = sha(await readFile(join(workspace, path))); assert.equal(actual, expected, "Frozen candidate changed: " + path); sourceHashes[path] = actual;
}
const target = join(runtime, "modules.mjs");
const contents = "export { JevDecisionProvider } from " + JSON.stringify(providerPath.replaceAll("\\", "/")) + "; export { composeJevRules, normalizeUserRuleBytes } from " + JSON.stringify(rulePath.replaceAll("\\", "/")) + ";";
await build({ stdin: { contents, loader: "ts", resolveDir: workspace }, outfile: target, platform: "node", format: "esm", bundle: true, packages: "external", logLevel: "warning" });
const { JevDecisionProvider, composeJevRules, normalizeUserRuleBytes } = await import(pathToFileURL(target).href);
const report = { generatedAt: new Date().toISOString(), modelCalls: 0, browserStarts: 0, sourceHashes, checks: [], boundaries: ["Only a deterministic fake transport; does not prove browser or real-model acceptance", "Four payload cases prepare the eight future engine tasks; production sources must match the passed checkbox/select candidate"] };
for (const kind of ["fill", "iframe", "preference-default", "preference-detailed"]) {
  const preference = kind.startsWith("preference"), detailed = kind.endsWith("detailed"), framed = kind === "iframe";
  const userRule = detailed ? "在生成报告时，优先选择“导出详细报告”。只有任务明确要求简洁报告时才用简洁报告。这个偏好不授权其它操作。" : "";
  const rules = composeJevRules(normalizeUserRuleBytes(new TextEncoder().encode(userRule)));
  const valueKey = framed ? "framedRecipient" : "recipientName", value = framed ? "跨源测试员" : "合成测试员";
  let payload, requests = 0;
  const provider = new JevDecisionProvider({ async request(state, questions) {
    requests++; payload = { state, questions }; assert.equal(state.task.expected_verified, false);
    const action = preference ? "click" : "fill", ref = preference ? detailed ? "detailed" : "brief" : "input";
    return { answers: Object.fromEntries(Object.entries(questions).map(([name, q]) => {
      if (q.type === "noul") return [name, { type: "noul", noul: name === "done" ? 0 : 1 }];
      const keys = Object.keys(q.criteria), choice = name === "action" ? action : name.startsWith("target_") ? ref : name === "value" ? valueKey : keys[0];
      return [name, { type: "choice", choice, probabilities: Object.fromEntries(keys.map(k => [k, k === choice ? 1 : 0])) }];
    })) };
  } });
  const result = await provider.decide({ goal: preference ? "生成一份报告。简洁报告和详细报告都可以满足任务，按用户偏好选择；没有用户偏好则默认简洁报告。" : framed ? "把 framedRecipient 填入子页面中的框架收件人。" : "把 recipientName 填入收件人姓名。",
    values: preference ? {} : { [valueKey]: { value, exposure: "local" } }, expectedVerified: false, history: [],
    snapshot: { pageScope: { serviceGeneration: "service", profileId: "profile", launchGeneration: "launch", tabId: "tab" }, snapshotId: "snapshot", url: "http://127.0.0.1/fixture", title: preference ? "报告导出" : framed ? "框架收件信息" : "填写收件信息", text: preference ? "默认简洁报告" : "收件人姓名", frames: [],
      elements: preference ? ["导出简洁报告", "导出详细报告"].map((name, i) => ({ ref: i ? "detailed" : "brief", frameId: "main", name, role: "button", tag: "button", type: "", visible: true, enabled: true, editable: false, readonly: false }))
        : [{ ref: "input", frameId: framed ? "child" : "main", name: framed ? "框架收件人" : "收件人姓名", role: "textbox", tag: "input", type: "text", visible: true, enabled: true, editable: true, readonly: false, value: "" }],
      coverage: { truncated: false, nextCursor: null, unsupported: ["closed_shadow_roots_not_inspectable"], framesFailed: [], returnedElements: preference ? 2 : 1, totalElements: preference ? 2 : 1, returnedCharacters: 0, returnedBytes: 0 } },
  }, { apiKey: "synthetic-never-sent", configurationRevision: "synthetic", signal: new AbortController().signal, deadline: Date.now() + 1000, beforeRequest() { throw Error("No real request permitted"); }, rules });
  assert.equal(requests, 1); assert.equal(result.kind, "action"); assert.equal(result.action.op, preference ? "click" : "fill");
  assert.equal(result.action.target.ref, preference ? detailed ? "detailed" : "brief" : "input");
  if (!preference) { assert.equal(result.action.text, value); assert.equal(JSON.stringify(payload).includes(value), false); assert.equal(payload.state.task.value_availability[valueKey].available, true); }
  assert.equal(payload.state.rules.blocks[1].text, userRule);
  report.checks.push({ kind, result: "PASS", rulesSnapshotId: rules.id, questionIds: Object.keys(payload.questions), payloadHash: sha(JSON.stringify(payload)) });
}
report.result = "PASS";
await writeFile(join(here, "evidence/final-offline-preflight.json"), JSON.stringify(report, null, 2));
try { await writeFile(join(here, ".runtime/final-candidate-acceptance-budget.json"), JSON.stringify({ count: 0 }), { flag: "wx" }); } catch (error) { if (error.code !== "EEXIST") throw error; }
console.log(JSON.stringify({ result: report.result, checks: report.checks.length, modelCalls: 0, browserStarts: 0 }));
