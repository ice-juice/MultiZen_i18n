import { TextDecoder } from "node:util";
import { isAbsolute, basename, dirname } from "node:path";

export interface ProcessIdentity { pid: number; start: string }
export interface HostRoles { host: ProcessIdentity; core: ProcessIdentity; guardian: ProcessIdentity | null }
export interface PreparedMessage extends HostRoles {
  protocolVersion: 2; type: "prepared"; mode: "serve" | "check"; generation: string; udsPath: string;
}
export interface ReadyMessage extends HostRoles {
  protocolVersion: 2; type: "ready"; mode: "serve"; generation: string;
  pid: number; entryProtocol: "http"; listenHost: "127.0.0.1"; port: number; listenerOwnerPid: number;
}
export interface CheckedMessage extends HostRoles {
  protocolVersion: 2; type: "checked"; mode: "check"; generation: string; pid: number; valid: true;
}
export interface TerminatedMessage {
  protocolVersion: 2; type: "terminated"; mode: "serve" | "check"; generation: string;
  reason: string; exitCode: number; retryable: boolean; cleanupConfirmed: boolean;
}
export type HostMessage = PreparedMessage | ReadyMessage | CheckedMessage | TerminatedMessage;

export function processError(errorCode: string, fields: Record<string, unknown> = {}): Error & { errorCode: string } {
  return Object.assign(new Error(errorCode), fields, { errorCode });
}
function requireValue(value: unknown): asserts value {
  if (!value) throw processError("XRAY_HOST_PROTOCOL_INVALID");
}
function record(input: unknown, fields: readonly string[]): Record<string, unknown> {
  requireValue(input && typeof input === "object" && !Array.isArray(input));
  const value = input as Record<string, unknown>;
  const keys = Object.keys(value);
  requireValue(keys.length === fields.length && keys.every(key => fields.includes(key)));
  return value;
}
function pid(input: unknown): number {
  requireValue(Number.isSafeInteger(input) && Number(input) > 1 && Number(input) <= 2147483647);
  return Number(input);
}
export function parseIdentity(input: unknown): ProcessIdentity {
  const value = record(input, ["pid", "start"]);
  requireValue(typeof value.start === "string" && /^[1-9][0-9]{0,24}$/.test(value.start));
  return { pid: pid(value.pid), start: value.start };
}
function roles(value: Record<string, unknown>, platform: "linux" | "darwin", hostPid: number): HostRoles {
  const host = parseIdentity(value.host), core = parseIdentity(value.core);
  const guardian = value.guardian === null ? null : parseIdentity(value.guardian);
  requireValue(host.pid === hostPid && core.pid !== host.pid);
  requireValue(platform === "linux" ? guardian === null : guardian !== null);
  if (guardian) requireValue(guardian.pid !== host.pid && guardian.pid !== core.pid);
  return { host, core, guardian };
}
function sameRoles(left: HostRoles, right: HostRoles): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

const EXIT_REASONS: Record<string, number> = {
  STOP_REQUESTED: 0, CHECK_PASSED: 0, ARGUMENT_INVALID: 2, PROTOCOL_INVALID: 2,
  PARENT_INVALID: 3, PARENT_EXITED: 3, SUPERVISION_UNAVAILABLE: 4,
  CORE_EXEC_FAILED: 6, RESOURCE_UNAVAILABLE: 6, PRIVATE_PEER_MISMATCH: 7,
  LISTENER_OWNERSHIP_FAILED: 7, CONFIG_INVALID: 8, CONFIG_INPUT_LIMIT: 8,
  PORT_BIND_CONFLICT: 9, STARTUP_TIMEOUT: 9, CORE_EXITED: 10,
  GUARDIAN_EXITED: 10, HOST_INTERNAL: 10, CLEANUP_FAILED: 11, CHECK_TIMEOUT: 12,
};

