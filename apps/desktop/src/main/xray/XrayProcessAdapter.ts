import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { lstat, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { verifyXrayAssets, type VerifiedXrayAssets } from "./XrayAssetVerifier";
import { xrayProcessEnvironment } from "./XrayPlatform";
import {
  HostLineDecoder, PosixHostProtocol, WindowsHostProtocol, parseHostVersion,
  parseInspection, parseLegacyResult, processError,
  type HostMessage, type HostRoles, type ProcessIdentity, type ProcessInspection, type TerminatedMessage, type WindowsHostMessage,
} from "./XrayHostProtocol";

type Child = ChildProcessWithoutNullStreams;
// Verification and native configuration checking share one work budget. The
// caller's startup deadline still bounds the complete operation and cleanup.
const CONFIGURATION_CHECK_WORK_MS = 15000;
const SERVE_START_WORK_MS = 10000;
export interface XrayBuildContext {
  mode: "serve" | "check";
  generation: string;
  entryProtocol: "http" | "socks5";
  port?: number;
  udsPath?: string;
}
export type XrayConfigurationBuilder = (context: XrayBuildContext) => unknown | Promise<unknown>;
export interface XrayOperationOptions {
  generation?: string;
  signal?: AbortSignal;
  /** Hard operation deadline including cleanup; absolute performance.now(), not wall time. */
  deadline?: number;
  requestedPort?: number;
}
export interface XrayEndpoint { type: "http" | "socks5"; host: "127.0.0.1"; port: number }
export interface XrayProcessCompletion {
  generation: string;
  cleanupConfirmed: boolean;
  reason: string;
  exitCode: number | null;
  retryable: boolean;
  roles?: HostRoles;
  legacyLimited: boolean;
}
export interface OwnedXrayProcess {
  generation: string;
  endpoint: XrayEndpoint;
  corePid: number;
  roles?: HostRoles;
  signal: AbortSignal;
  closed: Promise<XrayProcessCompletion>;
  legacyLimited: boolean;
}

interface Capabilities { legacy: boolean }
interface FileIdentity { dev: number; ino: number; uid: number; mode: number }
export interface PrivateDirectoryIdentity extends FileIdentity { path: string; members?: Record<string, FileIdentity> }
interface Session {
  assets: VerifiedXrayAssets; generation: string; mode: "serve" | "check"; child: Child;
  capabilities: Capabilities; roles?: HostRoles; privateDirectory?: PrivateDirectoryIdentity;
  corePid?: number; endpoint?: XrayEndpoint; terminal?: TerminatedMessage;
  configured: boolean; checked: boolean; ready: boolean; stopped: boolean; closing: boolean;
  exited: boolean; exitCode: number | null; protocolFailed: boolean; failureCode?: string;
  invalidated: AbortController; closed: Promise<XrayProcessCompletion>;
  settleClosed: (result: XrayProcessCompletion) => void;
  result: Promise<OwnedXrayProcess | void>; resolveResult: (value: OwnedXrayProcess | void) => void;
  rejectResult: (error: Error) => void;
  finish?: Promise<void>; closeEvent: Promise<void>; settleCloseEvent: () => void;
  timers: Set<ReturnType<typeof setTimeout>>; cancelListener?: () => void;
  messageWork: Promise<void>; options: XrayOperationOptions; workDeadline: number;
  cleanupDeadline?: number;
}

export interface XrayAdapterDependencies {
  spawn: typeof spawn;
  verify: typeof verifyXrayAssets;
  /** Overrides exist for controlled tests, never user or renderer configuration. */
  inspect?: (assets: VerifiedXrayAssets, identity: ProcessIdentity) => Promise<ProcessInspection>;
  privateDirectory?: (path: string) => Promise<PrivateDirectoryIdentity>;
  portReleased?: (port: number) => Promise<boolean>;
  endpointReady?: (endpoint: XrayEndpoint) => Promise<void>;
  cleanupTimeoutMs: number;
  gracefulStopMs: number;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function budget(deadline: number | undefined, maximum: number): number {
  return Math.max(0, Math.min(maximum, deadline === undefined ? maximum : deadline - performance.now()));
}
async function beforeDeadline<T>(operation: () => Promise<T>, deadline: number, errorCode: string, signal?: AbortSignal, abortErrorCode = "XRAY_CANCELLED"): Promise<T> {
  const remaining = budget(deadline, Infinity);
  if (signal?.aborted) throw processError(abortErrorCode);
  if (remaining <= 0) throw processError(errorCode);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  try {
    return await Promise.race([operation(), new Promise<never>((_yes, no) => {
      timer = setTimeout(() => no(processError(errorCode)), remaining);
      cancel = () => no(processError(abortErrorCode));
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
    })]);
  } finally {
    if (timer) clearTimeout(timer);
    if (cancel) signal?.removeEventListener("abort", cancel);
  }
}
function identityFor(assets: VerifiedXrayAssets) {
  const [platform, arch] = assets.platformKey.split("-");
  return { platform: platform!, arch: arch! };
}
function sameAssets(left: VerifiedXrayAssets, right: VerifiedXrayAssets): boolean {
  return (Object.keys(left) as Array<keyof VerifiedXrayAssets>).every(key => left[key] === right[key]);
}
function validGeneration(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
async function releasedPort(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = createServer();
    const timer = setTimeout(() => { server.close(); resolve(false); }, 500);
    server.once("error", () => { clearTimeout(timer); resolve(false); });
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.close(() => { clearTimeout(timer); resolve(true); });
    });
  });
}
async function allocateWindowsPort(): Promise<number> {
  return new Promise((yes, no) => {
    const server = createServer();
    server.once("error", () => no(processError("XRAY_START_FAILED")));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") { server.close(); no(processError("XRAY_START_FAILED")); return; }
      server.close(error => error ? no(processError("XRAY_START_FAILED")) : yes(address.port));
    });
  });
}
async function probeEndpoint(endpoint: XrayEndpoint): Promise<void> {
  return new Promise((yes, no) => {
    const socket = connect(endpoint.port, endpoint.host);
    let bytes = Buffer.alloc(0);
    const done = (success: boolean) => { clearTimeout(timer); socket.destroy(); success ? yes() : no(processError("XRAY_START_FAILED")); };
    const timer = setTimeout(() => done(false), 1500);
    socket.once("error", () => done(false));
    socket.once("connect", () => socket.write(endpoint.type === "http"
      ? "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n" : Buffer.from([5, 1, 0])));
    socket.on("data", (raw: Buffer | string) => {
      const data = typeof raw === "string" ? Buffer.from(raw) : raw;
      if (bytes.length + data.length > 4096) { done(false); return; }
      bytes = Buffer.concat([bytes, data]);
      if (endpoint.type === "socks5" && bytes.length >= 2) done(bytes[0] === 5 && bytes[1] === 0);
      else if (endpoint.type === "http" && bytes.includes("\r\n\r\n")) {
        const lines = bytes.toString("ascii").split("\r\n");
        done(/^HTTP\/1\.[01] 400(?: |$)/.test(lines[0] ?? "") && lines.some(line => /^content-length:\s*0$/i.test(line)));
      }
    });
    socket.once("end", () => done(false));
  });
}
async function privateDirectory(path: string): Promise<PrivateDirectoryIdentity> {
  try {
    const root = await realpath("/tmp");
    const directory = dirname(path);
    if (dirname(directory) !== root || basename(path) !== "core.sock" || !/^mzx-[A-Za-z0-9]+$/.test(basename(directory))
      || await realpath(directory) !== directory) throw processError("XRAY_HOST_PROTOCOL_INVALID");
    const observed = await lstat(directory);
    if (!observed.isDirectory() || observed.isSymbolicLink() || (observed.mode & 0o7777) !== 0o700 || observed.uid !== process.getuid?.()) {
      throw processError("XRAY_HOST_PROTOCOL_INVALID");
    }
    return { path: directory, dev: observed.dev, ino: observed.ino, uid: observed.uid, mode: observed.mode };
  } catch { throw processError("XRAY_HOST_PROTOCOL_INVALID"); }
}

