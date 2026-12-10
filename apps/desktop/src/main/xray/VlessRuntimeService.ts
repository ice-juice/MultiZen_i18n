import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { performance } from "node:perf_hooks";
import { networkError } from "@multizen/types";
import type { ProxyEndpoint, VlessNode, XrayCapabilities, XrayConsumer, XrayPreflightResult, XrayState } from "@multizen/types";
import type { ProfileManager } from "@multizen/profile-manager";
import { xrayConfig } from "./config";
import { verifyXrayAssets, type VerifiedXrayAssets } from "./XrayAssetVerifier";
import { XrayProcessAdapter, type OwnedXrayProcess, type XrayConfigurationBuilder, type XrayProcessCompletion } from "./XrayProcessAdapter";
import { getXrayCapabilities } from "./XrayReleasePolicy";

interface Runtime {
  generation: string;
  node: VlessNode;
  handle: OwnedXrayProcess;
  abort: AbortController;
  leases: Map<string, XrayConsumer>;
  stopping: boolean;
  cleanupFailed: boolean;
}
const PREFLIGHT_RESOURCE_TIMEOUT_MS = 10000;
const LOOPBACK_TIMEOUT_MS = 2000;
export interface XrayLease {
  endpoint: ProxyEndpoint;
  generation: string;
  signal: AbortSignal;
  assert(): void;
  release(): void;
}
export interface XrayRuntimeDependencies {
  adapter: Pick<XrayProcessAdapter, "checkConfiguration" | "startOwned" | "stopOwned">;
  verify: typeof verifyXrayAssets;
  capabilities: () => XrayCapabilities;
  loopback: () => Promise<void>;
  /** Internal test overrides; neither renderer nor user settings supply these values. */
  startupTimeoutMs: number;
  cleanupTimeoutMs: number;
}

function safeCode(error: unknown, fallback: string): string {
  const code = error && typeof error === "object" && "errorCode" in error ? error.errorCode : undefined;
  return typeof code === "string" && /^(?:XRAY|VLESS|PROXY)_[A-Z0-9_]+$/.test(code) ? code : fallback;
}
async function bounded<T>(operation: () => Promise<T>, deadline: number, signal?: AbortSignal, errorCode = "XRAY_START_TIMEOUT"): Promise<T> {
  if (signal?.aborted) throw networkError("XRAY_CANCELLED");
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw networkError(errorCode);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  try {
    return await Promise.race([operation(), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(networkError(errorCode)), remaining);
      cancel = () => reject(networkError("XRAY_CANCELLED"));
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
    })]);
  } finally {
    if (timer) clearTimeout(timer);
    if (cancel) signal?.removeEventListener("abort", cancel);
  }
}
async function loopbackAvailable(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const server = createServer();
    const timer = setTimeout(() => { server.close(); reject(networkError("XRAY_LOOPBACK_FAILED")); }, LOOPBACK_TIMEOUT_MS);
    server.once("error", () => { clearTimeout(timer); reject(networkError("XRAY_LOOPBACK_FAILED")); });
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      server.close(error => { clearTimeout(timer); error ? reject(networkError("XRAY_LOOPBACK_FAILED")) : resolve(); });
    });
  });
}

export class VlessRuntimeService {
  private readonly running = new Map<string, Runtime>();
  private readonly transitions = new Map<string, Promise<void>>();
  private readonly failures = new Map<string, string>();
  private readonly cleanupFailures = new Map<string, XrayProcessCompletion>();
  private readonly drafts = new Map<string, VlessNode>();
  private readonly pending = new Map<string, AbortController>();
  private readonly queue: Array<{ grant: () => void }> = [];
  private readonly deps: XrayRuntimeDependencies;
  private disposed = false;
  private closingDeadline?: number;
  private starters = 0;

  constructor(
    private readonly profiles: ProfileManager,
    private readonly directory: string | (() => Promise<string>),
    private readonly changed: (kind?: "usage") => void,
    dependencies: Partial<XrayRuntimeDependencies> = {},
  ) {
    this.deps = { adapter: new XrayProcessAdapter(), verify: verifyXrayAssets, capabilities: getXrayCapabilities,
      loopback: loopbackAvailable, startupTimeoutMs: 30000, cleanupTimeoutMs: 5000, ...dependencies };
  }

  /** Include in the instance-store deletion guard, including failed cleanup ownership. */
  hasOwnedResources(id: string): boolean {
    return this.running.has(id) || this.cleanupFailures.has(id) || this.pending.has(id) || this.transitions.has(id);
  }

