/** Independent local protocol peers for tunnel and browser acceptance. No public network. */
import { createServer as createTcpServer, connect, type Socket, type Server as TcpServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ProxyProtocol } from "@multizen/types";

export const fixtureCert = fileURLToPath(new URL("./network-test-cert.pem", import.meta.url));
const fixtureKey = fileURLToPath(new URL("./network-test-key.pem", import.meta.url));
export interface ConnectionAttempt { host: string; port: number; }
export interface FixtureServer { port: number; connections: Set<Socket>; close(): Promise<void>; }

async function listen(server: TcpServer, connections: Set<Socket>, host = "127.0.0.1"): Promise<FixtureServer> {
  server.on("connection", socket => { connections.add(socket); socket.on("error", () => {}); socket.once("close", () => connections.delete(socket)); });
  server.listen(0, host); await once(server, "listening");
  let closing: Promise<void> | undefined;
  return { port: (server.address() as { port: number }).port, connections,
    close: () => closing ??= new Promise<void>((resolve, reject) => { for (const socket of connections) socket.destroy(); server.close(error => error ? reject(error) : resolve()); }) };
}

export async function echoFixture(host = "127.0.0.1", greeting?: string): Promise<FixtureServer> {
  const connections = new Set<Socket>();
  const server = createTcpServer(socket => { if (greeting) socket.write(greeting); socket.pipe(socket); });
  return listen(server, connections, host);
}

export async function proxyFixture(type: ProxyProtocol, opts: {
  route: (request: ConnectionAttempt) => { host: string; port: number } | null;
  auth?: { username: string; password: string };
  hang?: boolean;
  fragment?: boolean;
  certificate?: "untrusted" | "wrong-host";
}): Promise<FixtureServer & { attempts: ConnectionAttempt[] }> {
  const connections = new Set<Socket>();
  const attempts: ConnectionAttempt[] = [];
  async function dial(request: ConnectionAttempt): Promise<Socket> {
    attempts.push(request);
    const target = opts.route(request);
    if (!target) throw new Error("Fixture denies destination");
    const socket = connect(target);
    connections.add(socket); socket.on("error", () => {}); socket.once("close", () => connections.delete(socket));
    await once(socket, "connect"); return socket;
  }
  function pipe(client: Socket, peer: Socket): void {
    client.once("close", () => peer.destroy()); peer.once("close", () => client.destroy());
    client.pipe(peer); peer.pipe(client);
  }
  async function send(socket: Socket, data: Buffer): Promise<void> {
    if (!opts.fragment) { socket.write(data); return; }
    for (const byte of data) { socket.write(Buffer.from([byte])); await new Promise<void>(resolve => setImmediate(resolve)); }
  }
  let server: TcpServer;
  if (type === "socks5") {
    server = createTcpServer(socket => {
      socket.on("error", () => {});
      if (opts.hang) return;
      const reader = new PeerReader(socket);
      void (async () => {
        const hello = await reader.take(2);
        if (hello[0] !== 5) throw new Error("Bad client greeting");
        const methods = await reader.take(hello[1]!);
        const method = opts.auth ? 2 : 0;
        if (!methods.includes(method)) { socket.end(Buffer.from([5, 255])); return; }
        await send(socket, Buffer.from([5, method]));
        if (opts.auth) {
          const auth = await reader.take(2);
          const username = (await reader.take(auth[1]!)).toString();
          const length = (await reader.take(1))[0]!;
          const password = (await reader.take(length)).toString();
          if (auth[0] !== 1 || username !== opts.auth.username || password !== opts.auth.password) { socket.end(Buffer.from([1, 1])); return; }
          await send(socket, Buffer.from([1, 0]));
        }
        const header = await reader.take(4);
        if (header[0] !== 5 || header[1] !== 1 || header[2] !== 0) throw new Error("Bad client request");
        let host: string;
        if (header[3] === 3) host = (await reader.take((await reader.take(1))[0]!)).toString();
        else if (header[3] === 1) host = [...await reader.take(4)].join(".");
        else if (header[3] === 4) { const bytes = await reader.take(16); host = Array.from({ length: 8 }, (_, i) => bytes.readUInt16BE(i * 2).toString(16)).join(":"); }
        else throw new Error("Bad address family");
        const port = (await reader.take(2)).readUInt16BE(0);
        const peer = await dial({ host, port });
        await send(socket, Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
        reader.detach(); pipe(socket, peer);
      })().catch(() => { socket.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])); });
    });
  } else {
    const certificatePath = opts.certificate ? fileURLToPath(new URL(`./network-${opts.certificate}-cert.pem`, import.meta.url)) : fixtureCert;
    const http = type === "https" ? createHttpsServer({ key: readFileSync(fixtureKey), cert: readFileSync(certificatePath) }) : createHttpServer();
    http.on("connect", (request, rawClient, head) => {
      const client = rawClient as Socket;
      client.on("error", () => {});
      if (opts.hang) return;
      if (opts.auth && request.headers["proxy-authorization"] !== `Basic ${Buffer.from(`${opts.auth.username}:${opts.auth.password}`).toString("base64")}`) { client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"); return; }
      void (async () => {
        const url = new URL(`http://${request.url}`);
        const peer = await dial({ host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 80) });
        await send(client, Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n"));
        if (head.length) peer.write(head);
        pipe(client, peer);
      })().catch(() => client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
    });
    server = http;
  }
  return { ...await listen(server, connections), attempts };
}

/** Test-side buffered input, independent of the product's parser. */
class PeerReader {
  private queue = Buffer.alloc(0);
  private wake: (() => void) | undefined;
  private ended = false;
  private readonly onData = (data: Buffer): void => { this.queue = Buffer.concat([this.queue, data]); this.wake?.(); };
  private readonly onClose = (): void => { this.ended = true; this.wake?.(); };
  constructor(private readonly socket: Socket) { socket.on("data", this.onData); socket.on("close", this.onClose); }
  async take(length: number): Promise<Buffer> {
    while (this.queue.length < length) { if (this.ended) throw new Error("Closed test peer"); await new Promise<void>(resolve => { this.wake = resolve; }); }
    const value = this.queue.subarray(0, length); this.queue = this.queue.subarray(length); return value;
  }
  detach(): void { this.socket.pause(); this.socket.off("data", this.onData); this.socket.off("close", this.onClose); if (this.queue.length) this.socket.unshift(this.queue); }
}
