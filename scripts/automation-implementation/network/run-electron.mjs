import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, relative, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const desktop = join(root, "apps/desktop");
const require = createRequire(join(desktop, "package.json"));
const { build } = require("esbuild");
const sourceFiles = ["apps/desktop/src/main/AppNetwork.ts", "packages/browser-automation/src/jev/JevTransport.ts",
  "scripts/automation-implementation/network/electron-fixture.ts"];
const sourceHashes = Object.fromEntries(await Promise.all(sourceFiles.map(async file => [file, createHash("sha256").update(await readFile(join(root, file))).digest("hex")])));
const owned = await mkdtemp(join(desktop, ".automation-network-run-"));
const childPath = relative(desktop, owned);
if (isAbsolute(childPath) || childPath.startsWith(`..${sep}`) || !childPath.startsWith(".automation-network-run-")) throw new Error("Unsafe fixture workspace");
try {
  const data = join(owned, "data"); await mkdir(data);
  const entry = join(owned, "main.cjs");
  await build({ entryPoints: [join(here, "electron-fixture.ts")], outfile: entry, bundle: true, platform: "node", format: "cjs",
    target: "node20", external: ["electron", "electron-updater"], logLevel: "warning" });
  const env = { ...process.env, MULTIZEN_AUTOMATION_NETWORK_DATA: data,
    MULTIZEN_AUTOMATION_NETWORK_FIXTURE_ROOT: join(desktop, "tests/fixtures"),
    MULTIZEN_AUTOMATION_NETWORK_OUTPUT: join(here, "results-electron.json") };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [entry], { cwd: desktop, env, windowsHide: true, stdio: "inherit" });
  const timer = setTimeout(() => child.kill(), 45000);
  const code = await new Promise((done, reject) => { child.once("error", reject); child.once("exit", done); });
  clearTimeout(timer);
  if (code !== 0) throw new Error(`Electron network fixture failed (${code})`);
  const reportPath = join(here, "results-electron.json");
  const report = JSON.parse(await readFile(reportPath, "utf8"));
  const afterHashes = Object.fromEntries(await Promise.all(sourceFiles.map(async file => [file, createHash("sha256").update(await readFile(join(root, file))).digest("hex")])));
  report.sourceHashes = sourceHashes;
  report.sourceUnchangedDuringRun = sourceFiles.every(file => sourceHashes[file] === afterHashes[file]);
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  if (!report.sourceUnchangedDuringRun) throw new Error("Source changed during network verification; repeat against one candidate");
} finally {
  await rm(owned, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
