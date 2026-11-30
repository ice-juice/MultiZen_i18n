import { createServer, type Socket, type AddressInfo } from "node:net";
import type { ProfileId, ProxyConfig, ProxyEndpoint } from "@multizen/types";
import { normalizeProxyEndpoint, networkError } from "@multizen/types";
import { SocketReader } from "./network/SocketReader";
import { openTunnel } from "./network/openTunnel";

export interface BridgeHandle { port: number; url: string; close(): Promise<void>; }
const byProfile = new Map<ProfileId, Promise<BridgeHandle>>();

/** Legacy entry retained; route-aware callers supply an immutable hop snapshot. */
export async function startBridgeForProfile(profileId: ProfileId, upstream: ProxyConfig | readonly ProxyEndpoint[]): Promise<string> {
  let pending = byProfile.get(profileId);
  if (!pending) {
    pending = startRouteBridge(Array.isArray(upstream) ? upstream : [upstream as ProxyConfig]);
    byProfile.set(profileId, pending);
  }
  try {
    const bridge = await pending;
    if (byProfile.get(profileId) !== pending) { await bridge.close(); throw networkError("NETWORK_ABORTED"); }
    return bridge.url;
  } catch (error) {
    if (byProfile.get(profileId) === pending) byProfile.delete(profileId);
    throw error;
  }
}
export async function stopBridgeForProfile(profileId: ProfileId): Promise<void> {
  const pending = byProfile.get(profileId);
  if (!pending) return;
  byProfile.delete(profileId);
  const bridge = await pending.catch(() => null);
  await bridge?.close();
}
export async function stopAllBridges(): Promise<void> { await Promise.all([...byProfile.keys()].map(stopBridgeForProfile)); }

/** Each browser connection gets its own upstream socket. Drafts/checks create
 * separate short-lived bridges without replacing any live profile bridge. */
export async function startRouteBridge(hops: readonly ProxyEndpoint[], options: { timeoutMs?: number; assertRoute?:()=>void; signal?:AbortSignal; acquireConnection?:()=>{release():void;assert():void;signal:AbortSignal} } = {}): Promise<BridgeHandle> {
  if (!hops.length || hops.length > 2) throw networkError("NETWORK_INVALID");
  const snapshot = hops.map(normalizeProxyEndpoint);
  const sockets = new Set<Socket>();
  const establishing = new Set<AbortController>();
  let closing: Promise<void> | undefined;
  const server = createServer(client => {
    if (closing) { client.destroy(); return; }
    let lease:ReturnType<NonNullable<typeof options.acquireConnection>>|undefined;
    try { options.assertRoute?.();lease=options.acquireConnection?.(); }catch{client.destroy();return;}
    const invalidate=():void=>{client.destroy();};lease?.signal.addEventListener("abort",invalidate,{once:true});
    client.once("close",()=>{lease?.signal.removeEventListener("abort",invalidate);lease?.release();});
    sockets.add(client);
    client.on("error", () => {});
    client.once("close", () => sockets.delete(client));
    const abort = new AbortController();
    establishing.add(abort);
    const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? 15_000);
    const onAbort = (): void => { client.destroy(); };
    const onClose = (): void => abort.abort();
    abort.signal.addEventListener("abort", onAbort, { once: true });
    client.once("close", onClose);
    void serve(client, snapshot, abort.signal, sockets, options.timeoutMs,()=>{options.assertRoute?.();lease?.assert();}).catch(() => {
      if (!client.destroyed) { client.end(reply(5)); client.destroySoon(); }
    }).finally(() => {
      clearTimeout(timer); establishing.delete(abort);
      abort.signal.removeEventListener("abort", onAbort); client.off("close", onClose);
    });
  });
  await new Promise<void>((resolve, reject) => {
    const fail = (error: Error): void => { server.close(); reject(error); };
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => { server.off("error", fail); resolve(); });
  });
  server.on("error", () => { /* individual sockets fail closed */ });
  const port = (server.address() as AddressInfo).port;
  const handle:BridgeHandle = {
    port, url: `socks5://127.0.0.1:${port}`,
    close() {
      options.signal?.removeEventListener("abort",invalidateAll);
      if (!closing) {
        closing = new Promise<void>((resolve, reject) => {
          for (const controller of establishing) controller.abort();
          for (const socket of sockets) socket.destroy();
          sockets.clear();
          server.close(error => error ? reject(error) : resolve());
        });
      }
      return closing;
    },
  };
  const invalidateAll=():void=>{void handle.close();};
  options.signal?.addEventListener("abort",invalidateAll,{once:true});
  if(options.signal?.aborted)await handle.close();
  return handle;
}

function reply(code: number): Buffer { return Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]); }

async function serve(client: Socket, route: readonly ProxyEndpoint[], signal: AbortSignal, sockets: Set<Socket>, timeoutMs?: number, assertRoute?:()=>void): Promise<void> {
  client.setNoDelay(true);
  const reader = new SocketReader(client);
  let upstream: Socket | undefined;
  try {
    const greeting = await reader.read(2);
    if (greeting[0] !== 5 || !greeting[1]) throw new Error("Invalid SOCKS greeting");
    const methods = await reader.read(greeting[1]);
    if (!methods.includes(0)) { client.end(Buffer.from([5, 255])); reader.detach(); return; }
    client.write(Buffer.from([5, 0]));
    const header = await reader.read(4);
    if (header[0] !== 5 || header[2] !== 0) throw new Error("Invalid SOCKS request");
    if (header[1] !== 1) { client.end(reply(7)); reader.detach(); return; }
    let host: string;
    if (header[3] === 1) host = [...await reader.read(4)].join(".");
    else if (header[3] === 3) {
      const size = (await reader.read(1))[0]!;
      if (!size) throw new Error("Empty SOCKS destination");
      host = (await reader.read(size)).toString("ascii");
    } else if (header[3] === 4) {
      const bytes = await reader.read(16);
      host = Array.from({ length: 8 }, (_, index) => bytes.readUInt16BE(index * 2).toString(16)).join(":");
    } else { client.end(reply(8)); reader.detach(); return; }
    const port = (await reader.read(2)).readUInt16BE(0);
    upstream = await openTunnel(route, { host, port }, { signal, timeoutMs, assertRoute });
    if (signal.aborted || client.destroyed) { upstream.destroy(); throw new Error("Closed client"); }
    sockets.add(upstream);
    const peer = upstream;
    const cleanup = (): void => { client.destroy(); peer.destroy(); sockets.delete(peer); };
    client.once("error", cleanup); client.once("close", cleanup);
    peer.once("error", cleanup); peer.once("close", cleanup);
    client.write(reply(0));
    reader.detach();
    client.pipe(peer); peer.pipe(client);
  } catch (error) {
    upstream?.destroy(); reader.detach(); throw error;
  }
}
