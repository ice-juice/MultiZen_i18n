import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const require = createRequire(join(root, "apps/desktop/package.json"));
const directory = join(root, ".xiaojiu/fingerprint-consistency");
mkdirSync(directory, { recursive: true });
const output = mkdtempSync(join(directory, "identity-"));
const entry = join(root, "packages/profile-manager/scripts/test-identity.ts");
const bundle = await require("esbuild").build({
  entryPoints: [entry], bundle: true, platform: "node", format: "cjs", write: false,
  external: ["better-sqlite3", "electron"], alias: { "@multizen/types": join(root, "packages/types/src/index.ts") }, logLevel: "silent",
});
// A shared checkout may have Node-ABI native modules. Keep Electron validation
// isolated instead of rebuilding dependencies used by other active sessions.
const runtimePackage = process.env.MULTIZEN_IDENTITY_RUNTIME_PACKAGE
  ? resolve(process.env.MULTIZEN_IDENTITY_RUNTIME_PACKAGE) : join(root, "apps/desktop/package.json");
const input = `const rq=require('node:module').createRequire(${JSON.stringify(runtimePackage)});const m={exports:{}};new Function('require','module','exports',${JSON.stringify(bundle.outputFiles[0].text)})(rq,m,m.exports);`;
const result = spawnSync(require("electron"), [], {
  cwd: root, input, encoding: "utf8", windowsHide: true, timeout: 60000,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", MULTIZEN_IDENTITY_TEST_ROOT: output },
});
const report = {
  result: result.status === 0 ? "PASS" : "FAIL", exitCode: result.status,
  stdout: result.stdout, stderr: result.stderr, error: result.error?.message,
  sourceHash: createHash("sha256").update(readFileSync(entry)).digest("hex"),
  scope: "isolated SQLite identity persistence, semantic edits, snapshot CAS, configuration rollback and encrypted archive compatibility; no user profile or browser launch",
};
writeFileSync(join(output, "result.json"), JSON.stringify(report, null, 2) + "\n");
process.stdout.write(result.stdout ?? "");
process.stderr.write(result.stderr ?? "");
console.log(`Identity evidence: ${output}`);
process.exitCode = result.status === 0 ? 0 : 1;