/** Byte-bounded JSON Lines reader. No raw JSON/config is included in errors. */
export class HostLineDecoder {
  private pending = Buffer.alloc(0);
  private total = 0;
  private ended = false;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  constructor(private readonly allowWindowsCrLf = false) {}
  push(chunk: Uint8Array): unknown[] {
    requireValue(!this.ended);
    this.total += chunk.byteLength;
    requireValue(this.total <= 16384);
    const output: unknown[] = [];
    let offset = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 10) continue;
      const fragment = chunk.subarray(offset, i);
      requireValue(this.pending.length + fragment.length <= 4096);
      let bytes = Buffer.concat([this.pending, fragment]);
      if (this.allowWindowsCrLf && bytes.at(-1) === 13) bytes = bytes.subarray(0, -1);
      requireValue(bytes.length > 0 && !bytes.includes(13));
      try { output.push(JSON.parse(this.decoder.decode(bytes))); }
      catch { throw processError("XRAY_HOST_PROTOCOL_INVALID"); }
      this.pending = Buffer.alloc(0);
      offset = i + 1;
    }
    const rest = chunk.subarray(offset);
    requireValue(this.pending.length + rest.length <= 4096);
    this.pending = Buffer.concat([this.pending, rest]);
    return output;
  }
  finish(): void {
    requireValue(!this.ended && this.pending.length === 0);
    this.ended = true;
  }
}

/** Strict state machine: all protocol transitions are tied to one child and generation. */
export class PosixHostProtocol {
  private phase: "initial" | "prepared" | "ready" | "checked" | "terminated" = "initial";
  private savedRoles?: HostRoles;
  constructor(private readonly context: { mode: "serve" | "check"; platform: "linux" | "darwin"; hostPid: number; generation: string }) {}
  accept(input: unknown): HostMessage {
    requireValue(this.phase !== "terminated" && input && typeof input === "object" && !Array.isArray(input));
    const raw = input as Record<string, unknown>;
    requireValue(raw.protocolVersion === 2 && raw.mode === this.context.mode && raw.generation === this.context.generation);
    const common = ["protocolVersion", "type", "mode", "generation"];
    const actorFields = [...common, "host", "core", "guardian"];
    if (raw.type === "prepared") {
      const value = record(raw, [...actorFields, "udsPath"]);
      requireValue(this.phase === "initial");
      const identities = roles(value, this.context.platform, this.context.hostPid);
      requireValue(typeof value.udsPath === "string" && isAbsolute(value.udsPath)
        && Buffer.byteLength(value.udsPath, "utf8") < 100 && !/[,\x00-\x1f\x7f]/.test(value.udsPath)
        && basename(value.udsPath) === "core.sock" && /^mzx-[A-Za-z0-9]+$/.test(basename(dirname(value.udsPath))));
      this.savedRoles = identities;
      this.phase = "prepared";
      return { ...value, ...identities } as unknown as PreparedMessage;
    }
    if (raw.type === "ready" || raw.type === "checked") {
      const ready = raw.type === "ready";
      const value = record(raw, [...actorFields, "pid", ...(ready ? ["entryProtocol", "listenHost", "port", "listenerOwnerPid"] : ["valid"])]);
      requireValue(this.phase === "prepared" && (ready ? this.context.mode === "serve" : this.context.mode === "check"));
      const identities = roles(value, this.context.platform, this.context.hostPid);
      requireValue(this.savedRoles && sameRoles(this.savedRoles, identities) && pid(value.pid) === identities.core.pid);
      if (ready) requireValue(value.entryProtocol === "http" && value.listenHost === "127.0.0.1"
        && Number.isInteger(value.port) && Number(value.port) >= 1 && Number(value.port) <= 65535
        && value.listenerOwnerPid === identities.host.pid);
      else requireValue(value.valid === true);
      this.phase = ready ? "ready" : "checked";
      return { ...value, ...identities } as unknown as ReadyMessage | CheckedMessage;
    }
    requireValue(raw.type === "terminated");
    const value = record(raw, [...common, "reason", "exitCode", "retryable", "cleanupConfirmed"]);
    requireValue(typeof value.reason === "string" && Object.hasOwn(EXIT_REASONS, value.reason)
      && value.exitCode === EXIT_REASONS[value.reason] && typeof value.retryable === "boolean" && typeof value.cleanupConfirmed === "boolean");
    requireValue(!value.retryable || (value.reason === "PORT_BIND_CONFLICT" && this.phase !== "ready" && value.cleanupConfirmed));
    if (value.reason === "CHECK_PASSED") requireValue(this.phase === "checked");
    if (value.reason === "CLEANUP_FAILED") requireValue(value.cleanupConfirmed === false);
    this.phase = "terminated";
    return value as unknown as TerminatedMessage;
  }
}

