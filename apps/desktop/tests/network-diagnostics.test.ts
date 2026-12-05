import { afterEach, expect, it } from "vitest";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createTcpServer, type Socket } from "node:net";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { diagnoseRoute, diagnosticUrl } from "../src/main/network/diagnoseRoute";
import { proxyFixture, fixtureCert, type FixtureServer } from "./fixtures/networkServers";
import type { ProxyEndpoint } from "@multizen/types";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function proxy(type: "http" | "socks5", opts: Parameters<typeof proxyFixture>[1]) {
  const fixture = await proxyFixture(type, opts); cleanup.push(() => fixture.close()); return fixture;
}
async function origin(status = 200, hang = false, untrusted = false) {
  const sockets = new Set<Socket>();
  const server = createHttpsServer({ cert: untrusted ? readFileSync(fileURLToPath(new URL("./fixtures/network-untrusted-cert.pem", import.meta.url))) : readFileSync(fixtureCert),
    key: readFileSync(fileURLToPath(new URL("./fixtures/network-test-key.pem", import.meta.url))) }, (_req, res) => { if (hang) return; res.writeHead(status); res.end("fixture response"); });
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => { sockets.forEach(socket => socket.destroy()); await new Promise<void>(resolve => server.close(() => resolve())); });
  return (server.address() as { port: number }).port;
}
const endpoint = (fixture: FixtureServer): ProxyEndpoint => ({ type: "socks5", host: "127.0.0.1", port: fixture.port });
const run = (hops: ProxyEndpoint[], timeoutMs = 1000) => diagnoseRoute(hops, "connectivity", { scope: "draft", routeMode: "chain", testUrl: new URL("https://localhost/"), timeoutMs });

it("reports actual chain stages, keeps names remote and excludes credentials/addresses/body", async () => {
  const port = await origin();
  const exit = await proxy("socks5", { auth: { username: "secret-user", password: "secret-pass" }, route: dest => dest.host === "localhost" ? { host: "127.0.0.1", port } : null });
  const front = await proxy("http", { route: dest => dest.host === "exit.invalid" ? { host: "127.0.0.1", port: exit.port } : null });
  const report = await run([{ type: "http", host: "127.0.0.1", port: front.port }, { type: "socks5", host: "exit.invalid", port: 1080, username: "secret-user", password: "secret-pass" }]);
  expect(report.status).toBe("passed"); expect(report.httpStatus).toBe(200);
  expect(report.steps.map(step => [step.phase, step.status])).toEqual([["entryDns", "skipped"], ["entryTcp", "passed"], ["upstreamConnect", "passed"], ["exitConnect", "passed"], ["targetTls", "passed"], ["http", "passed"], ["response", "passed"]]);
  expect(exit.attempts).toEqual([{ host: "localhost", port: 443 }]);
  expect(report.dnsLeakMeasured).toBe(false);
  for (const secret of ["secret-user", "secret-pass", "exit.invalid", "127.0.0.1", "fixture response"]) expect(JSON.stringify(report)).not.toContain(secret);
});
it("distinguishes target TLS failures from remote proxy connection failure", async () => {
  const denied = await proxy("socks5", { route: () => null });
  expect((await run([endpoint(denied)])).steps.at(-1)).toMatchObject({ phase: "exitConnect", code: "CONNECT_FAILED" });
  const port = await origin(200, false, true);
  const allowed = await proxy("socks5", { route: () => ({ host: "127.0.0.1", port }) });
  expect((await run([endpoint(allowed)])).steps.at(-1)).toMatchObject({ phase: "targetTls", code: "TLS_FAILED" });
});
it("classifies HTTP service errors without claiming DNS failure", async () => {
  const port = await origin(503); const p = await proxy("socks5", { route: () => ({ host: "127.0.0.1", port }) });
  const report = await run([endpoint(p)]);
  expect(report).toMatchObject({ status: "failed", httpStatus: 503, dnsLeakMeasured: false });
  expect(report.steps.at(-1)).toMatchObject({ phase: "http", code: "HTTP_STATUS" });
});
it("bounds a stalled response and closes the proxy connection", async () => {
  const port = await origin(200, true); const p = await proxy("socks5", { route: () => ({ host: "127.0.0.1", port }) });
  const report = await run([endpoint(p)], 250);
  expect(report.steps.at(-1)).toMatchObject({ phase: "http", code: "TIMEOUT" });
  expect(report.durationMs).toBeLessThan(1500);
});
it("reports authentication failure without exposing the credential", async () => {
  const p = await proxy("socks5", { auth: { username: "private", password: "secret" }, route: () => null });
  const report = await run([{ ...endpoint(p), username: "private", password: "wrong" }]);
  expect(report.steps.at(-1)).toMatchObject({ phase: "exitConnect", code: "AUTH_FAILED" });
  expect(JSON.stringify(report)).not.toContain("private");
});
it("classifies local DNS failure before TCP and never retries directly", async () => {
  const report = await run([{ type: "socks5", host: "not-a-proxy.invalid", port: 1080 }], 5000);
  expect(report.steps.at(-1)).toMatchObject({ phase: "entryDns", status: "failed" });
  expect(report.steps.some(step => step.phase === "targetTls")).toBe(false);
});
it("reports a refused local TCP entry separately", async () => {
  const reserve = createTcpServer(); await new Promise<void>(resolve => reserve.listen(0, "127.0.0.1", resolve));
  const port = (reserve.address() as { port: number }).port; await new Promise<void>(resolve => reserve.close(() => resolve()));
  const report = await run([{ type: "socks5", host: "127.0.0.1", port }]);
  expect(report.steps.at(-1)).toMatchObject({ phase: "entryTcp", code: "CONNECT_FAILED" });
});
it("rejects arbitrary IPC target URLs", () => {
  expect(() => diagnosticUrl("http://localhost/private" as any)).toThrow("NETWORK_INVALID");
  expect(diagnosticUrl("ping0Probe").hostname).toMatch(/^r-\d+-\d+\.d\.ping0\.cc$/);
});
