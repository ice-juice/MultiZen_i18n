import { Agent } from "node:https";
import { connect as tlsConnect, type ConnectionOptions } from "node:tls";
import type { Duplex } from "node:stream";
import type { ProxyEndpoint } from "@multizen/types";
import { openTunnel } from "./openTunnel";

/** Geo probes and diagnostic HTTPS requests use exactly the browser's hop list. */
export class RouteHttpsAgent extends Agent {
  constructor(private readonly hops: readonly ProxyEndpoint[], private readonly signal: AbortSignal,private readonly assertRoute?:()=>void) { super({ keepAlive: false }); }
  override createConnection(options: ConnectionOptions & { host?: string; port?: number }, callback: (error: Error | null, stream: Duplex) => void): undefined {
    const host = options.servername || options.host || "";
    void openTunnel(this.hops, { host, port: Number(options.port || 443) }, { signal: this.signal,assertRoute:this.assertRoute }).then(socket => {
      if (this.signal.aborted) { socket.destroy(); throw new Error("Probe cancelled"); }
      const tls = tlsConnect({ socket, servername: host, rejectUnauthorized: true, minVersion: "TLSv1.2" });
      const abort = (): void => { tls.destroy(new Error("Probe cancelled")); };
      this.signal.addEventListener("abort", abort, { once: true });
      tls.once("close", () => this.signal.removeEventListener("abort", abort));
      callback(null, tls);
    }).catch(error => callback(error as Error, undefined as unknown as Duplex));
    return undefined;
  }
}
