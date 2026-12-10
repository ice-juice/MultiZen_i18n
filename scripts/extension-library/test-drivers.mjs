import { createRequire } from "node:module";
import { resolve, join } from "node:path";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { prepareAcceptanceFixtures } from "./acceptance-fixtures.mjs";
const root = process.cwd(),
  desktop = resolve("apps/desktop"),
  req = createRequire(join(desktop, "package.json"));
const out = resolve(".xiaojiu/edr", randomUUID().slice(0, 8));
await mkdir(out, { recursive: true });
const fixtures = await prepareAcceptanceFixtures(join(out, "fixtures"), { older: true });
const build = await mkdtemp(join(desktop, ".extension-driver-test-"));
await writeFile(join(build, ".gitignore"), "*\n");
const entry = join(build, "test.mjs");
const result = await req("esbuild").build({
  entryPoints: [resolve("scripts/extension-library/test-drivers.ts")],
  outfile: entry,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  packages: "external",
  metafile: true,
  alias: {
    "@multizen/types": resolve("packages/types/src/index.ts"),
    "@multizen/profile-manager": resolve("packages/profile-manager/src/index.ts"),
    "@multizen/cdp-driver": resolve("packages/cdp-driver/src/index.ts"),
    "@multizen/settings-store": resolve("packages/settings-store/src/index.ts"),
    "@multizen/browser-automation/execution": resolve(
      "packages/browser-automation/src/execution/index.ts",
    ),
  },
  banner: {
    js: `import {createRequire as __driverRequire} from 'node:module';const require=__driverRequire(${JSON.stringify(join(desktop, "package.json"))});`,
  },
  plugins: [
    {
      name: "isolated-desktop-context",
      setup(build) {
        build.onResolve({ filter: /^electron$/ }, () => ({
          path: "electron",
          namespace: "driver-fixture",
        }));
        build.onLoad({ filter: /electron/, namespace: "driver-fixture" }, () => ({
          contents: `export const app={isPackaged:false,getPath(name){return ${JSON.stringify(out)}},getAppPath(){return ${JSON.stringify(desktop)}}};export const net={request(){throw new Error('Network download outside driver acceptance')}};export const session={};`,
        }));
        build.onResolve({ filter: /extensions\/companion$/ }, () => ({
          path: "companion",
          namespace: "driver-fixture",
        }));
        build.onLoad({ filter: /companion/, namespace: "driver-fixture" }, () => ({
          contents: `export function companionDir(){return ${JSON.stringify(join(desktop, "resources/companion"))};}`,
        }));
      },
    },
  ],
  logLevel: "warning",
});
const inputs = {};
for (const path of Object.keys(result.metafile.inputs)) {
  if (path.startsWith("driver-fixture:")) continue;
  inputs[path] = createHash("sha256")
    .update(await readFile(resolve(path)))
    .digest("hex");
}
for (const path of [
  "apps/desktop/resources/companion/manifest.json",
  "apps/desktop/resources/companion/cs.js",
])
  inputs[path] = createHash("sha256")
    .update(await readFile(resolve(path)))
    .digest("hex");
await writeFile(join(out, "source-hashes.json"), JSON.stringify(inputs, null, 2));
await writeFile(
  join(out, "build-receipt.json"),
  JSON.stringify(
    {
      compiledHost: entry,
      compiledSha256: createHash("sha256")
        .update(await readFile(entry))
        .digest("hex"),
      runnerSha256: createHash("sha256")
        .update(await readFile(resolve("scripts/extension-library/test-drivers.mjs")))
        .digest("hex"),
      fixtureHelperSha256: createHash("sha256")
        .update(await readFile(resolve("scripts/extension-library/acceptance-fixtures.mjs")))
        .digest("hex"),
      scope:
        "Frozen compiled host; Electron app/net and companion path relocation are explicit test context adapters",
    },
    null,
    2,
  ),
);
const child = spawn(req("electron"), [entry], {
  cwd: root,
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    MULTIZEN_EXTENSION_DRIVER_REPORT: out,
    MULTIZEN_EXTENSION_DRIVER_CHROMIUM_FIXTURE: fixtures.chromiumDirectory,
    MULTIZEN_EXTENSION_DRIVER_XPI: fixtures.xpiPath,
    MULTIZEN_EXTENSION_DRIVER_OLDER_XPI: fixtures.olderXpiPath,
  },
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (b) => {
  log += b;
  process.stdout.write(b);
});
child.stderr.on("data", (b) => {
  log += b;
  process.stderr.write(b);
});
const timer = setTimeout(() => {
  if (child.pid)
    execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
}, 1200000);
const code = await new Promise((done, fail) => {
  child.once("exit", done);
  child.once("error", fail);
});
clearTimeout(timer);
await writeFile(join(out, "run.log"), log);
console.log(JSON.stringify({ exitCode: code, report: join(out, "report.json") }));
process.exitCode = code === 0 ? 0 : 1;
