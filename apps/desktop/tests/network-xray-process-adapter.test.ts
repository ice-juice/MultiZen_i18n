import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { performance as monotonicClock } from "node:perf_hooks";
import type { spawn as Spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { XrayProcessAdapter } from "../src/main/xray/XrayProcessAdapter";
import type { VerifiedXrayAssets } from "../src/main/xray/XrayAssetVerifier";

const assets: VerifiedXrayAssets = { platformKey: "win32-x64", version: "26.11.9", corePath: "C:/fixture/xray.exe", hostPath: "C:/fixture/XrayHost.exe", entryProtocol: "socks5", hostProtocolVersion: 1, manifestSchemaVersion: 2, coreSha256: "a".repeat(64), hostSha256: "b".repeat(64), integrity: true };
const configuration = ({ port }: { port?: number }) => ({ inbounds: [{ listen: "127.0.0.1", port, protocol: "socks", settings: { auth: "noauth", udp: false } }], outbounds: [{ protocol: "blackhole" }] });

class FixtureChild extends EventEmitter {
  stdout = new PassThrough(); stderr = new PassThrough();
  stdin: Writable;
  exitCode: number | null = null;
  writes: Buffer[] = [];
  signals: unknown[] = [];
  ended = false;
  corePid: number;
  constructor(public pid: number, onInput: (child: FixtureChild) => void, onEnd: (child: FixtureChild) => void) {
    super(); this.corePid = pid + 1000;
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => { this.writes.push(Buffer.from(chunk)); queueMicrotask(() => { onInput(this); callback(); }); },
      final: callback => { onEnd(this); callback(); },
    });
  }
  roles() { return { host: { pid: this.pid, start: "133400000000000000" }, core: { pid: this.corePid, start: "133400000000000001" } }; }
  message(value: unknown) { this.stdout.write(JSON.stringify(value) + "\n"); }
  terminate(code = 0) {
    if (this.ended) return;
    this.ended = true; this.exitCode = code;
    this.emit("exit", code, null);
    this.stdout.end(); this.stderr.end();
    queueMicrotask(() => this.emit("close", code, null));
  }
  kill(signal?: unknown) { this.signals.push(signal); this.terminate(0); return true; }
}

function fixture(options: { unknownAfterExit?: boolean; inspectNeverAfterExit?: boolean; queryNever?: boolean; closeBeforeStarted?: boolean; ignoreEof?: boolean; oldVersion?: boolean; onInput?: (child: FixtureChild, checking: boolean) => void } = {}) {
  const children: FixtureChild[] = [], launches: Array<{ file: string; argv: string[]; options: unknown }> = [];
  let sequence = 100;
  const spawn = ((file: string, argv: string[], spawnOptions: unknown) => {
    const query = argv[0] === "--version";
    const checking = argv[0] === "--check";
    const child = new FixtureChild(sequence++, current => {
      if (query) return;
      if (options.onInput) { options.onInput(current, checking); return; }
      if (checking) { current.message({ checked: true, pid: current.corePid, ...current.roles() }); queueMicrotask(() => current.terminate()); }
      else current.message({ ready: true, pid: current.corePid, ...current.roles() });
    }, current => { if (!query && !options.ignoreEof) queueMicrotask(() => current.terminate()); });
    launches.push({ file, argv, options: spawnOptions });
    children.push(child);
    if (query && options.queryNever) {
      child.kill = signal => { child.signals.push(signal); return true; };
      return child;
    }
    queueMicrotask(() => {
      if (query) {
        if (options.oldVersion) { child.terminate(2); return; }
        child.message({ hostProtocolVersion: 1, entryProtocol: "socks5", platformKey: "win32-x64", modes: ["serve", "check"], capabilities: ["started-identities", "inspect"] });
        child.terminate();
      } else if (options.closeBeforeStarted) child.terminate(10);
      else child.message({ started: true, ...child.roles() });
    });
    return child;
  }) as unknown as typeof Spawn;
  const verify = vi.fn(async () => assets);
  const adapter = new XrayProcessAdapter({ spawn, verify,
    inspect: async (_assets, identity) => {
      const child = children.find(item => item.pid === identity.pid || item.corePid === identity.pid);
      if (child?.ended && options.inspectNeverAfterExit) return new Promise<never>(() => {});
      return child && !child.ended ? { pid: identity.pid, start: identity.start, status: "same-running" }
        : options.unknownAfterExit ? { pid: identity.pid, start: null, status: "unknown" } : { pid: identity.pid, start: null, status: "missing" };
    }, endpointReady: async () => {}, portReleased: async () => true, gracefulStopMs: 10, cleanupTimeoutMs: 100 });
  return { adapter, children, launches, verify, active: () => children.find(child => !child.ended) };
}

