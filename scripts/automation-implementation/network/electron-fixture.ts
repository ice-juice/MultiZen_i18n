/** Real Electron HTTPS/CONNECT fixture. All destinations terminate on loopback;
 * no user profiles, external service, real credential or system proxy setting. */
import assert from "node:assert/strict";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import { X509Certificate } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, session } from "electron";
import * as electronUpdater from "electron-updater";
import { appFetch, appNetworkSession, applyAppProxy, applicationNetworkState, closeAppNetwork,
  setAppProxyCatalogResolver, setAppXrayRuntime } from "../../../apps/desktop/src/main/AppNetwork";
import { JevTransport, JEV_ENDPOINT, JEV_MODEL } from "../../../packages/browser-automation/src/jev/JevTransport";
import type { VlessRuntimeService } from "../../../apps/desktop/src/main/xray/VlessRuntimeService";

const data = process.env.MULTIZEN_AUTOMATION_NETWORK_DATA!;
const fixtureRoot = process.env.MULTIZEN_AUTOMATION_NETWORK_FIXTURE_ROOT!;
const output = process.env.MULTIZEN_AUTOMATION_NETWORK_OUTPUT!;
assert.ok(data && fixtureRoot && output);
app.setPath("userData", data); app.setPath("sessionData", data);
app.commandLine.appendSwitch("host-resolver-rules", "MAP api.typesafe.ai ~NOTFOUND");
app.commandLine.appendSwitch("disable-background-networking");
const checks: string[] = [];
const sockets = new Set<Socket>();
const heldResponses: ServerResponse[] = [];
let mode: "success" | "unauthorized" | "partial" = "success";
let requestCount = 0;
let directCount = 0;
let partialReady: (() => void) | undefined;
const destinations: string[] = [];
let origin: ReturnType<typeof createHttpsServer>;
let proxy: ReturnType<typeof createHttpServer>;
let direct: ReturnType<typeof createHttpServer>;

function own(server: ReturnType<typeof createHttpServer> | ReturnType<typeof createHttpsServer>) {
  server.on("connection", socket => { sockets.add(socket); socket.on("error", () => {}); socket.once("close", () => sockets.delete(socket)); });
}
async function listen(server: ReturnType<typeof createHttpServer> | ReturnType<typeof createHttpsServer>): Promise<number> {
  own(server); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}
function context(timeoutMs = 3000) {
  const network = applicationNetworkState();
  return { apiKey: "synthetic-electron-jev-key", configurationRevision: network.revision, credentialRevision: "synthetic-credential-v1",
    signal: network.signal, deadline: Date.now() + timeoutMs, beforeRequest: () => {} };
}
const questions = { connected: { type: "choice", instructions: "Synthetic local connection fixture.", criteria: { ready: "local fixture ready" } } };

