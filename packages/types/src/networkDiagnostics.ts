import type { CatalogProxyInput, ProfileNetwork } from "./network.js";

export type DiagnosticTarget = "connectivity" | "ping0" | "ping0Probe" | "browserleaks";
export type DiagnosticPhase = "entryDns" | "entryTcp" | "proxyTls" | "upstreamConnect" | "exitConnect" | "targetTls" | "http" | "response";
export type DiagnosticStatus = "passed" | "failed" | "skipped";
export interface DiagnosticStep { phase: DiagnosticPhase; status: DiagnosticStatus; durationMs: number; code?: string; }
export type DiagnosticRequest =
  | { scope: "draft"; network?: ProfileNetwork; target: DiagnosticTarget }
  | { scope: "saved" | "running"; profileId: string; target: DiagnosticTarget }
  | { scope: "catalog"; proxyId: string; target: DiagnosticTarget }
  | { scope: "endpoint"; input: CatalogProxyInput; proxyId?: string; target: DiagnosticTarget };
/** Deliberately contains no credentials, proxy addresses, raw errors or response bodies. */
export interface NetworkDiagnosticReport {
  version: 1; startedAt: string; durationMs: number; platform: string;
  client: "application-network"; target: DiagnosticTarget; targetHost: string;
  scope: DiagnosticRequest["scope"]; routeMode: string; hopTypes: string[];
  dns: "proxy" | "system"; dnsLeakMeasured: false;
  status: "passed" | "failed"; steps: DiagnosticStep[]; httpStatus?: number;
  stale?: boolean;
}
