import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const here = dirname(fileURLToPath(import.meta.url)), workspace = resolve(here, "../../.."), runtime = join(here, ".runtime/payload-comparison");
await mkdir(runtime, { recursive: true });
const require = createRequire(join(workspace, "apps/desktop/package.json")), { build } = require("esbuild");
const previousReport = JSON.parse(await readFile(join(here, "evidence/live-adaptation-20261201T144940614Z.json"), "utf8"));
const probe = JSON.parse(await readFile(join(here, "evidence/protocol-diagnostic-adaptation.json"), "utf8"));
const providerRelative = "packages/browser-automation/src/jev/JevDecisionProvider.ts", providerPath = join(workspace, providerRelative);
const current = await readFile(providerPath, "utf8");
const oldText = "Setting a checkbox, radio or switch to the requested state is a next unfinished step toward task.goal.";
const newText = "task.goal asks to check or uncheck a checkbox, select a radio choice, or enable/disable a switch represented on this page. Classify the requested kind of operation; the independent checked/target answers and host guards determine its exact target and state.";
assert.equal(current.split(newText).length, 2, "The only reconstructable edit must occur exactly once");
const previous = current.replace(newText, oldText);
const sha = content => createHash("sha256").update(content).digest("hex");
const report = { generatedAt: new Date().toISOString(), modelCalls: 0, browserActions: 0,
  priorEvidence: "live-adaptation-20261201T144940614Z.json", previousProviderHash: sha(previous), currentProviderHash: sha(current),
  reconstruction: "Replace only applicability.set_checked new string with its recorded previous text; require exact full-source SHA-256 match before comparison", dependencies: [], cases: [] };
assert.equal(sha(previous), previousReport.manifest.sourceHashes[providerRelative], "Reconstructed source must exactly match previously tested provider");
for (const [relative, expected] of Object.entries(previousReport.manifest.sourceHashes)) {
  if (!relative.startsWith("packages/browser-automation/src/rules/") && relative !== "packages/browser-automation/src/jev/JevTransport.ts") continue;
  const actual = sha(await readFile(join(workspace, relative)));
  assert.equal(actual, expected, `Unchanged dependency required: ${relative}`);
  report.dependencies.push({ file: relative, sha256: actual, unchanged: true });
}
async function load(contents, name) {
  const target = join(runtime, `${name}.mjs`);
  await build({ stdin: { contents, resolveDir: dirname(providerPath), sourcefile: providerPath, loader: "ts" }, outfile: target,
    bundle: true, format: "esm", platform: "node", packages: "external", logLevel: "warning" });
  return import(pathToFileURL(target).href);
}
const before = await load(previous, "before"), after = await load(current, "after");
const context = { apiKey: "synthetic-never-sent", configurationRevision: "synthetic", signal: new AbortController().signal,
  deadline: Date.now() + 10000, beforeRequest() { throw Error("No network allowed in payload comparison"); }, rules: probe.payload.state.rules };
const makeInput = kind => {
  const frameId = kind === "iframe" ? "synthetic-child" : "synthetic-main";
  const checkbox = kind === "checkbox";
  return { goal: checkbox ? "勾选同意验收条款。" : kind === "iframe" ? "把 framedRecipient 填入子页面中的框架收件人。" : "把 recipientName 填入收件人姓名。",
    values: checkbox ? {} : kind === "iframe" ? { framedRecipient: { value: "跨源测试员", exposure: "local" } } : { recipientName: { value: "合成测试员", exposure: "local" } },
    history: [], expectedVerified: false,
    snapshot: { pageScope: { serviceGeneration: "service", profileId: "profile", launchGeneration: "launch", tabId: "tab" }, snapshotId: "snapshot", url: "http://127.0.0.1/fixture",
      title: checkbox ? "验收条款" : kind === "iframe" ? "框架收件信息" : "填写收件信息", text: checkbox ? "验收条款 同意验收条款" : kind === "iframe" ? "框架收件人" : "收件人姓名", frames: [],
      elements: [{ ref: "synthetic-target", frameId, role: checkbox ? "checkbox" : "textbox", name: checkbox ? "同意验收条款" : kind === "iframe" ? "框架收件人" : "收件人姓名", tag: "input", type: checkbox ? "checkbox" : "text",
        visible: true, enabled: true, editable: !checkbox, readonly: false, value: checkbox ? "on" : "", ...(checkbox ? { checked: false } : {}) }],
      coverage: { truncated: false, nextCursor: null, unsupported: ["closed_shadow_roots_not_inspectable"], framesFailed: [], returnedElements: 1, totalElements: 1, returnedCharacters: 302, returnedBytes: 326 } } };
};
async function capture(module, input) {
  let payload;
  await new module.JevDecisionProvider({ async request(state, questions) { payload = { state, questions }; return { answers: {} }; } }).decide(input, context);
  assert.ok(payload); return payload;
}
for (const kind of ["fill", "iframe", "checkbox"]) {
  const input = makeInput(kind), a = await capture(before, input), b = await capture(after, input);
  const same = JSON.stringify(a) === JSON.stringify(b);
  const changedQuestions = [...new Set([...Object.keys(a.questions), ...Object.keys(b.questions)])].filter(name => JSON.stringify(a.questions[name]) !== JSON.stringify(b.questions[name]));
  if (kind !== "checkbox") assert.equal(same, true, `${kind} request must be unchanged`);
  else { assert.equal(same, false); assert.deepEqual(changedQuestions, ["can_act_set_checked"]); assert.deepEqual(a.state, b.state); }
  report.cases.push({ kind, identical: same, unchangedState: JSON.stringify(a.state) === JSON.stringify(b.state), changedQuestions,
    beforeHash: sha(JSON.stringify(a)), afterHash: sha(JSON.stringify(b)), beforePayload: a, afterPayload: b });
}
await writeFile(join(here, "evidence/checkbox-payload-reuse.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ result: "PASS", modelCalls: 0, previousProviderHash: report.previousProviderHash, currentProviderHash: report.currentProviderHash,
  cases: report.cases.map(({ kind, identical, changedQuestions }) => ({ kind, identical, changedQuestions })) }));
