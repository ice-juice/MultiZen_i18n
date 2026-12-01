import { spawnSync } from "node:child_process";
import { createReadStream, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

// Reads only installed application resources. CLI probes use a fresh DSH_HOME
// and cwd with inherited credential variables removed. No model is requested.
const args = process.argv.slice(2);
const option = name => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
const installation = resolve(option("--installation") ?? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Programs", "DeepSeek Harness"));
const output = resolve(option("--output") ?? join(import.meta.dirname, "installation-evidence.json"));
const asar = await import(pathToFileURL(resolve(import.meta.dirname, "../../../apps/desktop/node_modules/@electron/asar/lib/asar.js")).href);
const archive = join(installation, "resources", "app.asar");
const read = path => asar.extractFile(archive, path.split("/").join(sep)).toString("utf8");
const manifest = JSON.parse(read("package.json"));
const runtime = JSON.parse(read("dsh/desktop-runtime.json"));
const main = read("lib/main.js");
const archiveHash = createHash("sha256");
for await (const chunk of createReadStream(archive)) archiveHash.update(chunk);

const root = mkdtempSync(join(tmpdir(), "multizen-dsh-readonly-"));
const dshHome = join(root, "home");
const cwd = join(root, "workspace");
mkdirSync(dshHome); mkdirSync(cwd);
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/KEY|TOKEN|SECRET|PASSWORD|^DSH_|^ELECTRON_|NODE_OPTIONS/i.test(name)));
Object.assign(env, { DSH_HOME: dshHome, DSH_TELEMETRY_DISABLED: "1", ELECTRON_RUN_AS_NODE: "1", MULTIZEN_TEST_MCP_TOKEN: "synthetic-config-probe" });
const exe = join(installation, "DeepSeek Harness.exe");
const entry = join(archive, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");
const clean = value => String(value ?? "").replaceAll(root, "<test-root>").replaceAll(installation, "<installation>");
function run(cliArgs) {
  const result = spawnSync(exe, ["--expose-internals", entry, ...cliArgs], {
    env, cwd, windowsHide: true, encoding: "utf8", timeout: 30_000, maxBuffer: 2 * 1024 * 1024,
  });
  return { arguments: cliArgs.map(clean), exitCode: result.status, stdout: clean(result.stdout), stderr: clean(result.stderr), error: result.error ? clean(result.error.message) : null };
}

const version = run(["--version"]);
const help = run(["--help"]);
const initialize = run(["--profile", "multizen-validation", "--from-default-profile", "headless", "--help"]);
const overlay = join(root, "mcp-overlay.yml");
writeFileSync(overlay, `- id: session-title-llm
  disabled: true
- insert:
    - id: mcp-multizen-validation
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: multizen_validation
        transport: streamable-http
        url: http://127.0.0.1:1/mcp
        headers:
          Authorization: !!js '\`Bearer \${process.env.MULTIZEN_TEST_MCP_TOKEN}\`'
        toolCallTimeoutMs: 15000
        failOnStartupError: true
        reconnect:
          enabled: false
`, "utf8");
const composed = run(["--profile", "multizen-validation", "--patch", overlay, "--dump-config"]);
const profileManifestPath = join(dshHome, "profiles", "multizen-validation", "package.json");
let profileManifest;
try { profileManifest = JSON.parse(readFileSync(profileManifestPath, "utf8")); } catch { profileManifest = null; }
const excerpt = (path, first, last) => ({ source: `app.asar/${path}`, lines: [first, last], text: read(path).split(/\r?\n/).slice(first - 1, last).join("\n") });
const report = {
  checkedAt: new Date().toISOString(), scope: "installed resources plus isolated CLI help/config composition; no model or MCP connection",
  installation: { product: manifest.name, version: manifest.version, buildCommit: manifest.dshBuildCommit,
    archiveSha256: archiveHash.digest("hex"), runtime: runtime.release },
  isolation: { homeEnvironment: "DSH_HOME", separateWorkingDirectory: true, inheritedCredentialsRemoved: true,
    existingUserConfigRead: false, existingUserConfigChanged: false, desktopLaunched: false,
    desktopUserDataOverrideFoundInMain: /app\.setPath\(["']userData/.test(main),
    desktopUserDataIndependentOfDshHome: main.includes("userData directory, independent of DSH_HOME"),
    profileBundles: profileManifest?.dsh?.profile?.bundles ?? null,
    homeEntries: readdirSync(dshHome), testRoot: "<isolated-temp-root>" },
  probes: { version, launcherHelp: help, customHeadlessHelp: initialize,
    composed: { arguments: composed.arguments, exitCode: composed.exitCode, stderr: composed.stderr, error: composed.error,
      outputBytes: Buffer.byteLength(composed.stdout), includesServer: composed.stdout.includes("mcp-multizen-validation"),
      includesHttpTransport: composed.stdout.includes("streamable-http"), includesAuthorizationHeader: composed.stdout.includes("Authorization:") } },
  sourceEvidence: [
    excerpt("dsh/node_modules/@deepseek-ai/dsh/README.md", 11, 20),
    excerpt("dsh/node_modules/@deepseek-ai/dsh/README.md", 37, 48),
    excerpt("dsh/node_modules/@deepseek-ai/dsh-mcp-client/README.md", 45, 67),
    excerpt("dsh/node_modules/@deepseek-ai/dsh-headless/README.md", 54, 58),
    excerpt("dsh/node_modules/@deepseek-ai/dsh-headless/README.md", 100, 104),
  ],
  acceptance: { realDshAgentLoop: "user_skipped", realDshNeedsHostContinuation: "user_skipped",
    realDshUnknownOutcomeRecovery: "user_skipped", modelRoundCounts: "user_skipped",
    endToEndABCPerformance: "user_skipped", desktopGuiIsolation: "not_verified" },
};
mkdirSync(resolve(output, ".."), { recursive: true });
writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ evidence: output, version: manifest.version, buildCommit: manifest.dshBuildCommit,
  cli: version.exitCode, launcherHelp: help.exitCode, customHeadlessHelp: initialize.exitCode,
  composedConfig: report.probes.composed, testRoot: root }));
if ([version, help, initialize, composed].some(probe => probe.exitCode !== 0) || !report.probes.composed.includesServer) process.exitCode = 1;
