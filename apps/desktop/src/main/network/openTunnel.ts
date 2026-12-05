import { connect, isIP, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { SocksClient } from "socks";
import { normalizeProxyEndpoint, networkError } from "@multizen/types";
import type { ProxyEndpoint, DiagnosticPhase } from "@multizen/types";
import { SocketReader } from "./SocketReader";

export interface TunnelTarget { host: string; port: number; }
export interface TunnelOptions { signal?: AbortSignal; timeoutMs?: number; assertRoute?: () => void;
  onPhase?: (phase: DiagnosticPhase, state: "start" | "passed" | "skipped") => void; }
export type TunnelStage = "direct" | "upstream" | "exit";
export class TunnelError extends Error {
  constructor(readonly errorCode: string, readonly stage: TunnelStage) { super(errorCode); }
}

/** Connects first to A, asks A for B, then handshakes B over that SAME socket.
 * Hostnames after the first hop are forwarded, never resolved by this process. */
export async function openTunnel(hops: readonly ProxyEndpoint[], target: TunnelTarget, options: TunnelOptions = {}): Promise<Socket> {
  options.assertRoute?.();
  if (hops.length > 2) throw networkError("NETWORK_INVALID");
  const route = hops.map(normalizeProxyEndpoint);
  const destination = normalizeProxyEndpoint({ type: "socks5", ...target });
  if (route.length === 2) {
    if (route[0]!.username || route[0]!.password) throw networkError("PROXY_UPSTREAM_AUTH_UNSUPPORTED");
    if (route[1]!.type === "https") throw networkError("PROXY_EXIT_HTTPS_UNSUPPORTED");
    if (route[0]!.host === route[1]!.host && route[0]!.port === route[1]!.port) throw networkError("NETWORK_LOOP");
  }
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw networkError("NETWORK_INVALID");
  const abort = new AbortController();
  const deadline = Date.now() + timeoutMs;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; abort.abort(); }, timeoutMs);
  const externalAbort = (): void => abort.abort();
  options.signal?.addEventListener("abort", externalAbort, { once: true });
  if (options.signal?.aborted) abort.abort();
  let socket: Socket | undefined;
  let stage: TunnelStage = route.length > 1 ? "upstream" : route.length ? "exit" : "direct";
  const cancel = (): void => { socket?.destroy(new Error("Tunnel cancelled")); };
  abort.signal.addEventListener("abort", cancel, { once: true });
  try {
    if (abort.signal.aborted) throw new Error("Aborted");
    const first = route[0];
    const address = first ?? destination;
    const phase = options.onPhase ?? (() => {});
    phase("entryDns", isIP(address.host) ? "skipped" : "start");
    if (isIP(address.host)) phase("entryTcp", "start");
    socket = first?.type === "https"
      ? tlsConnect({ host: address.host, port: address.port, servername: isIP(address.host) ? undefined : address.host, rejectUnauthorized: true, minVersion: "TLSv1.2" })
      : connect({ host: address.host, port: address.port });
    socket.once("lookup", error => {
      if (!error) { phase("entryDns", "passed"); phase("entryTcp", "start"); }
    });
    socket.once("connect", () => { phase("entryTcp", "passed"); if (first?.type === "https") phase("proxyTls", "start"); });
    // Keep a benign error listener throughout handoff so cancellation cannot
    // generate an unhandled EventEmitter error after a handshake finishes.
    socket.on("error", ignoreSocketError);
    await new Promise<void>((resolve, reject) => {
      const event = first?.type === "https" ? "secureConnect" : "connect";
      const done = (): void => { socket!.off("error", fail); resolve(); };
      const fail = (error: Error): void => { socket!.off(event, done); reject(error); };
      socket!.once(event, done); socket!.once("error", fail);
    });
    if (first?.type === "https") phase("proxyTls", "passed");
    for (let index = 0; index < route.length; index++) {
      stage = route.length === 2 && index === 0 ? "upstream" : "exit";
      const hop = route[index]!;
      const next = route[index + 1] ?? destination;
      const negotiation = stage === "upstream" ? "upstreamConnect" : "exitConnect";
      phase(negotiation, "start");
      if (abort.signal.aborted) throw new Error("Aborted");
      if (hop.type === "socks5") {
        try {
          const handshake = SocksClient.createConnection({
            existing_socket: socket,
            proxy: { host: hop.host, port: hop.port, type: 5, userId: hop.username, password: hop.password },
            command: "connect", destination: { host: next.host, port: next.port },
            timeout: Math.max(1, deadline - Date.now()),
          });
          socket.resume();
          const result = await handshake;
          socket = result.socket;
        } catch (error) {
          if (/auth|authentication/i.test((error as Error).message)) throw new TunnelError(`NETWORK_${stage.toUpperCase()}_AUTH_FAILED`, stage);
          throw error;
        }
      } else {
        await httpConnect(socket, next, hop, stage);
      }
      phase(negotiation, "passed");
    }
    if (abort.signal.aborted) throw new Error("Aborted");
    socket.setNoDelay(true);
    options.assertRoute?.();
    return socket;
  } catch (error) {
    socket?.destroy();
    if (abort.signal.aborted) throw new TunnelError(timedOut ? "NETWORK_TIMEOUT" : "NETWORK_ABORTED", stage);
    if (error instanceof TunnelError) throw error;
    const raw = error as { code?: string };
    if (/CERT|TLS|SSL/.test(raw.code ?? "")) throw new TunnelError(`NETWORK_${stage.toUpperCase()}_TLS_FAILED`, stage);
    throw new TunnelError(`NETWORK_${stage.toUpperCase()}_CONNECT_FAILED`, stage);
  } finally {
    clearTimeout(timer); options.signal?.removeEventListener("abort", externalAbort);
    abort.signal.removeEventListener("abort", cancel);
  }
}

function ignoreSocketError(): void { /* connection owner observes/cleans up */ }

async function httpConnect(socket: Socket, target: TunnelTarget, hop: ProxyEndpoint, stage: TunnelStage): Promise<void> {
  const authority = `${target.host.includes(":") ? `[${target.host}]` : target.host}:${target.port}`;
  const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
  if (hop.username) lines.push(`Proxy-Authorization: Basic ${Buffer.from(`${hop.username}:${hop.password ?? ""}`).toString("base64")}`);
  const reader = new SocketReader(socket);
  try {
    socket.write([...lines, "Proxy-Connection: keep-alive", "", ""].join("\r\n"));
    const headers = await reader.httpHeaders();
    const status = /^HTTP\/1\.[01]\s+(\d{3})(?:\s|\r)/.exec(headers)?.[1];
    if (status === "407") throw new TunnelError(`NETWORK_${stage.toUpperCase()}_AUTH_FAILED`, stage);
    if (!status?.startsWith("2")) throw new TunnelError(`NETWORK_${stage.toUpperCase()}_CONNECT_FAILED`, stage);
  } finally { reader.detach(); }
}