  states(): XrayState[] {
    return this.profiles.xrayInstances.list().map(instance => {
      const runtime = this.running.get(instance.id), failedCleanup = this.cleanupFailures.get(instance.id);
      const node = this.profiles.proxies.vless.get(instance.proxyId);
      return { ...instance,
        status: runtime?.cleanupFailed || failedCleanup ? "failed"
          : this.transitions.has(instance.id) ? runtime ? "stopping" : "starting"
          : runtime ? runtime.abort.signal.aborted ? "failed" : "ready"
          : this.failures.has(instance.id) ? "failed" : "stopped",
        generation: runtime?.generation ?? failedCleanup?.generation,
        port: runtime?.handle.endpoint.port, pid: runtime?.handle.corePid,
        nodeRevision: runtime?.node.revision, nodeName: node.name,
        pending: !!runtime && node.revision !== runtime.node.revision,
        consumers: runtime ? [...runtime.leases.values()] : [], errorCode: this.failures.get(instance.id) };
    });
  }

  inspect(id: string): { endpoint: ProxyEndpoint; generation: string; node: VlessNode; name: string; signal: AbortSignal } {
    this.assertAvailable();
    const runtime = this.running.get(id);
    if (this.disposed || !runtime || runtime.abort.signal.aborted || runtime.handle.signal.aborted
      || runtime.cleanupFailed || this.transitions.has(id)) throw networkError("XRAY_NOT_READY");
    return { endpoint: { ...runtime.handle.endpoint }, generation: runtime.generation, node: runtime.node,
      name: this.drafts.get(id)?.name ?? this.profiles.xrayInstances.get(id).name, signal: runtime.abort.signal };
  }

  acquire(id: string, consumer: XrayConsumer, expected?: string): XrayLease {
    const info = this.inspect(id), runtime = this.running.get(id)!;
    if (expected && expected !== info.generation) throw networkError("XRAY_GENERATION_EXPIRED");
    const token = randomUUID();
    runtime.leases.set(token, consumer);
    this.changed("usage");
    let released = false;
    return { endpoint: info.endpoint, generation: runtime.generation, signal: runtime.abort.signal,
      assert: () => {
        this.assertAvailable();
        if (released || runtime.abort.signal.aborted || runtime.handle.signal.aborted || this.running.get(id) !== runtime)
          throw networkError("XRAY_GENERATION_EXPIRED");
      },
      release: () => { if (!released) { released = true; runtime.leases.delete(token); this.changed("usage"); } },
    };
  }

  private assertAvailable(): XrayCapabilities {
    const capability = this.deps.capabilities();
    if (capability.availability !== "supported") throw networkError(capability.availability === "disabled" ? "XRAY_PLATFORM_DISABLED" : "XRAY_PLATFORM_UNSUPPORTED");
    return capability;
  }

  private async verified(deadline: number, signal?: AbortSignal, interactivePreflight = false): Promise<VerifiedXrayAssets> {
    const capability = this.assertAvailable();
    const resourceTimeout = interactivePreflight ? "XRAY_PREFLIGHT_TIMEOUT" : "XRAY_START_TIMEOUT";
    const directory = await bounded(() => typeof this.directory === "string" ? Promise.resolve(this.directory) : this.directory(), deadline, signal, resourceTimeout);
    const assets = await bounded(() => this.deps.verify(directory), deadline, signal, resourceTimeout);
    if (assets.platformKey !== capability.platformKey) throw networkError("XRAY_ARCH_MISMATCH");
    this.profiles.proxies.vless.checkEncryption();
    // Electron safeStorage is synchronous and macOS may wait for the user's
    // Keychain decision. A successful decision must not expire a loopback test
    // that has not started. Only the explicit preflight gets a fresh local-I/O
    // budget; enable/restore keep their existing absolute startup deadline.
    const loopbackDeadline = interactivePreflight ? performance.now() + LOOPBACK_TIMEOUT_MS : deadline;
    try { await bounded(this.deps.loopback, loopbackDeadline, signal, "XRAY_LOOPBACK_FAILED"); }
    catch (error) { throw networkError(safeCode(error, "XRAY_LOOPBACK_FAILED")); }
    this.assertAvailable();
    return assets;
  }

  async preflight(): Promise<XrayPreflightResult> {
    try {
      const assets = await this.verified(performance.now() + PREFLIGHT_RESOURCE_TIMEOUT_MS, undefined, true);
      return { version: assets.version, platform: assets.platformKey, integrity: true, loopback: true, storage: true };
    } catch (error) { throw networkError(safeCode(error, "XRAY_PREFLIGHT_FAILED")); }
  }

  enable(id: string): Promise<void> {
    return this.serial(id, async () => {
      this.assertAvailable();
      if (this.cleanupFailures.has(id) || this.running.get(id)?.cleanupFailed) throw networkError("XRAY_CLEANUP_FAILED");
      const current = this.running.get(id);
      if (current && !current.abort.signal.aborted) { this.failures.delete(id); return; }
      if (current) throw networkError("XRAY_NOT_READY");
      await this.start(id);
    });
  }

