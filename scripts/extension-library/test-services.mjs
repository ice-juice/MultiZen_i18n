import { createRequire } from "node:module";
import { resolve, join } from "node:path";
import { mkdir, mkdtemp, writeFile, readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
const root = process.cwd(),
  desktop = resolve("apps/desktop"),
  require = createRequire(join(desktop, "package.json"));
const base = resolve(".xiaojiu/extension-library");
await mkdir(base, { recursive: true });
const output = await mkdtemp(join(base, "services-"));
const build = await mkdtemp(join(desktop, ".extension-services-"));
await writeFile(join(build, ".gitignore"), "*\n");
const entry = join(build, "tests.mjs");
const compiled = await require("esbuild").build({
  entryPoints: [resolve("apps/desktop/tests/extension-service.electron.ts")],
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
  },
  banner: {
    js: `import {createRequire as _req} from 'node:module';const require=_req(${JSON.stringify(join(desktop, "package.json"))});`,
  },
  plugins: [
    {
      name: "no-network",
      setup(build) {
        build.onResolve({ filter: /^electron$/ }, () => ({
          path: "electron",
          namespace: "fixture",
        }));
        build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents:
            'export const net={request(){throw new Error("Network disabled in service tests")}};',
        }));
      },
    },
  ],
  logLevel: "warning",
});
const sourceHashes = {};
for (const path of Object.keys(compiled.metafile.inputs)) {
  if (path.startsWith("fixture:")) continue;
  sourceHashes[path] = createHash("sha256").update(await readFile(resolve(path))).digest("hex");
}
await writeFile(join(output, "source-hashes.json"), JSON.stringify({ files: sourceHashes,
  compiledHost: entry, compiledSha256: createHash("sha256").update(await readFile(entry)).digest("hex") }, null, 2));
const child = spawn(require("electron"), [entry], {
  cwd: root,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", MULTIZEN_EXTENSION_TEST_ROOT: output },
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
const code = await new Promise((ok, no) => {
  child.once("exit", ok);
  child.once("error", no);
});
await writeFile(join(output, "run.log"), log);
console.log(JSON.stringify({ output, code }));
process.exitCode = code === 0 ? 0 : 1;