async function main() {
  const cert = await readFile(join(fixtureRoot, "network-test-cert.pem"));
  const key = await readFile(join(fixtureRoot, "network-test-key.pem"));
  const fingerprint = new X509Certificate(cert).fingerprint256;
  origin = createHttpsServer({ cert, key }, (req, res) => {
    if (req.url === "/download") {
      res.writeHead(200, { "content-type": "application/octet-stream", "x-content-type-options": "nosniff" });
      res.write("first-"); heldResponses.push(res); return;
    }
    requestCount++;
    assert.equal(req.method, "POST"); assert.equal(req.url, "/v1/systemone");
    assert.equal(req.headers.authorization, "Bearer synthetic-electron-jev-key");
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(body.model, JEV_MODEL); assert.equal(body.questions.connected.type, "choice");
      if (mode === "unauthorized") { res.writeHead(401); res.end("synthetic authorization failure"); return; }
      res.writeHead(200, { "content-type": "application/json", "x-content-type-options": "nosniff" });
      if (mode === "partial") { res.flushHeaders(); res.write('{"answers":'); heldResponses.push(res); partialReady?.(); return; }
      res.end(JSON.stringify({ answers: { connected: { choice: "ready", probabilities: { ready: 1 } } } }));
    });
  });
  const originPort = await listen(origin);
  proxy = createHttpServer((_req, res) => { res.writeHead(502); res.end("CONNECT only"); });
  proxy.on("connect", (request, rawClient, head) => {
    const client = rawClient as Socket; client.on("error", () => {});
    destinations.push(request.url ?? "");
    if (request.url !== "api.typesafe.ai:443") { client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); return; }
    const peer = connect({ host: "127.0.0.1", port: originPort });
    sockets.add(peer); peer.on("error", () => client.destroy()); peer.once("close", () => sockets.delete(peer));
    peer.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) peer.write(head); client.pipe(peer); peer.pipe(client);
    });
    client.once("close", () => peer.destroy()); peer.once("close", () => client.destroy());
  });
  const proxyPort = await listen(proxy);
  direct = createHttpServer((_req, res) => { directCount++; res.end("direct-local"); });
  const directPort = await listen(direct);
  await app.whenReady();
  function trustOnlyFixture() {
    appNetworkSession().setCertificateVerifyProc((request, callback) => {
      let pinned = false;
      try { pinned = request.hostname === "api.typesafe.ai" && new X509Certificate(request.certificate.data).fingerprint256 === fingerprint; } catch { /* fail closed */ }
      callback(pinned ? 0 : -2);
    });
  }

  await applyAppProxy({ appProxyMode: "manual", appProxyUrl: `http://127.0.0.1:${proxyPort}` });
  trustOnlyFixture();
  assert.equal(appNetworkSession(), electronUpdater.autoUpdater.netSession);
  assert.notEqual(appNetworkSession(), session.defaultSession);
  const transport = new JevTransport(appFetch);
  assert.equal((await transport.request({ sample: "local" }, questions, context())).answers.connected != null, true);
  assert.ok(destinations.includes("api.typesafe.ai:443"));
  checks.push("real JevTransport POST uses the exact updater session through local HTTPS CONNECT, with pinned fixture certificate");

  setAppProxyCatalogResolver(() => ({ type: "http", host: "127.0.0.1", port: proxyPort }));
  await applyAppProxy({ appProxyMode: "catalog", appProxyUrl: "", appProxyId: "synthetic-catalog-entry" });
  await transport.request({}, questions, context());
  checks.push("catalog route is reused by real JevTransport without a separate proxy field");

  mode = "unauthorized";
  await assert.rejects(transport.request({}, questions, context()), (error: any) => error.code === "JEV_AUTH_FAILED");
  const rejectedCount = requestCount;
  await applyAppProxy({ appProxyMode: "manual", appProxyUrl: `http://127.0.0.1:${proxyPort}` });
  await assert.rejects(transport.request({}, questions, context()), (error: any) => error.code === "JEV_AUTH_FAILED");
  assert.equal(requestCount, rejectedCount);
  mode = "success";
  await transport.request({}, questions, { ...context(), credentialRevision: "synthetic-credential-v2" });
  checks.push("HTTP 401 blocks the credential across a network revision; a new credential revision restores requests");

  const download = await appFetch("https://api.typesafe.ai/download", { signal: AbortSignal.timeout(5000) });
  const downloadBody = download.text();
  mode = "partial";
  let ready!: () => void; const partial = new Promise<void>(resolve => { ready = resolve; }); partialReady = ready;
  const switching = new JevTransport(appFetch).request({}, questions, context());
  const switchingResult = switching.then(() => "unexpected-success", (error: any) => error.code);
  await partial;
  await applyAppProxy({ appProxyMode: "direct", appProxyUrl: "" });
  assert.equal(await switchingResult, "CANCELLED");
  heldResponses[0]!.end("complete");
  assert.equal(await downloadBody, "first-complete");
  assert.equal(await (await appFetch(`http://127.0.0.1:${directPort}/direct`)).text(), "direct-local");
  checks.push("changing the application route cancels the Jev request while an existing unrelated download completes; direct mode reaches only the local fixture");

  const generationController = new AbortController(); let leases = 0; let acquired = 0; let released = 0;
  const runtime = {
    inspect: () => ({ generation: "synthetic-route-1", signal: generationController.signal, endpoint: { type: "http", host: "127.0.0.1", port: proxyPort } }),
    acquire: () => {
      leases++; acquired++; let done = false;
      return { signal: generationController.signal, assert: () => generationController.signal.throwIfAborted(),
        release: () => { if (!done) { done = true; leases--; released++; } } };
    },
  };
  setAppXrayRuntime(runtime as unknown as VlessRuntimeService);
  await applyAppProxy({ appProxyMode: "xray", appProxyUrl: "", appXrayInstanceId: "synthetic-xray" });
  trustOnlyFixture(); mode = "success";
  await new JevTransport(appFetch).request({}, questions, context());
  assert.equal(leases, 0); assert.equal(acquired, 1); assert.equal(released, 1);
  assert.notEqual(appNetworkSession(), electronUpdater.autoUpdater.netSession);
  checks.push("real route bridge and isolated Xray session carry the HTTPS request and release its body lease (runtime generation is a test double)");

  mode = "partial";
  await assert.rejects(new JevTransport(appFetch, { requestTimeoutMs: 1000 }).request({}, questions, context(400)),
    (error: any) => error.code === "JEV_NETWORK_UNAVAILABLE");
  assert.equal(leases, 0); assert.equal(acquired, released);
  checks.push("real streamed response-body deadline cancels I/O and releases the Xray session lease");

  generationController.abort();
  assert.equal(applicationNetworkState().available, false);
  await assert.rejects(appFetch(`http://127.0.0.1:${directPort}/must-not-fallback`), (error: any) => error.errorCode === "XRAY_NOT_READY");
  assert.equal(directCount, 1);
  checks.push("revoking the selected generation fails closed without direct fallback");

  await applyAppProxy({ appProxyMode: "system", appProxyUrl: "" });
  assert.equal(applicationNetworkState().available, true);
  assert.equal(appNetworkSession(), electronUpdater.autoUpdater.netSession);
  checks.push("system mode restores the application's updater session without modifying OS proxy configuration; no external system-route request is made");

  const report = { result: "PASS", capturedUtc: new Date().toISOString(), electron: process.versions.electron,
    node: process.versions.node, checks, requestCount,
    acceptedDestinations: [...new Set(destinations.filter(destination => destination === "api.typesafe.ai:443"))],
    blockedDestinations: [...new Set(destinations.filter(destination => destination !== "api.typesafe.ai:443"))],
    boundaries: ["the proxy only accepts api.typesafe.ai:443 and terminates it at the loopback HTTPS fixture; all other CONNECT destinations are denied",
      "only the exact fixture certificate is trusted in the isolated Electron session",
      "no real Jev inference, paid request, user profile or installed application is used",
      "real bridge/session I/O; Xray daemon generation and leases use a test double",
      "system mode configuration only; manual/catalog/Xray HTTPS requests and direct localhost fetch are exercised"] };
  await writeFile(output, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(report, null, 2));
}

async function cleanup() {
  await closeAppNetwork().catch(() => {});
  for (const response of heldResponses) response.destroy();
  for (const socket of sockets) socket.destroy();
  await Promise.all([origin, proxy, direct].filter(Boolean).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
}
main().then(async () => { await cleanup(); app.exit(0); }).catch(async error => {
  console.error(error); await cleanup(); app.exit(1);
});
