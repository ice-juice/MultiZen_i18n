import { createRequire } from "node:module";
import { readFile, mkdir, writeFile, access, symlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, resolve, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
const here = dirname(fileURLToPath(import.meta.url)), workspace = resolve(here, "../../.."), desktop = join(workspace, "apps/desktop");
const arg = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const mode = arg("--mode") ?? "fake";
if (!["fake", "live"].includes(mode)) throw Error("--mode must be fake or live");
const cases = arg("--cases")?.split(",");
if (cases?.some(name => !["search", "fill", "checkbox", "select", "iframe", "preference"].includes(name))) throw Error("Unknown --cases value");
const modelCallsPerTask = Number(arg("--model-calls-per-task") ?? 4);
if (!Number.isInteger(modelCallsPerTask) || modelCallsPerTask < 1 || modelCallsPerTask > 4) throw Error("--model-calls-per-task must be 1..4");
const budgetGroup = arg("--budget-group") ?? "original";
if (!["original", "followup-adaptation", "checkbox-handoff", "checkbox-completion", "final-candidate-acceptance"].includes(budgetGroup)) throw Error("Unknown budget group");
const handoff = budgetGroup === "checkbox-handoff";
const completion = budgetGroup === "checkbox-completion";
const finalAcceptance = budgetGroup === "final-candidate-acceptance";
if (completion && (cases?.join(",") !== "checkbox,select" || modelCallsPerTask !== 1)) throw Error("Checkbox completion requires cases checkbox,select and one call per task");
if (finalAcceptance && (cases?.join(",") !== "fill,iframe,preference" || modelCallsPerTask !== 1)) throw Error("Final acceptance requires only fill,iframe,preference and one call per task");
const cloakBinary = arg("--cloak-binary"), camoufoxRoot = arg("--camoufox-root"), credentialFile = arg("--credential-file");
if (!cloakBinary || !camoufoxRoot || (mode === "live" && !credentialFile)) throw Error("Pass existing --cloak-binary, --camoufox-root and live --credential-file");
const dependencyDesktop = arg("--dependency-root") ? resolve(arg("--dependency-root"), "apps/desktop") : desktop;
const require = createRequire(join(dependencyDesktop, "package.json")), { build } = require("esbuild");
const contractRequire = createRequire(join(workspace, "packages/mcp-server/package.json"));
const runtime = join(here, ".runtime"); await mkdir(runtime, { recursive: true }); await writeFile(join(runtime, ".gitignore"), "*\n");
const data = join(runtime, `${mode}-${Date.now()}`); await mkdir(data, { recursive: true });
await symlink(join(dependencyDesktop, "node_modules"), join(data, "node_modules"), "junction");
const sourceHashes = {}, entry = join(data, "host.mjs");
await build({ entryPoints: [join(here, handoff ? "handoff-host.ts" : "host.ts")], outfile: entry, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "warning",
  alias: { "@multizen/browser-automation/execution": join(workspace, "packages/browser-automation/src/execution/index.ts"),
    "@multizen/browser-automation/jev": join(workspace, "packages/browser-automation/src/jev/index.ts"),
    "@multizen/browser-automation/rules": join(workspace, "packages/browser-automation/src/rules/index.ts"),
    "@multizen/types": join(workspace, "packages/types/src/index.ts"), "@multizen/cdp-driver": join(workspace, "packages/cdp-driver/src/index.ts"),
    "@multizen/profile-manager": join(workspace, "packages/profile-manager/src/index.ts"),
    "@multizen/settings-store": join(workspace, "packages/settings-store/src/index.ts"),
    "@multizen/mcp-server/automation": join(workspace, "packages/mcp-server/src/automation.ts"),
    "zod/v3": contractRequire.resolve("zod/v3"), "zod": contractRequire.resolve("zod"), "zod-to-json-schema": contractRequire.resolve("zod-to-json-schema") },
  plugins: [{ name: "hash-exact-loaded-sources", setup(builder) { builder.onLoad({ filter: /\.tsx?$/ }, async ({ path }) => {
    const contents = await readFile(path, "utf8"); sourceHashes[relative(workspace, path).replaceAll("\\", "/")] = createHash("sha256").update(contents).digest("hex");
    return { contents, loader: path.endsWith(".tsx") ? "tsx" : "ts" };
  }); } }] });
const versions = Object.fromEntries(await Promise.all(["playwright-core", "camoufox-js", "electron", "better-sqlite3"].map(async name => [name, JSON.parse(await readFile(join(dependencyDesktop, "node_modules", name, "package.json"), "utf8")).version])));
versions.zod = contractRequire("zod/package.json").version;
versions["zod-to-json-schema"] = JSON.parse(await readFile(join(workspace, "packages/mcp-server/node_modules/zod-to-json-schema/package.json"), "utf8")).version;
const manifest = { builtAt: new Date().toISOString(), sourceHashes, versions, dependencySource: arg("--dependency-root") ? "external-readonly-runtime" : "workspace-runtime" };
await writeFile(join(data, "manifest.json"), JSON.stringify(manifest, null, 2));
if (mode === "live" && budgetGroup === "followup-adaptation") {
  const gate = JSON.parse(await readFile(join(runtime, "followup-adaptation-gate.json"), "utf8"));
  if (!gate.eligible || gate.canActFill < .9 || gate.providerHash !== sourceHashes["packages/browser-automation/src/jev/JevDecisionProvider.ts"])
    throw Error("ADAPTATION_PROBE_GATE_NOT_SATISFIED_FOR_CURRENT_PROVIDER");
}
if (mode === "live" && completion) {
  const gate = JSON.parse(await readFile(join(runtime, "checkbox-intent-adapted-gate.json"), "utf8"));
  const budget = JSON.parse(await readFile(join(runtime, "checkbox-final-budget.json"), "utf8"));
  if (budget.count !== 5 || !gate.eligible || gate.canActSetChecked < .9 || gate.providerHash !== sourceHashes["packages/browser-automation/src/jev/JevDecisionProvider.ts"])
    throw Error("CHECKBOX_COMPLETION_GATE_NOT_SATISFIED_FOR_CURRENT_PROVIDER");
}
if (finalAcceptance) {
  const candidate = JSON.parse(await readFile(join(here, "evidence/checkbox-completion-results.json"), "utf8"));
  if (candidate.result !== "PASS") throw Error("FINAL_CANDIDATE_BASELINE_NOT_PASSED");
  for (const [path, expected] of Object.entries(candidate.manifest.sourceHashes)) {
    if (path.startsWith("scripts/")) continue;
    if (sourceHashes[path] !== expected) throw Error("FINAL_CANDIDATE_SOURCE_CHANGED: " + path);
  }
  if (mode === "live") {
    const fake = JSON.parse(await readFile(join(here, "evidence/final-candidate-fake-results.json"), "utf8"));
    if (fake.result !== "PASS" || fake.tasks.length !== 8 || fake.realRequestCount !== 0) throw Error("FINAL_CANDIDATE_FAKE_PREREQUISITE_FAILED");
    for (const [path, expected] of Object.entries(fake.manifest.sourceHashes)) if (!path.startsWith("scripts/") && sourceHashes[path] !== expected) throw Error("FINAL_FAKE_CANDIDATE_CHANGED: " + path);
    const budgetFile = join(runtime, "final-candidate-acceptance-budget.json");
    try { if (JSON.parse(await readFile(budgetFile, "utf8")).count !== 0) throw Error("FINAL_ACCEPTANCE_ALREADY_STARTED"); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}
const config = { mode, cases, modelCallsPerTask, budgetGroup, skipHostTest: completion || finalAcceptance, budgetLimit: handoff || completion ? 9 : budgetGroup === "followup-adaptation" || finalAcceptance ? 8 : 40,
  data, cloakBinary: resolve(cloakBinary), credentialFile: credentialFile ? resolve(credentialFile) : undefined,
  budgetPath: join(runtime, finalAcceptance ? "final-candidate-acceptance-budget.json" : handoff || completion ? "checkbox-final-budget.json" : budgetGroup === "followup-adaptation" ? "followup-adaptation-budget.json" : "live-budget.json"),
  originalBudgetPath: join(runtime, "live-budget.json"), diagnosticBudgetPath: join(runtime, "protocol-diagnostic-budget.json"), adaptationBudgetPath: join(runtime, "followup-adaptation-budget.json"),
  checkboxBudgetPath: join(runtime, "checkbox-final-budget.json"),
  finalAcceptanceBudgetPath: join(runtime, "final-candidate-acceptance-budget.json"),
  proxy: "http://127.0.0.1:10808", manifest };
const configPath = join(data, "config.json"); await writeFile(configPath, JSON.stringify(config));
const env = { ...process.env, MULTIZEN_LIVE_INTEGRATION_CONFIG: configPath, CAMOUFOX_INSTALL_DIR: resolve(camoufoxRoot) };
for (const key of Object.keys(env)) if (/API_KEY|TOKEN|ELECTRON_RUN_AS_NODE/.test(key)) delete env[key];
const child = spawn(require("electron"), [entry], { cwd: data, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
child.stdout.on("data", data => { log += data; process.stdout.write(data); });
child.stderr.on("data", data => { log += data; process.stderr.write(data); });
const code = await new Promise((done, reject) => { child.once("error", reject); child.once("exit", done); });
await writeFile(join(data, "host.log"), log);
const report = JSON.parse(await readFile(join(data, "report.json"), "utf8"));
const evidence = join(here, "evidence"); await mkdir(evidence, { recursive: true });
const evidencePrefix = finalAcceptance ? mode === "live" ? "final-candidate" : "final-candidate-fake" : completion ? mode === "live" ? "checkbox-completion" : "checkbox-completion-fake" : handoff ? mode === "live" ? "handoff" : "handoff-fake" : budgetGroup === "followup-adaptation" ? `${mode}-adaptation` : mode;
await writeFile(join(evidence, `${evidencePrefix}-results.json`), JSON.stringify(report, null, 2));
await writeFile(join(evidence, `${evidencePrefix}-${report.startedAt.replaceAll(/[^0-9TZ]/g, "")}.json`), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ mode, result: report.result, checks: report.checks.length, failures: report.failures, realRequestCount: report.realRequestCount, report: relative(workspace, join(evidence, `${evidencePrefix}-results.json`)) }));
process.exitCode = code || (report.failures.length ? 1 : 0);