  disable(id: string): Promise<void> {
    return this.serial(id, async () => {
      if (this.running.get(id)?.leases.size) throw networkError("XRAY_IN_USE");
      await this.stop(id);
      this.profiles.xrayInstances.setEnabled(id, false);
      this.failures.delete(id);
    });
  }

  restart(id: string): Promise<void> {
    return this.serial(id, async () => {
      this.assertAvailable();
      if (this.running.get(id)?.leases.size) throw networkError("XRAY_IN_USE");
      await this.stop(id);
      await this.start(id);
    });
  }

  async restore(): Promise<void> {
    for (const instance of this.profiles.xrayInstances.list()) {
      if (this.disposed) break;
      if (instance.enabled) await this.enable(instance.id).catch(error => {
        this.failures.set(instance.id, safeCode(error, "XRAY_START_FAILED")); this.changed();
      });
    }
  }

  async testDraft<T>(node: VlessNode, test: (id: string) => Promise<T>): Promise<T> {
    this.assertAvailable();
    const id = "draft_" + randomUUID();
    this.drafts.set(id, structuredClone(node));
    try { await this.enable(id); return await test(id); }
    finally { try { await this.stop(id); } finally { this.drafts.delete(id); } }
  }

  async closeAll(): Promise<void> {
    if (this.disposed && !this.running.size && !this.cleanupFailures.size && !this.pending.size && !this.transitions.size) return;
    this.disposed = true;
    const deadline = this.closingDeadline ??= performance.now() + this.deps.cleanupTimeoutMs;
    for (const controller of this.pending.values()) controller.abort();
    const operations = [...this.transitions.values(), ...[...this.running.keys()].map(id => this.stop(id, deadline))];
    await bounded(() => Promise.allSettled(operations), deadline, undefined, "XRAY_CLEANUP_FAILED");
    if (this.running.size || this.cleanupFailures.size) throw networkError("XRAY_CLEANUP_FAILED");
  }

  private serial(id: string, action: () => Promise<void>): Promise<void> {
    if (this.disposed) return Promise.reject(networkError("XRAY_NOT_READY"));
    const previous = this.transitions.get(id);
    const promise = (previous ? previous.catch(() => {}) : Promise.resolve()).then(() => {
      if (this.disposed) throw networkError("XRAY_NOT_READY");
      return action();
    });
    this.transitions.set(id, promise);
    this.changed();
    return promise.catch(error => {
      const code = this.cleanupFailures.has(id) || this.running.get(id)?.cleanupFailed ? "XRAY_CLEANUP_FAILED" : safeCode(error, "XRAY_START_FAILED");
      if (code !== "XRAY_IN_USE") this.failures.set(id, code);
      throw networkError(code);
    }).finally(() => {
      if (this.transitions.get(id) === promise) this.transitions.delete(id);
      this.changed();
    });
  }

  private async takeSlot(signal: AbortSignal, deadline: number): Promise<void> {
    if (this.disposed || signal.aborted) throw networkError("XRAY_CANCELLED");
    if (performance.now() >= deadline) throw networkError("XRAY_START_TIMEOUT");
    if (this.starters < 2) { this.starters++; return; }
    if (this.queue.length >= 32) throw networkError("XRAY_START_FAILED");
    await new Promise<void>((resolve, reject) => {
      const finish = (allowed: boolean) => {
        const index = this.queue.indexOf(waiter);
        if (index < 0) return;
        this.queue.splice(index, 1);
        clearTimeout(timer); signal.removeEventListener("abort", cancel);
        if (allowed && !this.disposed && !signal.aborted && performance.now() < deadline) { this.starters++; resolve(); }
        else reject(networkError(signal.aborted || this.disposed ? "XRAY_CANCELLED" : "XRAY_START_TIMEOUT"));
      };
      const waiter = { grant: () => finish(true) };
      const timer = setTimeout(() => finish(false), Math.max(0, deadline - performance.now()));
      const cancel = () => finish(false);
      this.queue.push(waiter); signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
    });
  }

  private retainCleanupFailure(id: string, error: unknown): void {
    const completion = error && typeof error === "object" && "completion" in error ? error.completion as XrayProcessCompletion | undefined : undefined;
    if (completion?.cleanupConfirmed === false) { this.cleanupFailures.set(id, completion); this.failures.set(id, "XRAY_CLEANUP_FAILED"); }
  }

