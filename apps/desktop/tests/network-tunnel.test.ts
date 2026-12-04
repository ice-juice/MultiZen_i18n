import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { connect, createServer, Socket } from "node:net";
import { once } from "node:events";
import { SocksClient } from "socks";
import type { ProxyEndpoint, ProxyProtocol } from "@multizen/types";
import { openTunnel } from "../src/main/network/openTunnel";
import { startRouteBridge, startBridgeForProfile, stopAllBridges } from "../src/main/socks5Bridge";
import { echoFixture, proxyFixture, type FixtureServer } from "./fixtures/networkServers";

const servers: FixtureServer[] = [];
const sockets: Socket[] = [];
const bridges: { close(): Promise<void> }[] = [];
async function own<T extends FixtureServer>(value: Promise<T>): Promise<T> { const result = await value; servers.push(result); return result; }
function pendingHandshakeClose(socket: Socket) {
  let stopping = false;
  const unexpected: Error[] = [];
  const closed = new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      // Destroying an unfinished handshake may produce RST on macOS. An error
      // is not proof of closure, and only this explicitly requested stop may
      // accept ECONNRESET; events.once(socket, "close") rejects on every error.
      if (!stopping || error.code !== "ECONNRESET") unexpected.push(error);
    };
    socket.on("error", onError);
    socket.once("close", () => {
      socket.off("error", onError);
      if (!stopping) reject(new Error("Pending handshake closed before bridge stop"));
      else if (unexpected.length) reject(unexpected[0]);
      else resolve();
    });
  });
  return { closed, beginStop: () => { stopping = true; } };
}
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await stopAllBridges();
  await Promise.all(bridges.splice(0).map(b => b.close()));
  await Promise.all(servers.splice(0).reverse().map(s => s.close()));
});
async function exchange(socket: Socket, payload = randomBytes(96 * 1024)): Promise<Buffer> {
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let received = 0;
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("Fixture exchange timeout")); }, 4000);
    socket.on("error", error => { clearTimeout(timer); reject(error); });
    socket.on("data", data => { chunks.push(data); received += data.length; if (received >= payload.length) { clearTimeout(timer); resolve(Buffer.concat(chunks)); } });
    socket.resume(); socket.write(payload);
  }).then(data => { expect(data).toEqual(payload); return data as Buffer; });
}
async function chain(aType: ProxyProtocol, bType: "http" | "socks5", auth: boolean, fragment = false) {
  const target = await own(echoFixture());
  const b = await own(proxyFixture(bType, { fragment, auth: auth ? { username: "user", password: "pass" } : undefined,
    route: address => address.host === "target.invalid" && address.port === 443 ? { host: "127.0.0.1", port: target.port } : null }));
  const a = await own(proxyFixture(aType, { fragment, route: address => address.host === "exit.invalid" && address.port === 1080 ? { host: "127.0.0.1", port: b.port } : null }));
  const hops: ProxyEndpoint[] = [
    { type: aType, host: "127.0.0.1", port: a.port },
    { type: bType, host: "exit.invalid", port: 1080, ...(auth ? { username: "user", password: "pass" } : {}) },
  ];
  return { hops, a, b, target };
}
describe("real two-hop proxy tunnels", () => {
  for (const aType of ["http", "https", "socks5"] as const) for (const bType of ["http", "socks5"] as const) for (const auth of [false, true]) {
    it(`${aType} A -> ${bType} B (${auth ? "authenticated" : "anonymous"}) forwards domains remotely and payload intact`, async () => {
      const { hops, a, b } = await chain(aType, bType, auth);
      const socket = await openTunnel(hops, { host: "target.invalid", port: 443 });
      await exchange(socket);
      expect(a.attempts).toEqual([{ host: "exit.invalid", port: 1080 }]);
      expect(b.attempts).toEqual([{ host: "target.invalid", port: 443 }]);
    });
  }
  it("browser-facing SOCKS5 bridge uses the same full chain and tolerates fragmented handshakes", async () => {
    const { hops, a, b } = await chain("http", "socks5", true, true);
    const bridge = await startRouteBridge(hops); bridges.push(bridge);
    const { socket } = await SocksClient.createConnection({ proxy: { host: "127.0.0.1", port: bridge.port, type: 5 }, command: "connect", destination: { host: "target.invalid", port: 443 } });
    await exchange(socket);
    expect(a.attempts[0]?.host).toBe("exit.invalid"); expect(b.attempts[0]?.host).toBe("target.invalid");
  });
  it.each(["http", "socks5"] as const)("classifies wrong %s B credentials and never bypasses B", async type => {
    const { hops, b, target } = await chain("socks5", type, true);
    hops[1]!.password = "wrong";
    await expect(openTunnel(hops, { host: "127.0.0.1", port: target.port })).rejects.toMatchObject({ errorCode: "NETWORK_EXIT_AUTH_FAILED", stage: "exit" });
    expect(b.attempts).toHaveLength(0); expect(target.connections.size).toBe(0);
  });
  it("does not fall back to a reachable origin when A refuses", async () => {
    const origin = await own(echoFixture());
    const a = await own(proxyFixture("http", { route: () => null }));
    await expect(openTunnel([{ type: "http", host: "127.0.0.1", port: a.port }, { type: "socks5", host: "127.0.0.1", port: origin.port }], { host: "127.0.0.1", port: origin.port })).rejects.toMatchObject({ stage: "upstream" });
    expect(origin.connections.size).toBe(0);
  });
  it("enforces a total handshake timeout and explicit cancellation", async () => {
    const a = await own(proxyFixture("http", { route: () => null, hang: true }));
    const route: ProxyEndpoint[] = [{ type: "http", host: "127.0.0.1", port: a.port }];
    await expect(openTunnel(route, { host: "target.invalid", port: 443 }, { timeoutMs: 80 })).rejects.toMatchObject({ errorCode: "NETWORK_TIMEOUT" });
    const controller = new AbortController();
    const pending = openTunnel(route, { host: "target.invalid", port: 443 }, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ errorCode: "NETWORK_ABORTED" });
  });
  it("single proxies and direct TCP still work", async () => {
    const origin = await own(echoFixture());
    await exchange(await openTunnel([], { host: "127.0.0.1", port: origin.port }));
    const a = await own(proxyFixture("http", { route: () => ({ host: "127.0.0.1", port: origin.port }) }));
    await exchange(await openTunnel([{ type: "http", host: "127.0.0.1", port: a.port }], { host: "single.invalid", port: 80 }));
  });
  it.each(["untrusted", "wrong-host"] as const)("rejects HTTPS proxy with %s certificate", async certificate => {
    const a = await own(proxyFixture("https", { certificate, route: () => null }));
    await expect(openTunnel([{ type: "https", host: "127.0.0.1", port: a.port }], { host: "target.invalid", port: 443 })).rejects.toMatchObject({ errorCode: "NETWORK_EXIT_TLS_FAILED" });
    expect(a.attempts).toHaveLength(0);
  });
  it("forwards IPv6 targets using SOCKS5 address type 4", async () => {
    const origin = await own(echoFixture("::1"));
    const a = await own(proxyFixture("socks5", { route: target => target.host === "0:0:0:0:0:0:0:1" ? { host: "::1", port: origin.port } : null }));
    await exchange(await openTunnel([{ type: "socks5", host: "127.0.0.1", port: a.port }], { host: "::1", port: origin.port }));
    expect(a.attempts[0]?.host).toBe("0:0:0:0:0:0:0:1");
  });
  it("preserves server bytes arriving with the HTTP CONNECT response", async () => {
    const origin = await own(echoFixture("127.0.0.1", "HELLO"));
    const a = await own(proxyFixture("http", { route: () => ({ host: "127.0.0.1", port: origin.port }) }));
    const socket = await openTunnel([{ type: "http", host: "127.0.0.1", port: a.port }], { host: "target.invalid", port: 80 }); sockets.push(socket);
    const data = once(socket, "data"); socket.resume();
    expect((await data)[0].toString()).toBe("HELLO");
  });
  it("rejects clients that did not offer the local bridge's authentication method", async () => {
    const a = await own(proxyFixture("http", { route: () => null }));
    const bridge = await startRouteBridge([{ type: "http", host: "127.0.0.1", port: a.port }]); bridges.push(bridge);
    const socket = connect({ host: "127.0.0.1", port: bridge.port }); sockets.push(socket);
    await once(socket, "connect"); const response = once(socket, "data"); socket.write(Buffer.from([5, 1, 2]));
    expect((await response)[0]).toEqual(Buffer.from([5, 255]));
    expect(a.attempts).toHaveLength(0);
  });
  it("closing one of two bridges does not terminate the other bridge's tunnel", async () => {
    const { hops } = await chain("socks5", "http", false);
    const [first, second] = await Promise.all([startRouteBridge(hops), startRouteBridge(hops)]); bridges.push(first, second);
    expect(first.port).not.toBe(second.port);
    const { socket } = await SocksClient.createConnection({ proxy: { host: "127.0.0.1", port: second.port, type: 5 }, command: "connect", destination: { host: "target.invalid", port: 443 } });
    await first.close(); await exchange(socket);
  });
  it("deduplicates bridge start and closes pending client handshakes on stop", async () => {
    const a = await own(proxyFixture("http", { route: () => null }));
    const upstream: ProxyEndpoint = { type: "http", host: "127.0.0.1", port: a.port };
    const [first, second] = await Promise.all([startBridgeForProfile("same", [upstream]), startBridgeForProfile("same", [upstream])]);
    expect(first).toBe(second);
    const port = Number(new URL(first).port);
    const socket = connect({ host: "127.0.0.1", port }); sockets.push(socket);
    await once(socket, "connect"); const observation = pendingHandshakeClose(socket);
    observation.beginStop();
    await Promise.all([stopAllBridges(), observation.closed]);
    expect(socket.destroyed).toBe(true);
    expect(a.attempts).toHaveLength(0);
    const probe = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        probe.once("error", reject);
        probe.listen({ host: "127.0.0.1", port, exclusive: true }, resolve);
      });
    } finally {
      if (probe.listening) await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
    }
  });
  it("pending-handshake close oracle accepts only stop-phase reset and still requires a close event", async () => {
    const reset = Object.assign(new Error("controlled reset"), { code: "ECONNRESET" });
    for (const beforeStop of [true, false]) {
      const socket = new Socket(), observation = pendingHandshakeClose(socket);
      const error = beforeStop ? reset : Object.assign(new Error("unexpected read failure"), { code: "EIO" });
      if (!beforeStop) observation.beginStop();
      socket.emit("error", error);
      if (beforeStop) observation.beginStop();
      const rejected = expect(observation.closed).rejects.toBe(error);
      socket.emit("close", true); await rejected;
    }
    const socket = new Socket(), observation = pendingHandshakeClose(socket);
    let completed = false;
    const closed = observation.closed.then(() => { completed = true; });
    observation.beginStop(); socket.emit("error", reset);
    await Promise.resolve(); expect(completed).toBe(false);
    socket.emit("close", true); await closed; expect(completed).toBe(true);
  });
});
