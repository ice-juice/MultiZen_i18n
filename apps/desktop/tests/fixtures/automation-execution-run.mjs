import { createRequire } from "node:module";
import { readFile, mkdir, writeFile, access, symlink } from "node:fs/promises";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
const here = dirname(fileURLToPath(import.meta.url)), desktop = resolve(here, "../.."), workspace = resolve(desktop, "../..");
const arg = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const cloakBinary = arg("--cloak-binary"), camoufoxRoot = arg("--camoufox-root");
if (!cloakBinary || !camoufoxRoot) throw Error("Pass --cloak-binary and --camoufox-root");
const dependencyDesktop = arg("--dependency-root") ? resolve(arg("--dependency-root"), "apps/desktop") : desktop;
const require = createRequire(join(dependencyDesktop, "package.json")), { build } = require("esbuild");
const cache = join(here, ".automation-execution", arg("--dependency-root") ? "external-runtime" : "workspace-runtime"); await mkdir(cache, { recursive: true });
await writeFile(join(here, ".automation-execution/.gitignore"), "*\n");
await writeFile(join(cache, ".gitignore"), "*\n");
try { await access(join(cache, "node_modules")); } catch { await symlink(join(dependencyDesktop, "node_modules"), join(cache, "node_modules"), "junction"); }
const entry = join(cache, "host.mjs");
await build({ entryPoints: [join(here, "automation-execution-host.ts")], outfile: entry, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "warning",
  alias: { "@multizen/browser-automation/execution": join(workspace, "packages/browser-automation/src/execution/index.ts"),
    "@multizen/types": join(workspace, "packages/types/src/index.ts"), "@multizen/cdp-driver": join(workspace, "packages/cdp-driver/src/index.ts"),
    "@multizen/settings-store": join(workspace, "packages/settings-store/src/index.ts"),
    "@multizen/profile-manager/fingerprint-probe": join(workspace, "packages/profile-manager/src/fingerprint.ts") } });
const data = join(cache, `run-${Date.now()}`); await mkdir(data, { recursive: true });
const config = { data, cloakBinary: resolve(cloakBinary), fixture: join(here, "automation-execution.html"), dependencySource: arg("--dependency-root") ? "external-readonly-runtime" : "workspace-runtime" };
const configPath = join(data, "config.json"); await writeFile(configPath, JSON.stringify(config));
const env = { ...process.env, MULTIZEN_EXECUTION_PROBE_CONFIG: configPath, CAMOUFOX_INSTALL_DIR: resolve(camoufoxRoot) };
for (const key of Object.keys(env)) if (/API_KEY|TOKEN|ELECTRON_RUN_AS_NODE/.test(key)) delete env[key];
const child = spawn(require("electron"), [entry], { cwd: cache, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
child.stdout.on("data", data => { log += data; process.stdout.write(data); });
child.stderr.on("data", data => { log += data; process.stderr.write(data); });
const code = await new Promise((resolveExit, reject) => { child.once("error", reject); child.once("exit", resolveExit); });
await writeFile(join(data, "host.log"), log);
const report = JSON.parse(await readFile(join(data, "report.json"), "utf8"));
await writeFile(join(cache, "latest-report.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ result: report.result, checks: report.checks.length, failures: report.failures, report: join(data, "report.json") }));
process.exitCode = code || (report.failures.length ? 1 : 0);
