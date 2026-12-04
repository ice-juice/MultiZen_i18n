/** Real Electron/safeStorage/SQLite components with owned loopback Xray peers. */
import assert from "node:assert/strict";
import { app, safeStorage } from "electron";
import Database from "better-sqlite3";
import { createServer } from "node:http";
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import electronUpdater from "electron-updater";
import { ProfileManager } from "@multizen/profile-manager";
import { parseVlessUri } from "@multizen/types";
import { VlessRuntimeService } from "../../src/main/xray/VlessRuntimeService";
import { XrayProcessAdapter } from "../../src/main/xray/XrayProcessAdapter";
import { verifyXrayAssets, type VerifiedXrayAssets } from "../../src/main/xray/XrayAssetVerifier";
import { setAppXrayRuntime, applyAppProxy, appFetch, closeAppNetwork, withUpdaterNetwork, appNetworkSession, testAppProxy } from "../../src/main/AppNetwork";
import { ChromiumBootstrap } from "../../src/main/ChromiumBootstrap";
import { CamoufoxBootstrap } from "../../src/main/CamoufoxBootstrap";
import { proxyFixture } from "../../tests/fixtures/networkServers";
import { xrayAppPeer, ownedServer, within } from "./xray-app-peers.mjs";

const data = process.env.MULTIZEN_NETWORK_STORE_TEST_DATA!;
const directory = process.env.MULTIZEN_TEST_RUNTIME_DIRECTORY!;
const output = process.env.MULTIZEN_NETWORK_FIXTURE_OUTPUT!;
const ownership = process.env.MULTIZEN_NETWORK_FIXTURE_OWNERSHIP!;
const runId = process.env.MULTIZEN_NETWORK_FIXTURE_RUN_ID!;
assert.ok(data && directory && output && ownership && runId);
app.setPath("userData", data);app.setPath("sessionData", data);
const clean: Array<{ close(): Promise<void> }> = [];
const actors = new Map<string, { kind: string; pid: number; start: string }>();
const peerRecords: any[] = [], clients: any[] = [];
const report: any = { schemaVersion: 1, result: "RUNNING", scope: "Private real Electron source fixture; not packaged product",
  platformKey: process.platform + "-" + process.arch, electron: process.versions.electron, checks: [], fixtureProcesses: peerRecords,
  productionProcesses: clients, cleanupErrors: [] };
let runtime: VlessRuntimeService | undefined, profiles: ProfileManager | undefined, assets: VerifiedXrayAssets;
let writes: Promise<void> = Promise.resolve();
function saveOwnership(): Promise<void> {
  const bytes = JSON.stringify({ schemaVersion: 1, runId, actors: [...actors.values()] });
  writes = writes.then(async () => { await writeFile(ownership + ".tmp", bytes);await rename(ownership + ".tmp", ownership); });
  return writes;
}
async function rememberPeer(pid: number): Promise<void> {
  const argv = assets.platformKey.startsWith("win32-") ? ["--inspect", String(pid), "1"] : ["inspect", "--pid", String(pid), "--start", "1"];
  const value = await promisify(execFile)(assets.hostPath, argv, { timeout: 1000, maxBuffer: 4096, windowsHide: true });
  const actual = JSON.parse(value.stdout);
  assert.equal(actual.pid, pid);assert.ok(actual.start && ["same-running", "different"].includes(actual.status));
  actors.set(`${pid}:${actual.start}`, { kind: "test-peer-direct-core", pid, start: actual.start });
  await saveOwnership();
}
function checked(name: string): void { report.checks.push({ name, passed: true }); }
async function released(id: string): Promise<void> {
  const until = Date.now() + 1500;
  while (Date.now() < until && runtime!.states().find(value => value.id === id)!.consumers.length) await new Promise(yes => setTimeout(yes, 10));
  assert.equal(runtime!.states().find(value => value.id === id)!.consumers.length, 0);
}

