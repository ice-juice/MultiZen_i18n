import { app } from "electron";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CamoufoxBootstrap } from "../../src/main/CamoufoxBootstrap";
import { initializeAppProxy } from "../../src/main/AppNetwork";
const root = process.env.MULTIZEN_TEST_ENGINES_ROOT!;
if (!root) throw new Error("Missing isolated engine workspace");
app.setPath("userData", root);
app.whenReady().then(async () => {
  // Only reuse the existing user's explicit application network route for this
  // isolated download session. Never write their settings or load their profiles.
  const settingsPath = join(process.env.APPDATA!, "MultiZen", "settings.json");
  let settings = { appProxyMode: "system", appProxyUrl: "" };
  try { const raw = JSON.parse(await readFile(settingsPath, "utf8")); settings = { appProxyMode: raw.appProxyMode ?? "system", appProxyUrl: raw.appProxyUrl ?? "" }; }
  catch { /* a fresh install follows the OS network */ }
  if (!["system", "direct", "manual"].includes(settings.appProxyMode)) throw new Error("Isolated engine preparation needs an explicit application proxy URL or system routing");
  await initializeAppProxy(settings as any);
  const bootstrap = new CamoufoxBootstrap();
  let reported = ""; let at = 0;
  bootstrap.on("status", status => {
    if (reported !== status.kind || Date.now() - at > 15000) { console.log(JSON.stringify(status.kind === "downloading" ? { kind: status.kind, bytes: status.bytesReceived, total: status.bytesTotal } : { kind: status.kind })); at = Date.now(); reported = status.kind; }
  });
  const status = await bootstrap.ensure();
  if (status.kind !== "ready") throw new Error("Camoufox verification incomplete");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "engine-evidence.json"), JSON.stringify({ engine: "camoufox", version: status.version, result: "verified-download", binary: bootstrap.resolveBinaryPath() }, null, 2));
  console.log(JSON.stringify({ result: "PASS", engine: "camoufox", version: status.version }));
  app.exit(0);
}).catch(error => { console.error(error instanceof Error ? error.message : "Engine preparation failed"); app.exit(1); });
