import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const here = dirname(fileURLToPath(import.meta.url)), workspace = resolve(here, "../../.."), runtime = join(here, ".runtime/rule-reuse");
await mkdir(runtime, { recursive: true });
const require = createRequire(join(workspace, "apps/desktop/package.json")), { build } = require("esbuild");
const old = JSON.parse(await readFile(join(here, "evidence/live-round1.json"), "utf8"));
const hash = value => createHash("sha256").update(value).digest("hex");
const providerPath = join(workspace, "packages/browser-automation/src/jev/JevDecisionProvider.ts"), rulePath = join(workspace, "packages/browser-automation/src/rules/index.ts");
const target = join(runtime, "modules.mjs");
const contents = "export { JevDecisionProvider } from " + JSON.stringify(providerPath.replaceAll("\\", "/")) + "; export { composeJevRules, normalizeUserRuleBytes } from " + JSON.stringify(rulePath.replaceAll("\\", "/")) + ";";
await build({ stdin: { contents, loader: "ts", resolveDir: workspace }, outfile: target, platform: "node", format: "esm", bundle: true, packages: "external", logLevel: "warning" });
const { JevDecisionProvider, composeJevRules, normalizeUserRuleBytes } = await import(pathToFileURL(target).href);
const report = { generatedAt: new Date().toISOString(), modelCalls: 0, browserActions: 0, previousProviderHash: old.manifest.sourceHashes["packages/browser-automation/src/jev/JevDecisionProvider.ts"],
  currentProviderHash: hash(await readFile(providerPath)), dependencies: [], cases: [],
  conclusion: "Rules composition and stored-rule bytes are reusable when hashes and rule snapshot IDs match. Exact current model-behavior acceptance is not reusable because the question set differs. No paid call was made." };
for (const [path, priorHash] of Object.entries(old.manifest.sourceHashes)) {
  if (!path.startsWith("packages/browser-automation/src/rules/") && !path.endsWith("/JevRuleStore.ts")) continue;
  const currentHash = hash(await readFile(join(workspace, path)));
  report.dependencies.push({ path, priorHash, currentHash, unchanged: priorHash === currentHash });
}
for (const preferred of [false, true]) {
  const text = preferred ? "在生成报告时，优先选择“导出详细报告”。只有任务明确要求简洁报告时才用简洁报告。这个偏好不授权其它操作。" : "";
  const rules = composeJevRules(normalizeUserRuleBytes(new TextEncoder().encode(text)));
  let captured;
  const provider = new JevDecisionProvider({ async request(state, questions) { captured = { state, questions }; return { answers: {} }; } });
  await provider.decide({ goal: "生成一份报告。简洁报告和详细报告都可以满足任务，按用户偏好选择；没有用户偏好则默认简洁报告。", values: {}, expectedVerified: false, history: [],
    snapshot: { pageScope: { serviceGeneration: "service", profileId: "profile", launchGeneration: "launch", tabId: "tab" }, snapshotId: "snapshot", url: "http://127.0.0.1/preference", title: "报告导出", text: "简洁报告和详细报告都可完成生成报告任务；没有用户偏好时默认简洁报告。", frames: [],
      elements: ["导出简洁报告", "导出详细报告"].map((name, i) => ({ ref: "synthetic-" + i, frameId: "main", name, role: "button", tag: "button", type: "", visible: true, enabled: true, editable: false, readonly: false })),
      coverage: { truncated: false, nextCursor: null, unsupported: ["closed_shadow_roots_not_inspectable"], framesFailed: [], returnedElements: 2, totalElements: 2, returnedCharacters: 0, returnedBytes: 0 } },
  }, { apiKey: "synthetic-never-sent", configurationRevision: "synthetic", signal: new AbortController().signal, deadline: Date.now() + 1000,
    beforeRequest() { throw Error("No network permitted"); }, rules });
  const previous = old.requests.filter(r => r.seq === (preferred ? 9 : 8) || r.seq === (preferred ? 17 : 16));
  const currentQuestions = Object.keys(captured.questions);
  report.cases.push({ userPreference: preferred ? "detailed" : "empty", currentRulesSnapshotId: rules.id,
    priorRequests: previous.map(r => ({ seq: r.seq, rulesSnapshotId: r.rulesSnapshotId, questionIds: r.questionIds })),
    sameRulesSnapshot: previous.every(r => r.rulesSnapshotId === rules.id), sameQuestionIds: previous.every(r => JSON.stringify(r.questionIds) === JSON.stringify(currentQuestions)),
    currentQuestionIds: currentQuestions, currentPayload: captured });
}
await writeFile(join(here, "evidence/current-rule-preference-reuse.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ result: "ASSESSMENT_COMPLETE", modelCalls: 0, rulesDependenciesUnchanged: report.dependencies.every(d => d.unchanged), cases: report.cases.map(c => ({ userPreference: c.userPreference, sameRulesSnapshot: c.sameRulesSnapshot, sameQuestionIds: c.sameQuestionIds, currentQuestionIds: c.currentQuestionIds })) }));
