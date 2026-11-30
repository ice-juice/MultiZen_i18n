import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { createServer, connect } from "node:net";
import { join } from "node:path";
import { networkError } from "@multizen/types";
import type { ProxyEndpoint, VlessNode, XrayConsumer, XrayState } from "@multizen/types";
import type { ProfileManager } from "@multizen/profile-manager";
import { xrayConfig } from "./config";

interface Runtime {
  generation: string;
  node: VlessNode;
  port: number;
  pid: number;
  host: ChildProcessWithoutNullStreams;
  abort: AbortController;
  leases: Map<string, XrayConsumer>;
  closed: Promise<void>;
}
export interface XrayLease {
  endpoint: ProxyEndpoint;
  generation: string;
  signal: AbortSignal;
  assert(): void;
  release(): void;
}
export class VlessRuntimeService {
  private running = new Map<string, Runtime>();
  private transitions = new Map<string, Promise<unknown>>();
  private failures = new Map<string, string>();
  private reserved = new Set<number>();
  private disposed = false;
  private drafts = new Map<string, VlessNode>();
  private starters = 0;
  private queue: Array<() => void> = [];
  constructor(
    private profiles: ProfileManager,
    private directory: string,
    private changed: (kind?: "usage") => void,
  ) {}
  states(): XrayState[] {
    return this.profiles.xrayInstances.list().map((i) => {
      const r = this.running.get(i.id);
      const node = this.profiles.proxies.vless.get(i.proxyId);
      return {
        ...i,
        status: this.transitions.has(i.id)
          ? r
            ? "stopping"
            : "starting"
          : r
            ? "ready"
            : this.failures.has(i.id)
              ? "failed"
              : "stopped",
        generation: r?.generation,
        port: r?.port,
        pid: r?.pid,
        nodeRevision: r?.node.revision,
        nodeName: node.name,
        pending: !!r && node.revision !== r.node.revision,
        consumers: r ? [...r.leases.values()] : [],
        errorCode: this.failures.get(i.id),
      };
    });
  }
  inspect(id: string): {
    endpoint: ProxyEndpoint;
    generation: string;
    node: VlessNode;
    name: string;
    signal: AbortSignal;
  } {
    const r = this.running.get(id);
    if (
      this.disposed ||
      !r ||
      r.abort.signal.aborted ||
      r.host.exitCode !== null ||
      this.transitions.has(id)
    )
      throw networkError("XRAY_NOT_READY");
    return {
      endpoint: { type: "socks5", host: "127.0.0.1", port: r.port },
      generation: r.generation,
      node: r.node,
      name: this.drafts.get(id)?.name ?? this.profiles.xrayInstances.get(id).name,
      signal: r.abort.signal,
    };
  }
  acquire(id: string, consumer: XrayConsumer, expected?: string): XrayLease {
    const info = this.inspect(id);
    if (expected && expected !== info.generation) throw networkError("XRAY_GENERATION_EXPIRED");
    const r = this.running.get(id)!;
    const token = randomUUID();
    r.leases.set(token, consumer);
    this.changed("usage");
    let released = false;
    return {
      endpoint: info.endpoint,
      generation: r.generation,
      signal: r.abort.signal,
      assert: () => {
        if (
          released ||
          r.abort.signal.aborted ||
          this.running.get(id) !== r ||
          r.host.exitCode !== null
        )
          throw networkError("XRAY_GENERATION_EXPIRED");
      },
      release: () => {
        if (!released) {
          released = true;
          r.leases.delete(token);
          this.changed("usage");
        }
      },
    };
  }
  async preflight(): Promise<{
    version: string;
    platform: string;
    integrity: true;
    loopback: true;
    storage: true;
  }> {
    if (process.platform !== "win32" || process.arch !== "x64")
      throw networkError("XRAY_PLATFORM_UNSUPPORTED");
    try {
      this.profiles.proxies.vless.checkEncryption();
      const m = JSON.parse(await readFile(join(this.directory, "manifest.json"), "utf8"));
      const host = JSON.parse(await readFile(join(this.directory, "host-integrity.json"), "utf8"));
      for (const [file, sha] of [
        ["xray.exe", m.executableSha256],
        ["XrayHost.exe", host.sha256],
      ]) {
        const b = await readFile(join(this.directory, file));
        if (
          createHash("sha256").update(b).digest("hex") !== sha ||
          b.readUInt16LE(b.readUInt32LE(0x3c) + 4) !== 0x8664
        )
          throw Error();
      }
      const p = await this.allocate();
      this.reserved.delete(p);
      return {
        version: m.version,
        platform: "windows-x64",
        integrity: true,
        loopback: true,
        storage: true,
      };
    } catch {
      throw networkError("XRAY_PREFLIGHT_FAILED");
    }
  }
  enable(id: string): Promise<void> {
    if (this.running.has(id) && !this.transitions.has(id)) return Promise.resolve();
    return this.serial(id, async () => {
      if (this.running.has(id)) return;
      await this.start(id);
    });
  }
  disable(id: string): Promise<void> {
    return this.serial(id, async () => {
      const r = this.running.get(id);
      if (r?.leases.size) throw networkError("XRAY_IN_USE");
      await this.stop(id);
      this.profiles.xrayInstances.setEnabled(id, false);
    });
  }
  restart(id: string): Promise<void> {
    return this.serial(id, async () => {
      if (this.running.get(id)?.leases.size) throw networkError("XRAY_IN_USE");
      await this.stop(id);
      await this.start(id);
    });
  }
  async restore(): Promise<void> {
    for (const i of this.profiles.xrayInstances.list())
      if (i.enabled) await this.enable(i.id).catch(() => {});
  }
  async testDraft<T>(node: VlessNode, test: (id: string) => Promise<T>): Promise<T> {
    const id = "draft_" + randomUUID();
    this.drafts.set(id, node);
    try {
      await this.enable(id);
      return await test(id);
    } finally {
      await this.stop(id);
      this.drafts.delete(id);
    }
  }
  async closeAll(): Promise<void> {
    this.disposed = true;
    await Promise.allSettled([...this.transitions.values()]);
    await Promise.all([...this.running.keys()].map((id) => this.stop(id)));
  }
  private serial(id: string, action: () => Promise<void>): Promise<void> {
    const old = this.transitions.get(id);
    if (old) return old.then(() => this.serial(id, action)) as Promise<void>;
    if (this.disposed) return Promise.reject(networkError("XRAY_NOT_READY"));
    const promise = Promise.resolve().then(action);
    this.transitions.set(id, promise);
    this.changed();
    return promise.finally(() => {
      this.transitions.delete(id);
      this.changed();
    });
  }
  private async allocate(): Promise<number> {
    const server = createServer();
    await new Promise<void>((yes, no) => {
      server.once("error", no);
      server.listen(0, "127.0.0.1", yes);
    });
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((yes) => server.close(() => yes()));
    if (this.reserved.has(port)) return this.allocate();
    this.reserved.add(port);
    return port;
  }
  private async start(id: string): Promise<void> {
    if(this.queue.length>=32)throw networkError("XRAY_START_FAILED");
    if (this.starters >= 2) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.starters++;
    try {
      await this.startOwned(id);
    } catch (error) {
      this.failures.set(id,(error as {errorCode?:string}).errorCode??"XRAY_START_FAILED");
      throw error;
    } finally {
      this.starters--;
      this.queue.shift()?.();
    }
  }
  private async startOwned(id: string): Promise<void> {
    if (this.disposed) throw networkError("XRAY_NOT_READY");
    await this.preflight();
    const node =
      this.drafts.get(id) ??
      this.profiles.proxies.vless.resolve(this.profiles.xrayInstances.get(id).proxyId);
    const validation = spawn(
      join(this.directory, "xray.exe"),
      ["run", "-test", "-format=json", "-c", "stdin:"],
      {
        windowsHide: true,
        shell: false,
        stdio: ["pipe", "ignore", "ignore"],
        env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP },
      },
    );
    validation.stdin.on("error", () => {});
    validation.stdin.end(JSON.stringify(xrayConfig(node, 1)));
    const valid = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        validation.kill();
        resolve(false);
      }, 5000);
      validation.once("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
      validation.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    });
    if (!valid) throw networkError("VLESS_INVALID");
    const deadline = Date.now() + 30000;
    this.failures.delete(id);
    for (let attempt = 0; attempt < 5 && Date.now() < deadline; attempt++) {
      const port = await this.allocate();
      const host = spawn(
        join(this.directory, "XrayHost.exe"),
        [join(this.directory, "xray.exe"), String(process.pid), String(port)],
        {
          windowsHide: true,
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
          env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
        },
      );
      host.stdin.on("error", () => {});
      host.stderr.on("data", () => {});
      const closed = new Promise<void>((resolve) => {
        host.once("exit", () => resolve());
        host.once("error", () => resolve());
      });
      try {
        const pid = await new Promise<number>((yes, no) => {
          let text = "";
          const timer = setTimeout(
            () => no(networkError("XRAY_START_FAILED")),
            Math.min(11000, deadline - Date.now()),
          );
          host.once("error", () => {
            clearTimeout(timer);
            no(networkError("XRAY_START_FAILED"));
          });
          host.once("exit", () => {
            clearTimeout(timer);
            no(networkError("XRAY_START_FAILED"));
          });
          host.stdout.on("data", (b) => {
            text += b.toString();
            if (text.length > 1024) {
              clearTimeout(timer);
              no(networkError("XRAY_START_FAILED"));
              return;
            }
            if (text.includes("\n")) {
              clearTimeout(timer);
              try {
                const msg = JSON.parse(text.trim());
                if (msg.ready && Number.isInteger(msg.pid)) yes(msg.pid);
                else no(networkError("XRAY_START_FAILED"));
              } catch {
                no(networkError("XRAY_START_FAILED"));
              }
            }
          });
          host.stdin.write(JSON.stringify(xrayConfig(node, port)) + "\n");
        });
        await this.socksReady(port);
        if (this.disposed || host.exitCode !== null) throw networkError("XRAY_START_FAILED");
        const r: Runtime = {
          generation: randomUUID(),
          node,
          port,
          pid,
          host,
          abort: new AbortController(),
          leases: new Map(),
          closed,
        };
        this.running.set(id, r);
        void closed.then(() => {
          if (this.running.get(id) === r) {
            r.abort.abort();
            this.running.delete(id);
            this.reserved.delete(port);
            this.failures.set(id, "XRAY_CRASHED");
            this.changed();
          }
        });
        if (!this.drafts.has(id)) this.profiles.xrayInstances.setEnabled(id, true);
        this.changed();
        return;
      } catch {
        const retry=host.exitCode===9;
        host.stdin.end();
        host.kill();
        await closed;
        this.reserved.delete(port);
        if(!retry)break;
      }
    }
    this.failures.set(id, "XRAY_START_FAILED");
    throw networkError("XRAY_START_FAILED");
  }
  private async stop(id: string): Promise<void> {
    const r = this.running.get(id);
    if (!r) return;
    this.running.delete(id);
    r.abort.abort();
    r.host.stdin.end();
    const timer = setTimeout(() => r.host.kill(), 2000);
    await r.closed;
    clearTimeout(timer);
    this.reserved.delete(r.port);
    this.changed();
  }
  private socksReady(port: number): Promise<void> {
    return new Promise((yes, no) => {
      const s = connect(port, "127.0.0.1");
      const timer = setTimeout(() => {
        s.destroy();
        no(networkError("XRAY_START_FAILED"));
      }, 2000);
      s.once("connect", () => s.write(Buffer.from([5, 1, 0])));
      s.once("error", () => {
        clearTimeout(timer);
        no(networkError("XRAY_START_FAILED"));
      });
      s.once("data", (b) => {
        clearTimeout(timer);
        s.destroy();
        if (b[0] === 5 && b[1] === 0) yes();
        else no(networkError("XRAY_START_FAILED"));
      });
    });
  }
}
