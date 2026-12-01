import { createRequire } from "node:module";
import { readFile, mkdir, writeFile, symlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, resolve, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
const here = dirname(fileURLToPath(import.meta.url)), workspace = resolve(here, "../../.."), desktop = join(workspace, "apps/desktop");
const arg = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const credentialFile = arg("--credential-file"), variant = arg("--variant") ?? "baseline";
if (!credentialFile || !["baseline", "host-facts", "adaptation", "checkbox-final", "checkbox-intent", "checkbox-intent-adapted"].includes(variant)) throw Error("Pass --credential-file and a known --variant");
const dependencyDesktop = arg("--dependency-root") ? resolve(arg("--dependency-root"), "apps/desktop") : desktop;
const require = createRequire(join(dependencyDesktop, "package.json")), { build } = require("esbuild");
const runtime = join(here, ".runtime"); await mkdir(runtime, { recursive: true }); await writeFile(join(runtime, ".gitignore"), "*\n");
const data = join(runtime, `diagnostic-${variant}-${Date.now()}`); await mkdir(data, { recursive: true });
await symlink(join(dependencyDesktop, "node_modules"), join(data, "node_modules"), "junction");
const sourceHashes = {}, entry = join(data, "diagnostic.mjs");
await build({ entryPoints: [join(here, "diagnose-host.ts")], outfile: entry, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "warning",
  alias: { "@multizen/browser-automation/rules": join(workspace, "packages/browser-automation/src/rules/index.ts"),
    "@multizen/browser-automation/jev": join(workspace, "packages/browser-automation/src/jev/index.ts"),
    "@multizen/types": join(workspace, "packages/types/src/index.ts"), "@multizen/settings-store": join(workspace, "packages/settings-store/src/index.ts") },
  plugins: [{ name: "hash-exact-loaded-sources", setup(builder) { builder.onLoad({ filter: /\.tsx?$/ }, async ({ path }) => {
    const contents = await readFile(path, "utf8"); sourceHashes[relative(workspace, path).replaceAll("\\", "/")] = createHash("sha256").update(contents).digest("hex");
    return { contents, loader: path.endsWith(".tsx") ? "tsx" : "ts" };
  }); } }] });
const manifest = { builtAt: new Date().toISOString(), sourceHashes, dependencySource: arg("--dependency-root") ? "external-readonly-runtime" : "workspace-runtime" };
const config = { data, variant, credentialFile: resolve(credentialFile), manifest,
  evidenceDir: join(here, "evidence"),
  budgetPath: join(runtime, variant.startsWith("checkbox-") ? "checkbox-final-budget.json" : variant === "adaptation" ? "followup-adaptation-budget.json" : "protocol-diagnostic-budget.json"),
  budgetLimit: variant.startsWith("checkbox-") ? 9 : variant === "adaptation" ? 8 : 2,
  gatePath: join(runtime, variant === "checkbox-intent-adapted" ? "checkbox-intent-adapted-gate.json" : variant === "checkbox-final" ? "checkbox-final-gate.json" : "followup-adaptation-gate.json") };
const configPath = join(data, "config.json"); await writeFile(configPath, JSON.stringify(config));
const env = { ...process.env, MULTIZEN_PROTOCOL_DIAGNOSTIC_CONFIG: configPath };
for (const key of Object.keys(env)) if (/API_KEY|TOKEN|ELECTRON_RUN_AS_NODE/.test(key)) delete env[key];
const child = spawn(require("electron"), [entry], { cwd: data, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
child.stdout.on("data", data => { log += data; process.stdout.write(data); });
child.stderr.on("data", data => { log += data; process.stderr.write(data); });
const code = await new Promise((done, reject) => { child.once("error", reject); child.once("exit", done); });
await writeFile(join(data, "host.log"), log);
const report = JSON.parse(await readFile(join(data, "report.json"), "utf8"));
const evidence = join(here, "evidence"); await mkdir(evidence, { recursive: true });
await writeFile(join(evidence, `protocol-diagnostic-${variant}.json`), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ variant, status: report.request?.status, answers: report.response?.answers, decision: report.decision, gate: report.gate, diagnosticRequests: report.diagnosticRequests,
  error: report.error, report: relative(workspace, join(evidence, `protocol-diagnostic-${variant}.json`)) }));
process.exitCode = code || (report.error ? 1 : 0);