async function main(): Promise<void> {
  await app.whenReady();
  report.phase = "safe-storage";
  const available = safeStorage.isEncryptionAvailable();
  const backend = process.platform === "linux" ? safeStorage.getSelectedStorageBackend() : "os-protected";
  report.safeStorage = { available, backend, roundTrip: false };
  assert.ok(available && backend !== "basic_text", "Real OS-backed safeStorage required");
  const encrypted = safeStorage.encryptString("controlled-round-trip");
  assert.equal(safeStorage.decryptString(encrypted), "controlled-round-trip");
  report.safeStorage.roundTrip = true;encrypted.fill(0);
  report.phase = "sqlite";report.sqlite = { nativeAbi: false, queryPassed: false, electronAbi: process.versions.modules };
  const database = new Database(":memory:");
  assert.equal((database.prepare("SELECT 41 + 1 AS value").get() as { value: number }).value, 42);database.close();
  report.sqlite.nativeAbi = true;report.sqlite.queryPassed = true;
  report.phase = "verify-runtime";
  assets = await verifyXrayAssets(directory);assert.equal(assets.manifestSchemaVersion, 2);
  report.runtime = { platformKey: assets.platformKey, version: assets.version, entryProtocol: assets.entryProtocol,
    coreSha256: assets.coreSha256, hostSha256: assets.hostSha256, integrity: assets.integrity };
  await saveOwnership();
  report.phase = "controlled-peers";
  const root = process.cwd(), payload = Buffer.alloc(65536, "xray-download-fixture"), sha256 = createHash("sha256").update(payload).digest("hex");
  const key = await readFile(join(root, "tests/fixtures/network-test-key.pem")), cert = await readFile(join(root, "tests/fixtures/network-test-cert.pem"));
  const releases: Array<() => void> = [], peers: any[] = [], hits: string[] = [];
  for (const label of ["ONE", "TWO"]) {
    const server = createServer((request, response) => {
      hits.push(label + request.url);
      if (request.url === "/slow") {
        response.writeHead(200, { "content-type": "application/octet-stream", "x-content-type-options": "nosniff" });
        response.flushHeaders();response.write(label);releases.push(() => response.end("_DONE"));
      } else if (request.url === "/failure") { response.writeHead(503, { "content-type": "text/plain" });response.end("fixture failed download"); }
      else if (request.url === "/redirect") { response.writeHead(302, { location: "http://cdn.invalid/archive" });response.end(); }
      else if (request.url === "/archive") {
        const start = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? "")?.[1] ?? 0);
        response.writeHead(start ? 206 : 200, { "content-length": payload.length - start, ...(start ? { "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}` } : {}) });
        response.end(payload.subarray(start));
      } else if (/\/latest(?:-[a-z0-9-]+)?\.yml(?:\?.*)?$/.test(request.url ?? "")) {
        const suffix = process.platform === "win32" ? "exe" : process.platform === "darwin" ? "zip" : "AppImage";
        response.end(`version: ${app.getVersion()}\nfiles:\n  - url: fixture.${suffix}\n    sha512: ${createHash("sha512").update(payload).digest("base64")}\n    size: ${payload.length}\n`);
      } else response.end(label);
    });
    const origin = await ownedServer(server, clean);
    const front = await proxyFixture("http", { route: target => ["updates.invalid", "cdn.invalid"].includes(target.host) ? { host: "127.0.0.1", port: origin.port } : null });
    clean.push(front);
    const previous = peerRecords.length;
    peers.push(await xrayAppPeer({ root, corePath: assets.corePath, frontPort: front.port, key, cert, managed: clean, records: peerRecords }));
    for (const peer of peerRecords.slice(previous)) await rememberPeer(peer.pid);
  }
  profiles = new ProfileManager({ dbPath: join(data, "profiles.db"), profilesRoot: join(data, "profiles"),
    proxySecrets: { encrypt: value => safeStorage.encryptString(value), decrypt: bytes => safeStorage.decryptString(bytes) } });
  const adapter = new XrayProcessAdapter();
  runtime = new VlessRuntimeService(profiles, directory, () => {}, { adapter: {
    checkConfiguration: adapter.checkConfiguration.bind(adapter), stopOwned: adapter.stopOwned.bind(adapter),
    startOwned: async (...args: Parameters<XrayProcessAdapter["startOwned"]>) => {
      const handle = await adapter.startOwned(...args);
      for (const [kind, actor] of Object.entries(handle.roles ?? {})) if (actor) actors.set(`${actor.pid}:${actor.start}`, { kind, ...actor });
      const record: any = { generation: handle.generation, roles: handle.roles, endpoint: handle.endpoint, stopped: false, cleanupConfirmed: false };
      clients.push(record);await saveOwnership();
      void handle.closed.then(completion => { record.stopped = true;record.cleanupConfirmed = completion.cleanupConfirmed;record.reason = completion.reason; });
      return handle;
    },
  } });
  setAppXrayRuntime(runtime);
  report.phase = "runtime-and-network";
  const instances = peers.map((peer, index) => {
    const node = profiles!.proxies.vless.create(parseVlessUri(peer.uri));
    assert.equal(JSON.stringify(profiles!.proxies.vless.get(node.id)).includes(peer.uuid), false);
    assert.equal(profiles!.proxies.vless.resolve(node.id).uuid, peer.uuid);
    return profiles!.xrayInstances.create("Shared " + index, node.id);
  });
  await Promise.all(instances.map(instance => runtime!.enable(instance.id)));
  checked("real_safe_storage_sqlite_and_schema2_runtime");
  const bind = (id: string) => applyAppProxy({ appProxyMode: "xray", appProxyUrl: "", appXrayInstanceId: id });
  await bind(instances[0]!.id);
  const response = await appFetch("http://updates.invalid/slow", { signal: AbortSignal.timeout(10000) }), pending = response.text();
  assert.equal(runtime.states().find(value => value.id === instances[0]!.id)!.consumers.length, 1);
  await assert.rejects(() => runtime!.disable(instances[0]!.id), /XRAY_IN_USE/);
  await bind(instances[1]!.id);
  assert.equal(await (await appFetch("http://updates.invalid/current")).text(), "TWO");
  releases[0]!();assert.equal(await pending, "ONE_DONE");await released(instances[0]!.id);
  checked("streamed_body_retains_original_lease_while_new_requests_switch");
  const bootstrap = new ChromiumBootstrap({ cacheDir: join(data, "engine") }) as any, archive = join(data, "payload.partial");
  assert.equal(await bootstrap.download({ version: "fixture", url: "http://updates.invalid/redirect", sha256 }, archive), sha256);
  await writeFile(archive, payload.subarray(0, 4096));
  assert.equal(await bootstrap.downloadAttempt({ version: "fixture", url: "http://cdn.invalid/archive", sha256 }, archive, true), sha256);
  assert.deepEqual(await readFile(archive), payload);
  checked("real_chromium_download_redirect_range_and_sha256");
  const updater = electronUpdater.autoUpdater;
  updater.autoDownload = false;updater.autoInstallOnAppQuit = false;updater.forceDevUpdateConfig = true;updater.on("error", () => {});
  updater.setFeedURL({ provider: "generic", url: "http://updates.invalid/app" });
  const cancel = new AbortController(), abandoned = await appFetch("http://updates.invalid/slow", { signal: cancel.signal });
  assert.equal(runtime.states().find(value => value.id === instances[1]!.id)!.consumers.length, 1);
  cancel.abort();await released(instances[1]!.id);await abandoned.body?.cancel().catch(() => {});releases[1]!();
  checked("aborted_body_releases_its_lease");
  const update = await withUpdaterNetwork(() => updater.checkForUpdates());
  assert.equal(update?.updateInfo.version, app.getVersion());assert.ok(hits.some(value => value.startsWith("TWO") && /latest.*\.yml/.test(value)));
  report.updater = { mode: "metadata-only-forceDevUpdateConfig", downloadAttempted: false, installationAttempted: false };
  appNetworkSession().webRequest.onBeforeRequest({ urls: ["https://api.github.com/repos/ice-juice/MultiZen_i18n/releases/latest"] }, (_details, callback) => callback({ redirectURL: "http://updates.invalid/probe" }));
  await testAppProxy();appNetworkSession().webRequest.onBeforeRequest(null);
  checked("real_updater_metadata_and_fixed_github_probe_use_xray");
  appNetworkSession().webRequest.onBeforeRequest({ urls: ["https://github.com/daijro/camoufox/releases/download/*"] }, (_details, callback) => callback({ redirectURL: "http://updates.invalid/failure" }));
  await assert.rejects(() => new CamoufoxBootstrap().ensure(), /HTTP 503/);
  assert.equal(hits.filter(value => value === "TWO/failure").length, 3);await released(instances[1]!.id);
  appNetworkSession().webRequest.onBeforeRequest(null);
  const invalidOutput = join(data, "directory-not-file");await mkdir(invalidOutput);
  await assert.rejects(() => bootstrap.downloadAttempt({ version: "fixture", url: "http://updates.invalid/slow", sha256 }, invalidOutput, false));
  await released(instances[1]!.id);
  checked("failed_camoufox_and_file_write_release_all_body_leases");
  await runtime.disable(instances[1]!.id);
  await assert.rejects(() => appFetch("http://updates.invalid/dead"), /XRAY_NOT_READY/);
  checked("stopped_selected_instance_fails_closed");
  report.phase = "completed";
  report.result = "PASS";
}

async function finish(error?: unknown): Promise<void> {
  if (error) { report.result = "FAIL";report.errorCode = (error as { errorCode?: string; name?: string }).errorCode ?? (error as Error).name; }
  try { await within(closeAppNetwork(), 5000, "COMPONENT_NETWORK_CLOSE_TIMEOUT"); } catch { report.cleanupErrors.push("NETWORK_CLOSE_FAILED"); }
  try { await within(runtime?.closeAll() ?? Promise.resolve(), 6000, "COMPONENT_RUNTIME_CLOSE_TIMEOUT"); } catch { report.cleanupErrors.push("RUNTIME_CLOSE_FAILED"); }
  try { profiles?.close(); } catch { report.cleanupErrors.push("DATABASE_CLOSE_FAILED"); }
  for (const resource of clean.reverse()) {
    try { await within(resource.close(), 6000, "COMPONENT_PEER_CLOSE_TIMEOUT"); } catch { report.cleanupErrors.push("PEER_CLOSE_FAILED"); }
  }
  if (clients.some(value => !value.stopped || !value.cleanupConfirmed) || peerRecords.some(value => !value.stopped)) report.cleanupErrors.push("ACTOR_STOP_UNCONFIRMED");
  if (report.cleanupErrors.length) report.result = "FAIL";
  await writes.catch(() => { report.result = "FAIL";report.cleanupErrors.push("OWNERSHIP_WRITE_FAILED"); });
  await writeFile(output, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ result: report.result, checks: report.checks.length, errorCode: report.errorCode }));
  app.exit(report.result === "PASS" ? 0 : 1);
}
void main().then(() => finish(), error => finish(error));