export function parseHostVersion(input: unknown, expected: { platformKey: string; entryProtocol: string; hostProtocolVersion: number }) {
  const value = record(input, ["hostProtocolVersion", "entryProtocol", "platformKey", "modes", "capabilities"]);
  requireValue(value.hostProtocolVersion === expected.hostProtocolVersion && value.entryProtocol === expected.entryProtocol
    && value.platformKey === expected.platformKey && Array.isArray(value.modes)
    && value.modes.length === 2 && value.modes[0] === "serve" && value.modes[1] === "check"
    && Array.isArray(value.capabilities) && value.capabilities.length === 2
    && value.capabilities[0] === (expected.hostProtocolVersion === 1 ? "started-identities" : "prepared-identities")
    && value.capabilities[1] === "inspect");
  return { ...expected, modes: ["serve", "check"] as const, capabilities: value.capabilities as string[] };
}

export function parseLegacyResult(input: unknown, mode: "serve" | "check"): { pid: number } {
  const field = mode === "serve" ? "ready" : "checked";
  const value = record(input, [field, "pid"]);
  requireValue(value[field] === true);
  return { pid: pid(value.pid) };
}

export interface WindowsRoles { host: ProcessIdentity; core: ProcessIdentity }
export type WindowsHostMessage = ({ type: "started" } & WindowsRoles)
  | ({ type: "ready" | "checked"; pid: number } & WindowsRoles);
export class WindowsHostProtocol {
  private identities?: WindowsRoles;
  private completed = false;
  constructor(private readonly context: { hostPid: number; mode: "serve" | "check" }) {}
  accept(input: unknown): WindowsHostMessage {
    requireValue(!this.completed);
    if (!this.identities) {
      const value = record(input, ["started", "host", "core"]);
      requireValue(value.started === true);
      const host = parseIdentity(value.host), core = parseIdentity(value.core);
      requireValue(host.pid === this.context.hostPid && core.pid !== host.pid);
      this.identities = { host, core };
      return { type: "started", ...this.identities };
    }
    const flag = this.context.mode === "serve" ? "ready" : "checked";
    const value = record(input, [flag, "pid", "host", "core"]);
    requireValue(value[flag] === true);
    const identities = { host: parseIdentity(value.host), core: parseIdentity(value.core) };
    requireValue(JSON.stringify(identities) === JSON.stringify(this.identities) && pid(value.pid) === identities.core.pid);
    this.completed = true;
    return { type: flag, pid: Number(value.pid), ...identities };
  }
}

export type InspectionStatus = "same-running" | "same-stopped" | "different" | "missing" | "unknown";
export interface ProcessInspection { pid: number; start: string | null; status: InspectionStatus }
export function parseInspection(input: unknown, expected: ProcessIdentity): ProcessInspection {
  const value = record(input, ["pid", "start", "status"]);
  requireValue(pid(value.pid) === expected.pid && ["same-running", "same-stopped", "different", "missing", "unknown"].includes(String(value.status)));
  if (value.status === "missing" || value.status === "unknown") requireValue(value.start === null);
  else {
    requireValue(typeof value.start === "string" && /^[1-9][0-9]{0,24}$/.test(value.start));
    requireValue(value.status === "different" ? value.start !== expected.start : value.start === expected.start);
  }
  return value as unknown as ProcessInspection;
}
