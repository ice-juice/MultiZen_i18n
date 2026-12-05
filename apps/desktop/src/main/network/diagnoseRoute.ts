import { Agent, request } from "node:https";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import type { Socket } from "node:net";
import { randomInt } from "node:crypto";
import { networkError, type DiagnosticPhase, type DiagnosticTarget, type NetworkDiagnosticReport, type ProxyEndpoint } from "@multizen/types";
import { openTunnel } from "./openTunnel";

const targets: Record<DiagnosticTarget, string> = {
  connectivity: "https://www.cloudflare.com/cdn-cgi/trace",
  ping0: "https://ping0.cc/env",
  ping0Probe: "https://d.ping0.cc/probe",
  browserleaks: "https://browserleaks.com/dns",
};
export function diagnosticUrl(target: DiagnosticTarget): URL {
  if (!Object.hasOwn(targets, target)) throw networkError("NETWORK_INVALID");
  return new URL(target === "ping0Probe" ? `https://r-${Date.now()}-${randomInt(1e12, 9e12)}.d.ping0.cc/probe` : targets[target]);
}

/** One request, the exact selected hop list, no provider/direct fallback.
 * URL override is test-only and is never exposed through IPC. */
export async function diagnoseRoute(hops: readonly ProxyEndpoint[], target: DiagnosticTarget, options: {
  scope: NetworkDiagnosticReport["scope"]; routeMode: string; signal?: AbortSignal;
  assertRoute?: () => void; timeoutMs?: number; testUrl?: URL;
}): Promise<NetworkDiagnosticReport> {
  const url = options.testUrl ?? diagnosticUrl(target);
  const started = Date.now();
  const report: NetworkDiagnosticReport = { version: 1, startedAt: new Date(started).toISOString(), durationMs: 0,
    platform: `${process.platform}-${process.arch}`, client: "application-network", target, targetHost: url.hostname,
    scope: options.scope, routeMode: options.routeMode, hopTypes: hops.map(hop => hop.type),
    dns: hops.length ? "proxy" : "system", dnsLeakMeasured: false, status: "failed", steps: [] };
  let active: { phase: DiagnosticPhase; started: number } | undefined;
  const phase = (name: DiagnosticPhase, state: "start" | "passed" | "skipped") => {
    if (state === "start") { active = { phase: name, started: Date.now() }; return; }
    report.steps.push({ phase: name, status: state, durationMs: state === "skipped" ? 0 : Math.max(0, Date.now() - (active?.started ?? Date.now())) });
    active = undefined;
  };
  const controller = new AbortController();
  let timedOut = false, socket: Socket | undefined, secure: TLSSocket | undefined;
  const timeoutMs = options.timeoutMs ?? 20000;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const abort = () => { secure?.destroy(new Error("Diagnostic aborted")); socket?.destroy(new Error("Diagnostic aborted")); };
  signal.addEventListener("abort", abort, { once: true });
  const agent = new Agent({ keepAlive: false });
  try {
    socket = await openTunnel(hops, { host: url.hostname, port: Number(url.port || 443) }, { signal, timeoutMs, assertRoute: options.assertRoute, onPhase: phase });
    if (signal.aborted) throw networkError("NETWORK_ABORTED");
    phase("targetTls", "start");
    secure = tlsConnect({ socket, servername: url.hostname, rejectUnauthorized: true, minVersion: "TLSv1.2" });
    await new Promise<void>((resolve, reject) => { secure!.once("secureConnect", resolve); secure!.once("error", reject); });
    phase("targetTls", "passed");
    options.assertRoute?.();
    agent.createConnection = () => secure!;
    phase("http", "start");
    await new Promise<void>((resolve, reject) => {
      const req = request(url, { agent, signal, headers: { "user-agent": "MultiZen/network-diagnostic", accept: "text/html,text/plain", "accept-encoding": "identity" } }, res => {
        report.httpStatus = res.statusCode;
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) { res.resume(); reject(networkError("HTTP_STATUS")); return; }
        phase("http", "passed"); phase("response", "start");
        let bytes = 0;
        res.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 2 * 1024 * 1024) req.destroy(networkError("RESPONSE_TOO_LARGE")); });
        res.once("aborted", () => reject(networkError("RESPONSE_INCOMPLETE")));
        res.once("error", reject);
        res.once("end", () => { if (!res.complete) { reject(networkError("RESPONSE_INCOMPLETE")); return; } phase("response", "passed"); resolve(); });
      });
      req.once("error", reject); req.end();
    });
    report.status = "passed";
  } catch (error) {
    const current = active?.phase ?? "entryTcp";
    const raw = (error as { errorCode?: string }).errorCode;
    // Never serialize raw errors: authentication/address details may occur in them.
    const code = timedOut ? "TIMEOUT" : signal.aborted ? "ABORTED"
      : current === "entryDns" ? "DNS_FAILED" : current === "targetTls" || current === "proxyTls" ? "TLS_FAILED"
      : raw === "HTTP_STATUS" ? raw : current === "response" ? "RESPONSE_INCOMPLETE"
      : raw?.endsWith("AUTH_FAILED") ? "AUTH_FAILED" : "CONNECT_FAILED";
    report.steps.push({ phase: current, status: "failed", durationMs: Math.max(0, Date.now() - (active?.started ?? started)), code });
  } finally {
    clearTimeout(timer); signal.removeEventListener("abort", abort); agent.destroy(); secure?.destroy(); socket?.destroy();
    report.durationMs = Date.now() - started;
  }
  return report;
}
