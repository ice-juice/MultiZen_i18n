import type { VlessNode } from "@multizen/types";
export function xrayConfig(node: VlessNode, port: number): object {
  const c = node.vless;
  return {
    log: { loglevel: "none", access: "none", error: "none" },
    inbounds: [
      { listen: "127.0.0.1", port, protocol: "socks", settings: { auth: "noauth", udp: false } },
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