describe("owned Xray process adapter control flow", () => {
  it("sends configuration only after started identities and keeps stdin open until stop", async () => {
    const f = fixture();
    const handle = await f.adapter.startOwned(assets, configuration, { requestedPort: 45678 });
    const child = f.active()!;
    expect(handle.endpoint).toEqual({ type: "socks5", host: "127.0.0.1", port: 45678 });
    expect(child.writes).toHaveLength(1);
    expect(child.writes[0]!.at(-1)).toBe(10);
    expect(child.stdin.writableEnded).toBe(false);
    expect(f.launches.every(launch => (launch.options as { shell: boolean }).shell === false)).toBe(true);
    const result = await f.adapter.stopOwned(handle);
    expect(result.cleanupConfirmed).toBe(true);
    expect(handle.signal.aborted).toBe(true);
    expect(child.stdin.writableEnded).toBe(true);
  });

  it("uses the supervised Windows check mode and waits for cleanup before resolving", async () => {
    const f = fixture();
    await f.adapter.checkConfiguration(assets, configuration);
    expect(f.launches.some(item => item.argv[0] === "--check")).toBe(true);
    expect(f.launches.every(item => item.file === assets.hostPath && !item.argv.includes("-test"))).toBe(true);
    expect(f.children.every(child => child.ended)).toBe(true);
  });

  it("allows a slow verified configuration check within one bounded work budget", async () => {
    const f = fixture();
    let now = 1000;
    const clock = vi.spyOn(monotonicClock, "now").mockImplementation(() => now);
    f.verify.mockImplementation(async () => { now += 800; return assets; });
    try {
      await f.adapter.checkConfiguration(assets, context => {
        now += 5000;
        return configuration(context);
      });
      expect(f.children.every(child => child.ended)).toBe(true);
      expect(f.launches.filter(item => item.argv[0] === "--check")).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it("does not extend an earlier caller deadline after verification", async () => {
    const f = fixture();
    let now = 1000, calls = 0;
    const clock = vi.spyOn(monotonicClock, "now").mockImplementation(() => now);
    f.verify.mockImplementation(async () => { if (++calls === 2) now += 4000; return assets; });
    try {
      await expect(f.adapter.checkConfiguration(assets, configuration, { deadline: now + 4000 }))
        .rejects.toMatchObject({ errorCode: "XRAY_CHECK_TIMEOUT" });
      expect(f.launches.map(item => item.argv[0])).toEqual(["--version"]);
      expect(f.children.every(child => child.ended)).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it("keeps configuration failure diagnostics opt-in and free of builder secrets", async () => {
    const f = fixture();
    const output = vi.spyOn(console, "error").mockImplementation(() => {});
    const builder = () => { throw new Error("fixture-secret-not-for-logs"); };
    vi.stubEnv("MULTIZEN_XRAY_DIAGNOSTICS", "0");
    try {
      await expect(f.adapter.checkConfiguration(assets, builder)).rejects.toBeDefined();
      expect(output).not.toHaveBeenCalled();
      vi.stubEnv("MULTIZEN_XRAY_DIAGNOSTICS", "1");
      await expect(f.adapter.checkConfiguration(assets, builder)).rejects.toBeDefined();
      expect(output).toHaveBeenCalledTimes(1);
      const line = String(output.mock.calls[0]![0]);
      expect(line).toContain("[multizen-xray] check-failure ");
      expect(line).not.toContain("fixture-secret");
      expect(JSON.parse(line.split("check-failure ")[1]!)).toMatchObject({
        phase: "native-check-and-cleanup", configured: false, identitiesReceived: true,
      });
      expect(f.children.every(child => child.ended)).toBe(true);
    } finally { output.mockRestore(); vi.unstubAllEnvs(); }
  });

  it("retains a finite configuration work limit without a caller deadline", async () => {
    const f = fixture();
    let now = 1000, calls = 0;
    const clock = vi.spyOn(monotonicClock, "now").mockImplementation(() => now);
    f.verify.mockImplementation(async () => { if (++calls === 2) now += 16000; return assets; });
    try {
      await expect(f.adapter.checkConfiguration(assets, configuration))
        .rejects.toMatchObject({ errorCode: "XRAY_CHECK_TIMEOUT" });
      expect(f.launches.map(item => item.argv[0])).toEqual(["--version"]);
    } finally { clock.mockRestore(); }
  });

  it("cancels a pending builder without ever writing its later-resolved config", async () => {
    const f = fixture(), cancellation = new AbortController();
    let complete!: (value: unknown) => void;
    const builder = vi.fn(() => new Promise<unknown>(resolve => { complete = resolve; }));
    const result = f.adapter.startOwned(assets, builder, { signal: cancellation.signal, requestedPort: 45678 });
    const rejected = expect(result).rejects.toMatchObject({ errorCode: "XRAY_CANCELLED" });
    await vi.waitFor(() => expect(builder).toHaveBeenCalledTimes(1));
    const child = f.active()!;
    cancellation.abort();
    complete(configuration({ port: 45678 }));
    await rejected;
    expect(child.writes).toHaveLength(0);
    expect(child.ended).toBe(true);
  });

  it("keeps unknown process observations as cleanup failure rather than reporting stopped", async () => {
    const f = fixture({ unknownAfterExit: true });
    const handle = await f.adapter.startOwned(assets, configuration, { requestedPort: 45678 });
    await expect(f.adapter.stopOwned(handle)).rejects.toMatchObject({ errorCode: "XRAY_CLEANUP_FAILED" });
    await expect(handle.closed).resolves.toMatchObject({ cleanupConfirmed: false, retryable: false });
  });

  it("does not claim cleanup when the host dies before identifying its child", async () => {
    const f = fixture({ closeBeforeStarted: true });
    await expect(f.adapter.startOwned(assets, configuration, { requestedPort: 45678 })).rejects.toMatchObject({ errorCode: "XRAY_CLEANUP_FAILED" });
    expect(f.children.filter(child => !child.ended)).toHaveLength(0);
  });

  it("rejects oversized configuration without sending partial credentials", async () => {
    const f = fixture();
    const builder = ({ port }: { port?: number }) => ({ ...configuration({ port }), synthetic: "x".repeat(65536) });
    await expect(f.adapter.startOwned(assets, builder, { requestedPort: 45678 })).rejects.toMatchObject({ errorCode: "XRAY_CONFIG_INPUT_LIMIT" });
    expect(f.children.flatMap(child => child.writes)).toHaveLength(0);
  });

  it("rejects changed verified assets before spawning any process", async () => {
    const f = fixture();
    f.verify.mockResolvedValue({ ...assets, hostSha256: "c".repeat(64) });
    await expect(f.adapter.startOwned(assets, configuration)).rejects.toMatchObject({ errorCode: "XRAY_ASSET_CHANGED" });
    expect(f.launches).toHaveLength(0);
  });

  it("does not silently run bare core -test for a truly legacy host", async () => {
    const f = fixture({ oldVersion: true });
    const old = { ...assets, manifestSchemaVersion: 1 as const };
    f.verify.mockResolvedValue(old);
    await expect(f.adapter.checkConfiguration(old, configuration)).rejects.toMatchObject({ errorCode: "XRAY_HOST_CAPABILITY_UNAVAILABLE", legacyLimited: true });
    expect(f.launches).toHaveLength(1);
    expect(f.launches[0]!.argv).toEqual(["--version", "--json"]);
  });

  it("escalates an unresponsive owned host only after checking its saved identity", async () => {
    const f = fixture({ ignoreEof: true });
    const handle = await f.adapter.startOwned(assets, configuration, { requestedPort: 45678 });
    const child = f.active()!;
    expect((await f.adapter.stopOwned(handle)).cleanupConfirmed).toBe(true);
    expect(child.signals).toEqual(["SIGKILL"]);
  });

  it("does not accept checked output when the host remains alive beyond the deadline", async () => {
    const f = fixture({ ignoreEof: true, onInput: child => child.message({ checked: true, pid: child.corePid, ...child.roles() }) });
    await expect(f.adapter.checkConfiguration(assets, configuration, { deadline: performance.now() + 150 }))
      .rejects.toMatchObject({ errorCode: "XRAY_CHECK_TIMEOUT" });
    expect(f.children.every(child => child.ended)).toBe(true);
  });

  it("bounds a hung version query by the caller deadline without a second one-second wait", async () => {
    const f = fixture({ queryNever: true }), started = performance.now();
    await expect(f.adapter.version(assets, { deadline: started + 40 })).rejects.toMatchObject({ errorCode: "XRAY_HOST_QUERY_TIMEOUT" });
    expect(performance.now() - started).toBeLessThan(300);
    expect(f.children[0]!.signals).toEqual(["SIGKILL"]);
  });

  it("counts asset verification in the deadline and does not launch after a stuck verifier", async () => {
    const f = fixture(), started = performance.now();
    f.verify.mockImplementation(() => new Promise<never>(() => {}));
    await expect(f.adapter.version(assets, { deadline: started + 40 })).rejects.toMatchObject({ errorCode: "XRAY_HOST_QUERY_TIMEOUT" });
    expect(performance.now() - started).toBeLessThan(300);
    expect(f.launches).toHaveLength(0);
  });

  it("shares one hard budget across verification, pending configuration and failed cleanup", async () => {
    const f = fixture({ inspectNeverAfterExit: true });
    f.verify.mockImplementation(async () => { await new Promise(resolve => setTimeout(resolve, 20)); return assets; });
    const started = performance.now();
    await expect(f.adapter.checkConfiguration(assets, () => new Promise<never>(() => {}), { deadline: started + 180 }))
      .rejects.toMatchObject({ errorCode: "XRAY_CLEANUP_FAILED", completion: { cleanupConfirmed: false } });
    expect(performance.now() - started).toBeLessThan(380);
    expect(f.children.flatMap(child => child.writes)).toHaveLength(0);
    expect(f.children.every(child => child.ended)).toBe(true);
  });

  it("bounds identity cleanup by the stop deadline even if the observer never resolves", async () => {
    const f = fixture({ inspectNeverAfterExit: true });
    const handle = await f.adapter.startOwned(assets, configuration, { requestedPort: 45678 });
    const started = performance.now();
    await expect(f.adapter.stopOwned(handle, { deadline: started + 60 })).rejects.toMatchObject({ errorCode: "XRAY_CLEANUP_FAILED" });
    expect(performance.now() - started).toBeLessThan(300);
    await expect(handle.closed).resolves.toMatchObject({ cleanupConfirmed: false });
  });

  it("finishes abnormal exit cleanup when an in-flight configuration builder never settles", async () => {
    const f = fixture();
    const builder = vi.fn(() => new Promise<never>(() => {}));
    const result = f.adapter.startOwned(assets, builder, { requestedPort: 45678 });
    const rejected = expect(result).rejects.toMatchObject({ completion: { cleanupConfirmed: true, retryable: false } });
    await vi.waitFor(() => expect(builder).toHaveBeenCalledOnce());
    const child = f.active()!;
    child.terminate(10);
    await rejected;
    expect(child.writes).toHaveLength(0);
  });

  it("rejects duplicate ready frames before exposing an endpoint", async () => {
    const f = fixture({ onInput: child => {
      const frame = JSON.stringify({ ready: true, pid: child.corePid, ...child.roles() }) + "\n";
      child.stdout.write(frame + frame);
    } });
    await expect(f.adapter.startOwned(assets, configuration, { requestedPort: 45678 }))
      .rejects.toMatchObject({ errorCode: "XRAY_HOST_PROTOCOL_INVALID" });
    expect(f.children.every(child => child.ended)).toBe(true);
  });

  it("isolates old handle callbacks from a newly started generation", async () => {
    const f = fixture();
    const old = await f.adapter.startOwned(assets, configuration, { requestedPort: 45678 });
    const oldChild = f.active()!;
    await f.adapter.stopOwned(old);
    const current = await f.adapter.startOwned(assets, configuration, { requestedPort: 45679 });
    const currentChild = f.active()!;
    oldChild.emit("error", new Error("late-old-event"));
    expect(current.signal.aborted).toBe(false);
    expect(currentChild.stdin.writableEnded).toBe(false);
    expect(old.generation).not.toBe(current.generation);
    await f.adapter.stopOwned(current);
  });
});