function fileIdentity(observed: Awaited<ReturnType<typeof lstat>>): FileIdentity {
  return { dev: Number(observed.dev), ino: Number(observed.ino), uid: Number(observed.uid), mode: Number(observed.mode) };
}
function matchesFile(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.uid === right.uid && left.mode === right.mode;
}
/** Snapshot only names owned by the fixed native protocol; never general directory contents. */
export async function snapshotXrayPrivateFiles(directory: PrivateDirectoryIdentity): Promise<void> {
  const root = await lstat(directory.path);
  if (!root.isDirectory() || root.isSymbolicLink() || !matchesFile(directory, fileIdentity(root))) throw processError("XRAY_PROCESS_IDENTITY_UNCONFIRMED");
  const names = await readdir(directory.path);
  if (names.length !== 2 || !names.includes("core.sock") || !names.includes("core.sock.lock")) throw processError("XRAY_PROCESS_IDENTITY_UNCONFIRMED");
  const members: Record<string, FileIdentity> = {};
  for (const name of names) {
    const item = await lstat(join(directory.path, name));
    if (item.isSymbolicLink() || item.uid !== directory.uid || (name === "core.sock" ? !item.isSocket() || (item.mode & 0o7777) !== 0o600 : !item.isFile() || item.nlink !== 1 || (item.mode & 0o022) !== 0)) throw processError("XRAY_PROCESS_IDENTITY_UNCONFIRMED");
    members[name] = fileIdentity(item);
  }
  directory.members = members;
}
/** Called only after every saved actor identity is confirmed stopped/replaced/missing. */
export async function removeXrayPrivateFiles(directory: PrivateDirectoryIdentity, deadline = Infinity): Promise<boolean> {
  try {
    if (performance.now() >= deadline) return false;
    const root = await lstat(directory.path);
    if (!root.isDirectory() || root.isSymbolicLink() || !matchesFile(directory, fileIdentity(root)) || await realpath(directory.path) !== directory.path) return false;
    const names = await readdir(directory.path);
    if (names.length > 2 || names.some(name => !["core.sock", "core.sock.lock"].includes(name) || !directory.members?.[name])) return false;
    for (const name of names) {
      const path = join(directory.path, name);
      const currentRoot = await lstat(directory.path), item = await lstat(path);
      if (!matchesFile(directory, fileIdentity(currentRoot)) || item.isSymbolicLink() || !matchesFile(directory.members![name]!, fileIdentity(item))) return false;
    }
    for (const name of names) {
      if (performance.now() >= deadline) return false;
      await unlink(join(directory.path, name));
    }
    if (performance.now() >= deadline) return false;
    await rmdir(directory.path);
    return true;
  } catch (error) {
    return !!error && typeof error === "object" && "code" in error && error.code === "ENOENT" && await lstat(directory.path).then(() => false, missing => missing?.code === "ENOENT");
  }
}

