import assert from "node:assert/strict";
import { app } from "electron";
import { writeFile } from "node:fs/promises";
import { relative, isAbsolute, sep } from "node:path";
import { ChromiumBootstrap } from "../../../../apps/desktop/src/main/ChromiumBootstrap";
import { CamoufoxBootstrap } from "../../../../apps/desktop/src/main/CamoufoxBootstrap";
import { initializeAppProxy, closeAppNetwork } from "../../../../apps/desktop/src/main/AppNetwork";

const cache = process.env.MULTIZEN_TEST_ENGINE_CACHE!, output = process.env.MULTIZEN_TEST_ENGINE_PREP_OUTPUT!;
assert.ok(cache && output);app.setPath("userData", cache);app.setPath("sessionData", cache);
const report: any = { schemaVersion: 1, result: "RUNNING", platformKey: process.platform + "-" + process.arch,
  electron: process.versions.electron, networkMode: "system", userSettingsRead: false, userProfilesRead: false, engines: {} };
async function main(): Promise<void> {
  await app.whenReady();assert.equal(process.versions.electron, "33.4.11");
  await initializeAppProxy({ appProxyMode: "system", appProxyUrl: "" } as any);
  for (const [name, bootstrap] of [["cloakbrowser", new ChromiumBootstrap()], ["camoufox", new CamoufoxBootstrap()]] as const) {
    let last = 0;
    bootstrap.on("status", status => {
      if (Date.now() - last > 15000 || status.kind === "ready") {
        console.log(JSON.stringify({ engine: name, kind: status.kind, ...(status.kind === "downloading" ? { received: status.bytesReceived, total: status.bytesTotal } : {}) }));
        last = Date.now();
      }
    });
    const status = await bootstrap.ensure();
    if (status.kind !== "ready") throw new Error("ENGINE_PREPARATION_NOT_READY");
    const binary = bootstrap.resolveBinaryPath(), rel = relative(cache, binary);
    assert.ok(!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
    report.engines[name] = { status: "ready", version: status.version, binaryRelative: rel.split(sep).join("/") };
  }
  report.result = "PASS";
}
async function finish(error?: unknown): Promise<void> {
  if (error) { report.result = "FAIL";report.errorCode = (error as Error).name; }
  await closeAppNetwork().catch(() => { report.result = "FAIL";report.errorCode = "NETWORK_CLEANUP_FAILED"; });
  await writeFile(output, JSON.stringify(report, null, 2) + "\n");
  app.exit(report.result === "PASS" ? 0 : 1);
}
void main().then(() => finish(), error => finish(error));
