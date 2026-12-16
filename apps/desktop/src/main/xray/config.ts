import type { VlessNode } from "@multizen/types";
export type XrayInbound = { entryProtocol: "socks5"; port: number } | { entryProtocol: "http"; udsPath: string };
export function xrayConfig(node: VlessNode, inbound: XrayInbound | number): object {
  const c = node.vless;
  const entry = typeof inbound === "number" ? { entryProtocol: "socks5" as const, port: inbound } : inbound;
  return {
    log: { loglevel: "none", access: "none", error: "none" },
    inbounds: [
      entry.entryProtocol === "http"
        ? { listen: `${entry.udsPath},0600`, protocol: "http", settings: { allowTransparent: false } }
        : { listen: "127.0.0.1", port: entry.port, protocol: "socks", settings: { auth: "noauth", udp: false } },
    ],
    outbounds: [
      {
        tag: "node",
        protocol: "vless",
        settings: {
          vnext: [
            {
              address: node.host,
              port: node.port,
              users: [{ id: node.uuid, encryption: "none", flow: c.flow }],
            },
          ],
        },
        streamSettings: {
          network: c.transport === "tcp" ? "raw" : "ws",
          security: c.security,
          ...(c.security === "reality"
            ? {
                realitySettings: {
                  serverName: c.serverName,
                  fingerprint: c.fingerprint,
                  password: c.publicKey,
                  shortId: c.shortId,
                  ...(c.spiderX !== undefined ? { spiderX: c.spiderX } : {}),
                },
              }
            : {
                tlsSettings: {
                  serverName: c.serverName,
                  fingerprint: c.fingerprint,
                  alpn: c.alpn,
                  minVersion: "1.2",
                },
              }),
          ...(c.transport === "ws" ? { wsSettings: { host: c.wsHost, path: c.wsPath } } : {}),
        },
      },
    ],
  };
}