  private async start(id: string): Promise<void> {
    const controller = new AbortController(), deadline = performance.now() + this.deps.startupTimeoutMs;
    this.pending.set(id, controller);
    let slot = false;
    try {
      await this.takeSlot(controller.signal, deadline); slot = true;
      const assets = await this.verified(deadline, controller.signal);
      const node = structuredClone(this.drafts.get(id) ?? this.profiles.proxies.vless.resolve(this.profiles.xrayInstances.get(id).proxyId));
      const builder: XrayConfigurationBuilder = context => xrayConfig(node, context.entryProtocol === "http"
        ? { entryProtocol: "http", udsPath: context.udsPath! } : { entryProtocol: "socks5", port: context.port! });
      try { await this.deps.adapter.checkConfiguration(assets, builder, { signal: controller.signal, deadline }); }
      catch (error) {
        const legacy = assets.platformKey === "win32-x64" && assets.manifestSchemaVersion === 1
          && safeCode(error, "") === "XRAY_HOST_CAPABILITY_UNAVAILABLE" && !!error && typeof error === "object" && "legacyLimited" in error && error.legacyLimited === true;
        if (!legacy) throw error;
      }
      for (let attempt = 0; attempt < 5; attempt++) {
        if (this.disposed || controller.signal.aborted) throw networkError("XRAY_CANCELLED");
        this.assertAvailable();
        if (performance.now() >= deadline) throw networkError("XRAY_START_TIMEOUT");
        let handle: OwnedXrayProcess;
        try { handle = await this.deps.adapter.startOwned(assets, builder, { generation: randomUUID(), signal: controller.signal, deadline }); }
        catch (error) {
          this.retainCleanupFailure(id, error);
          const completion = error && typeof error === "object" && "completion" in error ? error.completion as XrayProcessCompletion | undefined : undefined;
          if (completion?.retryable === true && completion.cleanupConfirmed && completion.reason === "PORT_BIND_CONFLICT"
            && completion.exitCode === 9 && !controller.signal.aborted && !this.disposed && performance.now() < deadline && attempt < 4) continue;
          throw error;
        }
        const runtime = this.track(id, node, handle);
        if (this.disposed || controller.signal.aborted || handle.signal.aborted) {
          await this.stop(id, this.closingDeadline ?? deadline);
          throw networkError("XRAY_CANCELLED");
        }
        try {
          this.assertAvailable();
          if (!this.drafts.has(id)) this.profiles.xrayInstances.setEnabled(id, true);
        } catch (error) { await this.stop(id, deadline); throw error; }
        if (runtime.abort.signal.aborted) throw networkError("XRAY_START_FAILED");
        this.failures.delete(id); this.changed(); return;
      }
      throw networkError("XRAY_START_FAILED");
    } catch (error) { this.retainCleanupFailure(id, error); throw error; }
    finally {
      this.pending.delete(id);
      if (slot) { this.starters--; this.queue[0]?.grant(); }
    }
  }

  private track(id: string, node: VlessNode, handle: OwnedXrayProcess): Runtime {
    const runtime: Runtime = { generation: handle.generation, node, handle, abort: new AbortController(), leases: new Map(), stopping: false, cleanupFailed: false };
    this.running.set(id, runtime);
    const invalidate = () => {
      runtime.abort.abort();
      if (this.running.get(id) === runtime && !runtime.stopping) { this.failures.set(id, "XRAY_CRASHED"); this.changed(); }
    };
    handle.signal.addEventListener("abort", invalidate, { once: true });
    if (handle.signal.aborted) invalidate();
    void handle.closed.then(completion => {
      handle.signal.removeEventListener("abort", invalidate);
      runtime.abort.abort();
      if (this.running.get(id) !== runtime) return;
      if (completion.cleanupConfirmed) {
        this.running.delete(id);
        if (!runtime.stopping) this.failures.set(id, "XRAY_CRASHED");
      } else {
        runtime.cleanupFailed = true; this.cleanupFailures.set(id, completion); this.failures.set(id, "XRAY_CLEANUP_FAILED");
      }
      this.changed();
    });
    return runtime;
  }

  private async stop(id: string, deadline = performance.now() + this.deps.cleanupTimeoutMs): Promise<void> {
    const runtime = this.running.get(id);
    if (this.cleanupFailures.has(id) || runtime?.cleanupFailed) throw networkError("XRAY_CLEANUP_FAILED");
    if (!runtime) return;
    runtime.stopping = true; runtime.abort.abort(); this.changed();
    try {
      await this.deps.adapter.stopOwned(runtime.handle, { deadline });
      if (this.running.get(id) === runtime) this.running.delete(id);
      this.failures.delete(id);
    } catch (error) {
      runtime.cleanupFailed = true; this.retainCleanupFailure(id, error); this.failures.set(id, "XRAY_CLEANUP_FAILED");
      throw networkError("XRAY_CLEANUP_FAILED");
    } finally { this.changed(); }
  }
}