export class XrayProcessAdapter {
  private readonly deps: XrayAdapterDependencies;
  private readonly handles = new WeakMap<OwnedXrayProcess, Session>();
  constructor(dependencies: Partial<XrayAdapterDependencies> = {}) {
    this.deps = { spawn, verify: verifyXrayAssets, cleanupTimeoutMs: 5000, gracefulStopMs: 2000, ...dependencies };
  }

  private async refresh(assets: VerifiedXrayAssets): Promise<void> {
    if (dirname(assets.corePath) !== dirname(assets.hostPath)) throw processError("XRAY_ASSET_PATH_INVALID");
    const current = await this.deps.verify(dirname(assets.corePath), identityFor(assets));
    if (!sameAssets(assets, current)) throw processError("XRAY_ASSET_CHANGED");
  }

  private launch(assets: VerifiedXrayAssets, argv: string[]): Child {
    return this.deps.spawn(assets.hostPath, argv, {
      windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"],
      env: xrayProcessEnvironment(identityFor(assets)), cwd: dirname(assets.hostPath),
    }) as Child;
  }

  private async query(assets: VerifiedXrayAssets, argv: string[], timeout: number, signal?: AbortSignal): Promise<{ values: unknown[]; code: number | null }> {
    if (signal?.aborted || timeout <= 0) throw processError("XRAY_CANCELLED");
    const child = this.launch(assets, argv);
    child.stdin.on("error", () => {});
    child.stdin.end();
    const decoder = new HostLineDecoder(assets.platformKey === "win32-x64"), values: unknown[] = [];
    let stderrBytes = 0;
    return new Promise((yes, no) => {
      let failure: Error | undefined;
      let settled = false;
      const dispose = () => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); };
      const fail = (code: string) => {
        failure ??= processError(code);
        if (settled) return;
        settled = true;
        dispose();
        try { child.kill("SIGKILL"); } catch { /* Query cleanup remains best-effort; the caller gets failure. */ }
        no(failure);
      };
      const timer = setTimeout(() => fail("XRAY_HOST_QUERY_TIMEOUT"), timeout);
      const cancel = () => fail("XRAY_CANCELLED");
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      child.stdout.on("data", (data: Buffer) => {
        if (failure) return;
        try { values.push(...decoder.push(data)); if (values.length > 1) fail("XRAY_HOST_PROTOCOL_INVALID"); }
        catch { fail("XRAY_HOST_PROTOCOL_INVALID"); }
      });
      child.stderr.on("data", (data: Buffer) => { stderrBytes += data.length; if (stderrBytes > 4096) fail("XRAY_HOST_PROTOCOL_INVALID"); });
      child.once("error", () => fail("XRAY_HOST_UNAVAILABLE"));
      child.once("close", code => {
        if (settled) return;
        settled = true;
        dispose();
        try { decoder.finish(); } catch { failure ??= processError("XRAY_HOST_PROTOCOL_INVALID"); }
        if (failure) no(failure); else yes({ values, code });
      });
    });
  }

  async version(assets: VerifiedXrayAssets, options: Pick<XrayOperationOptions, "signal" | "deadline"> = {}): Promise<{ legacy: boolean }> {
    const deadline = Math.min(options.deadline ?? Infinity, performance.now() + 2000);
    await beforeDeadline(() => this.refresh(assets), deadline, "XRAY_HOST_QUERY_TIMEOUT", options.signal);
    const response = await this.query(assets, ["--version", "--json"], budget(deadline, 2000), options.signal);
    if (assets.platformKey === "win32-x64" && assets.manifestSchemaVersion === 1 && response.code === 2 && response.values.length === 0) {
      return { legacy: true };
    }
    if (response.code !== 0 || response.values.length !== 1) throw processError("XRAY_HOST_CAPABILITY_UNAVAILABLE");
    parseHostVersion(response.values[0], assets);
    return { legacy: false };
  }

  private async inspect(assets: VerifiedXrayAssets, identity: ProcessIdentity, deadline = performance.now() + 750): Promise<ProcessInspection> {
    const argv = assets.platformKey === "win32-x64" ? ["--inspect", String(identity.pid), identity.start]
      : ["inspect", "--pid", String(identity.pid), "--start", identity.start];
    try {
      if (this.deps.inspect) return parseInspection(await beforeDeadline(() => this.deps.inspect!(assets, identity), deadline, "XRAY_HOST_QUERY_TIMEOUT"), identity);
      const response = await this.query(assets, argv, budget(deadline, 750));
      if (response.code !== 0 || response.values.length !== 1) throw processError("XRAY_HOST_PROTOCOL_INVALID");
      return parseInspection(response.values[0], identity);
    } catch { return { pid: identity.pid, start: null, status: "unknown" }; }
  }

  private async validateRoles(session: Session): Promise<void> {
    if (!session.roles) throw processError("XRAY_HOST_PROTOCOL_INVALID");
    const roles = [session.roles.host, session.roles.core, ...(session.roles.guardian ? [session.roles.guardian] : [])];
    const observed = await Promise.all(roles.map(actor => this.inspect(session.assets, actor, Math.min(session.workDeadline, performance.now() + 750))));
    if (observed.some(value => value.status !== "same-running")) throw processError("XRAY_PROCESS_IDENTITY_UNCONFIRMED");
  }

  private configuration(value: unknown, context: XrayBuildContext): Buffer {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw processError("VLESS_INVALID");
    const input = value as { inbounds?: unknown[] };
    if (!Array.isArray(input.inbounds) || input.inbounds.length !== 1) throw processError("VLESS_INVALID");
    const inbound = input.inbounds[0] as Record<string, unknown> | undefined;
    const settings = inbound?.settings as Record<string, unknown> | undefined;
    if (context.entryProtocol === "http") {
      if (inbound?.protocol !== "http" || inbound.listen !== `${context.udsPath},0600` || Object.hasOwn(inbound, "port") || settings?.allowTransparent !== false) throw processError("VLESS_INVALID");
    } else if (inbound?.protocol !== "socks" || inbound.listen !== "127.0.0.1" || inbound.port !== context.port || settings?.udp !== false) {
      throw processError("VLESS_INVALID");
    }
    let text: string;
    try { text = JSON.stringify(value); } catch { throw processError("VLESS_INVALID"); }
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length < 2 || bytes.length > 65536 || bytes.includes(10) || bytes.includes(13)) throw processError("XRAY_CONFIG_INPUT_LIMIT");
    return Buffer.concat([bytes, Buffer.from("\n")]);
  }

  async checkConfiguration(assets: VerifiedXrayAssets, builder: XrayConfigurationBuilder, options: XrayOperationOptions = {}): Promise<void> {
    const started = performance.now();
    let phase = "budget";
    let session: Session | undefined;
    try {
      const operation = this.operationOptions(options, CONFIGURATION_CHECK_WORK_MS, "XRAY_CHECK_TIMEOUT");
      phase = "version";
      const capabilities = await this.version(assets, { signal: options.signal, deadline: operation.workDeadline });
      if (capabilities.legacy) throw processError("XRAY_HOST_CAPABILITY_UNAVAILABLE", { legacyLimited: true });
      phase = "verified-session-start";
      session = await this.startSession(assets, builder, "check", capabilities, operation.options, operation.workDeadline);
      phase = "native-check-and-cleanup";
      await session.result;
    } catch (error) {
      if (process.env.MULTIZEN_XRAY_DIAGNOSTICS === "1") {
        const code = error && typeof error === "object" && "errorCode" in error ? error.errorCode : undefined;
        console.error("[multizen-xray] check-failure " + JSON.stringify({ phase,
          elapsedMs: Math.round(performance.now() - started),
          errorCode: typeof code === "string" && /^(?:XRAY|VLESS)_[A-Z0-9_]+$/.test(code) ? code : "UNCLASSIFIED",
          configured: session?.configured ?? false, checked: session?.checked ?? false,
          exited: session?.exited ?? false, identitiesReceived: !!session?.roles }));
      }
      throw error;
    }
  }

  async startOwned(assets: VerifiedXrayAssets, builder: XrayConfigurationBuilder, options: XrayOperationOptions = {}): Promise<OwnedXrayProcess> {
    const operation = this.operationOptions(options, SERVE_START_WORK_MS, "XRAY_START_TIMEOUT");
    const capabilities = await this.version(assets, { signal: options.signal, deadline: operation.workDeadline });
    const session = await this.startSession(assets, builder, "serve", capabilities, operation.options, operation.workDeadline);
    return await session.result as OwnedXrayProcess;
  }

  private operationOptions(options: XrayOperationOptions, workMaximum: number, timeoutCode: string): { options: XrayOperationOptions; workDeadline: number } {
    const now = performance.now();
    const deadline = options.deadline ?? now + workMaximum + this.deps.cleanupTimeoutMs;
    if (!Number.isFinite(deadline)) throw processError("XRAY_HOST_PROTOCOL_INVALID");
    const workDeadline = Math.min(now + workMaximum, deadline - this.deps.cleanupTimeoutMs);
    if (workDeadline <= now) throw processError(timeoutCode);
    return { options: { ...options, deadline }, workDeadline };
  }

  async stopOwned(handle: OwnedXrayProcess, options: { deadline?: number } = {}): Promise<XrayProcessCompletion> {
    const session = this.handles.get(handle);
    if (!session) throw processError("XRAY_PROCESS_HANDLE_INVALID");
    if (options.deadline !== undefined) session.cleanupDeadline = Math.min(session.cleanupDeadline ?? Infinity, options.deadline);
    this.stop(session);
    const result = await beforeDeadline(() => session.closed, options.deadline ?? performance.now() + this.deps.cleanupTimeoutMs, "XRAY_CLEANUP_FAILED");
    if (!result.cleanupConfirmed) throw processError("XRAY_CLEANUP_FAILED", { completion: result });
    return result;
  }

  private timer(session: Session, action: () => void, milliseconds: number): void {
    const timer = setTimeout(() => { session.timers.delete(timer); action(); }, milliseconds);
    session.timers.add(timer);
  }

  private stop(session: Session, failureCode?: string): void {
    if (session.finish) return;
    if (failureCode && !session.failureCode) session.failureCode = failureCode;
    session.invalidated.abort();
    if (session.closing) return;
    session.closing = true;
    session.stopped = true;
    session.cleanupDeadline ??= Math.min(session.ready ? Infinity : session.options.deadline!, performance.now() + this.deps.cleanupTimeoutMs);
    session.child.stdin.end();
    this.timer(session, () => {
      void (async () => {
        if (session.exited) return;
        if (session.roles) {
          const identity = await this.inspect(session.assets, session.roles.host, session.cleanupDeadline);
          if (identity.status !== "same-running") return;
        } else if (!session.capabilities.legacy) {
          // Without an identity handshake, only the live direct child handle is available.
          // Cleanup will remain unknown even if terminating this direct child succeeds.
        }
        if (!session.exited && performance.now() < session.cleanupDeadline!) session.child.kill("SIGKILL");
      })().catch(() => {});
    }, budget(session.cleanupDeadline, this.deps.gracefulStopMs));
    this.timer(session, () => { void this.finish(session); }, budget(session.cleanupDeadline, this.deps.cleanupTimeoutMs));
  }

  private async cleanup(session: Session): Promise<boolean> {
    if (!session.exited) return false;
    const deadline = session.cleanupDeadline ?? performance.now() + this.deps.cleanupTimeoutMs;
    if (performance.now() >= deadline) return false;
    do {
      let actorsGone = false;
      if (session.roles) {
        const actors = [session.roles.host, session.roles.core, ...(session.roles.guardian ? [session.roles.guardian] : [])];
        const values = await Promise.all(actors.map(actor => this.inspect(session.assets, actor, deadline)));
        actorsGone = values.every(value => ["missing", "same-stopped", "different"].includes(value.status));
      } else if (session.capabilities.legacy && session.corePid) {
        try { process.kill(session.corePid, 0); } catch (error) {
          actorsGone = !!error && typeof error === "object" && "code" in error && error.code === "ESRCH";
        }
      } else {
        actorsGone = !session.child.pid && session.failureCode === "XRAY_HOST_UNAVAILABLE"
          || !session.protocolFailed && session.terminal?.cleanupConfirmed === true && session.terminal.exitCode === session.exitCode;
      }
      if (performance.now() >= deadline) return false;
      let directoryGone = true;
      if (session.privateDirectory) {
        try { await lstat(session.privateDirectory.path); directoryGone = actorsGone ? await removeXrayPrivateFiles(session.privateDirectory, deadline) : false; }
        catch (error) { directoryGone = !!error && typeof error === "object" && "code" in error && error.code === "ENOENT"; }
      }
      if (performance.now() >= deadline) return false;
      const portGone = !session.endpoint || await beforeDeadline(() => (this.deps.portReleased ?? releasedPort)(session.endpoint!.port), deadline, "XRAY_CLEANUP_FAILED");
      if (actorsGone && directoryGone && portGone) return true;
      await new Promise(resolve => setTimeout(resolve, budget(deadline, 30)));
    } while (performance.now() < deadline);
    return false;
  }

  private finish(session: Session): Promise<void> {
    if (session.finish) return session.finish;
    session.finish = (async () => {
      for (const timer of session.timers) clearTimeout(timer);
      session.timers.clear();
      session.options.signal?.removeEventListener("abort", session.cancelListener!);
      session.invalidated.abort();
      const cleaned = await beforeDeadline(() => this.cleanup(session), session.cleanupDeadline ?? performance.now() + this.deps.cleanupTimeoutMs, "XRAY_CLEANUP_FAILED").catch(() => false);
      const terminalValid = !session.terminal || session.terminal.exitCode === session.exitCode;
      const cleanupConfirmed = cleaned && terminalValid;
      const retryable = cleanupConfirmed && !session.options.signal?.aborted && !session.ready && session.options.requestedPort === undefined
        && budget(session.options.deadline, 1) > 0 && session.terminal?.reason === "PORT_BIND_CONFLICT" && session.terminal.retryable && session.terminal.cleanupConfirmed && session.exitCode === 9;
      const completion: XrayProcessCompletion = { generation: session.generation, cleanupConfirmed,
        reason: cleanupConfirmed ? (session.failureCode ?? session.terminal?.reason ?? (session.stopped ? "STOP_REQUESTED" : "HOST_EXITED")) : "XRAY_CLEANUP_FAILED",
        exitCode: session.exitCode, retryable: !!retryable, roles: session.roles, legacyLimited: session.capabilities.legacy };
      session.settleClosed(completion);
      const checkConfirmed = session.assets.platformKey === "win32-x64" || session.terminal?.reason === "CHECK_PASSED" && session.terminal.cleanupConfirmed;
      if (session.mode === "check" && session.checked && session.exitCode === 0 && !session.failureCode && cleanupConfirmed && checkConfirmed) session.resolveResult();
      else if (!session.ready) session.rejectResult(processError(cleanupConfirmed ? session.failureCode ?? (session.mode === "check" ? "VLESS_INVALID" : "XRAY_START_FAILED") : "XRAY_CLEANUP_FAILED", { completion }));
    })();
    return session.finish;
  }

  private async startSession(assets: VerifiedXrayAssets, builder: XrayConfigurationBuilder, mode: "serve" | "check", capabilities: Capabilities, options: XrayOperationOptions, workDeadline: number): Promise<Session> {
    const timeoutCode = mode === "check" ? "XRAY_CHECK_TIMEOUT" : "XRAY_START_TIMEOUT";
    await beforeDeadline(() => this.refresh(assets), workDeadline, timeoutCode, options.signal);
    const generation = options.generation ?? randomUUID();
    if (!validGeneration(generation)) throw processError("XRAY_HOST_PROTOCOL_INVALID");
    if (options.signal?.aborted) throw processError("XRAY_CANCELLED");
    if (budget(workDeadline, 1) <= 0) throw processError(timeoutCode);
    if (options.requestedPort !== undefined && (!Number.isInteger(options.requestedPort) || options.requestedPort < 1 || options.requestedPort > 65535)) throw processError("XRAY_HOST_PROTOCOL_INVALID");
    const windows = assets.platformKey === "win32-x64";
    const port = windows ? mode === "check" ? 1 : options.requestedPort ?? await beforeDeadline(allocateWindowsPort, workDeadline, timeoutCode) : options.requestedPort ?? 0;
    if (options.signal?.aborted) throw processError("XRAY_CANCELLED");
    if (budget(workDeadline, 1) <= 0) throw processError(timeoutCode);
    const argv = windows
      ? capabilities.legacy ? [assets.corePath, String(process.pid), String(port)] : [mode === "serve" ? "--serve" : "--check", assets.corePath, String(process.pid), ...(mode === "serve" ? [String(port)] : [])]
      : [mode, "--core", assets.corePath, "--parent", String(process.pid), "--generation", generation, ...(mode === "serve" ? ["--port", String(port)] : [])];
    const child = this.launch(assets, argv);
    const result = deferred<OwnedXrayProcess | void>(), closed = deferred<XrayProcessCompletion>(), closeEvent = deferred<void>();
    // Start failures can be queued synchronously before the public caller begins awaiting result.
    void result.promise.catch(() => {});
    const session: Session = { assets, generation, mode, child, capabilities, configured: false, checked: false, ready: false,
      stopped: false, closing: false, exited: false, exitCode: null, protocolFailed: false,
      invalidated: new AbortController(), closed: closed.promise, settleClosed: closed.resolve,
      result: result.promise, resolveResult: result.resolve, rejectResult: result.reject,
      closeEvent: closeEvent.promise, settleCloseEvent: () => closeEvent.resolve(), timers: new Set(), messageWork: Promise.resolve(), options, workDeadline };
    child.stdin.on("error", () => this.stop(session, "XRAY_START_FAILED"));
    const protocol = windows ? new WindowsHostProtocol({ hostPid: child.pid!, mode })
      : new PosixHostProtocol({ hostPid: child.pid!, platform: identityFor(assets).platform as "linux" | "darwin", generation, mode });
    const decoder = new HostLineDecoder(windows);
    const sendConfiguration = async (udsPath?: string) => {
      if (session.closing || session.exited) return;
      const context: XrayBuildContext = { mode, generation, entryProtocol: assets.entryProtocol, ...(udsPath ? { udsPath } : { port }) };
      const value = await beforeDeadline(() => Promise.resolve(builder(Object.freeze(context))), workDeadline, timeoutCode, session.invalidated.signal, "XRAY_START_FAILED");
      if (session.closing || session.exited || options.signal?.aborted) return;
      const bytes = this.configuration(value, context);
      session.configured = true;
      try {
        await beforeDeadline(() => new Promise<void>((yes, no) => child.stdin.write(bytes, error => error ? no(processError("XRAY_START_FAILED")) : yes())), workDeadline, timeoutCode, session.invalidated.signal, "XRAY_START_FAILED");
      } finally { bytes.fill(0); }
    };
    const publishReady = async (corePid: number, endpointPort: number) => {
      if (!session.configured || session.closing || session.exited) throw processError("XRAY_HOST_PROTOCOL_INVALID");
      const endpoint: XrayEndpoint = { type: assets.entryProtocol, host: "127.0.0.1", port: endpointPort };
      // A parsed ready endpoint must also be checked during failed startup cleanup.
      session.endpoint = Object.freeze(endpoint);
      if (session.roles) await this.validateRoles(session);
      if (session.privateDirectory) await beforeDeadline(() => snapshotXrayPrivateFiles(session.privateDirectory!), workDeadline, timeoutCode);
      await beforeDeadline(() => (this.deps.endpointReady ?? probeEndpoint)(endpoint), workDeadline, timeoutCode, session.invalidated.signal, "XRAY_START_FAILED");
      if (session.closing || session.exited) throw processError("XRAY_START_FAILED");
      session.ready = true; session.corePid = corePid;
      const handle: OwnedXrayProcess = Object.freeze({ generation, endpoint: session.endpoint, corePid, roles: session.roles,
        signal: session.invalidated.signal, closed: session.closed, legacyLimited: capabilities.legacy });
      this.handles.set(handle, session);
      session.resolveResult(handle);
    };
    type ParsedMessage = HostMessage | WindowsHostMessage | { type: "legacy-ready"; pid: number };
    const accept = async (message: ParsedMessage) => {
      if (session.protocolFailed) return;
      if (message.type === "legacy-ready") {
        if (session.ready) throw processError("XRAY_HOST_PROTOCOL_INVALID");
        await publishReady(message.pid, port);
        return;
      }
      if (windows) {
        const windowsMessage = message as WindowsHostMessage;
        if (windowsMessage.type === "started") {
          session.roles = { host: windowsMessage.host, core: windowsMessage.core, guardian: null };
          await this.validateRoles(session);
          await sendConfiguration();
        } else if (windowsMessage.type === "ready") await publishReady(windowsMessage.pid, port);
        else { if (!session.configured) throw processError("XRAY_HOST_PROTOCOL_INVALID"); session.checked = true; }
        return;
      }
      const posixMessage = message as HostMessage;
      if (posixMessage.type === "prepared") {
        session.roles = { host: posixMessage.host, core: posixMessage.core, guardian: posixMessage.guardian };
        session.privateDirectory = await beforeDeadline(() => (this.deps.privateDirectory ?? privateDirectory)(posixMessage.udsPath), workDeadline, timeoutCode);
        await this.validateRoles(session);
        await sendConfiguration(posixMessage.udsPath);
      } else if (posixMessage.type === "ready") await publishReady(posixMessage.pid, posixMessage.port);
      else if (posixMessage.type === "checked") { if (!session.configured) throw processError("XRAY_HOST_PROTOCOL_INVALID"); session.checked = true; }
      else { session.terminal = posixMessage; session.invalidated.abort(); }
    };
    let legacyResponseSeen = false;
    child.stdout.on("data", (data: Buffer) => {
      try {
        const messages = decoder.push(data).map((value): ParsedMessage => {
          let message: ParsedMessage;
          if (capabilities.legacy) {
            if (legacyResponseSeen) throw processError("XRAY_HOST_PROTOCOL_INVALID");
            legacyResponseSeen = true;
            message = { type: "legacy-ready", ...parseLegacyResult(value, "serve") };
          } else message = windows ? (protocol as WindowsHostProtocol).accept(value) : (protocol as PosixHostProtocol).accept(value);
          if (["ready", "checked", "legacy-ready"].includes(message.type) && !session.configured) throw processError("XRAY_HOST_PROTOCOL_INVALID");
          return message;
        });
        for (const message of messages) session.messageWork = session.messageWork.then(() => accept(message));
        session.messageWork = session.messageWork.catch(error => {
          session.protocolFailed = true;
          this.stop(session, error && typeof error === "object" && "errorCode" in error ? String(error.errorCode) : "XRAY_HOST_PROTOCOL_INVALID");
        });
      } catch {
        session.protocolFailed = true; this.stop(session, "XRAY_HOST_PROTOCOL_INVALID");
      }
    });
    let stderr = 0;
    child.stderr.on("data", (data: Buffer) => { stderr += data.length; if (stderr > 4096) { session.protocolFailed = true; this.stop(session, "XRAY_HOST_PROTOCOL_INVALID"); } });
    child.once("error", () => this.stop(session, "XRAY_HOST_UNAVAILABLE"));
    child.once("exit", code => {
      session.exited = true; session.exitCode = code;
      session.cleanupDeadline ??= Math.min(session.ready ? Infinity : options.deadline!, performance.now() + this.deps.cleanupTimeoutMs);
      session.invalidated.abort();
      // A configuration builder may never settle. Exit cleanup cannot depend on it.
      this.timer(session, () => { void this.finish(session); }, budget(session.cleanupDeadline, this.deps.cleanupTimeoutMs));
    });
    child.once("close", code => {
      session.exited = true; session.exitCode = code; session.settleCloseEvent();
      void session.messageWork.finally(() => {
        try { decoder.finish(); } catch { session.protocolFailed = true; session.failureCode ??= "XRAY_HOST_PROTOCOL_INVALID"; }
        return this.finish(session);
      });
    });
    session.cancelListener = () => this.stop(session, "XRAY_CANCELLED");
    options.signal?.addEventListener("abort", session.cancelListener, { once: true });
    if (options.signal?.aborted) session.cancelListener();
    this.timer(session, () => { if (!session.configured && !session.exited) this.stop(session, "XRAY_PREPARE_TIMEOUT"); }, budget(workDeadline, 5000));
    this.timer(session, () => { if (mode === "check" ? !session.exited : !session.ready) this.stop(session, timeoutCode); }, budget(workDeadline, Infinity));
    if (capabilities.legacy) {
      session.messageWork = sendConfiguration().catch(() => this.stop(session, "VLESS_INVALID"));
    }
    return session;
  }
}
