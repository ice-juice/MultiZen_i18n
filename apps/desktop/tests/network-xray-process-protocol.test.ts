import { describe, expect, it } from "vitest";
import { HostLineDecoder, PosixHostProtocol, WindowsHostProtocol, parseHostVersion, parseInspection } from "../src/main/xray/XrayHostProtocol";

const generation = "cd0d14bb-6d1b-4c5c-bab5-9ae9b806b64d";
const actors = { host: { pid: 100, start: "12345678901234567890" }, core: { pid: 101, start: "12345678901234567891" }, guardian: null };
const prepared = { protocolVersion: 2, type: "prepared", mode: "serve", generation, ...actors, udsPath: "/tmp/mzx-test/core.sock" };
const ready = { protocolVersion: 2, type: "ready", mode: "serve", generation, ...actors, pid: 101, entryProtocol: "http", listenHost: "127.0.0.1", port: 45678, listenerOwnerPid: 100 };
const terminated = { protocolVersion: 2, type: "terminated", mode: "serve", generation, reason: "STOP_REQUESTED", exitCode: 0, retryable: false, cleanupConfirmed: true };
const machine = () => new PosixHostProtocol({ mode: "serve", platform: "linux", hostPid: 100, generation });

describe("bounded host wire protocol", () => {
  it("assembles fragmented UTF-8 and multiple lines without losing byte boundaries", () => {
    const decoder = new HostLineDecoder();
    const data = Buffer.from(JSON.stringify({ value: "你好" }) + "\n" + JSON.stringify(ready) + "\n");
    const result: unknown[] = [];
    for (const byte of data) result.push(...decoder.push(Buffer.from([byte])));
    decoder.finish();
    expect(result).toEqual([{ value: "你好" }, ready]);
  });
  it.each([Buffer.from("\n"), Buffer.from("{}\r\n"), Buffer.from("text\n"), Buffer.from([123, 34, 97, 34, 58, 34, 255, 34, 125, 10])])("rejects blank, CRLF, noise and malformed UTF-8", data => {
    expect(() => new HostLineDecoder().push(data)).toThrowError(expect.objectContaining({ errorCode: "XRAY_HOST_PROTOCOL_INVALID" }));
  });
  it("rejects overlong and cumulative output before retaining unbounded data", () => {
    expect(() => new HostLineDecoder().push(Buffer.alloc(4097, 65))).toThrow();
    const decoder = new HostLineDecoder();
    for (let i = 0; i < 5; i++) decoder.push(Buffer.from(JSON.stringify("a".repeat(3000)) + "\n"));
    expect(() => decoder.push(Buffer.from(JSON.stringify("a".repeat(3000)) + "\n"))).toThrow();
    const partial = new HostLineDecoder(); partial.push(Buffer.from("{}")); expect(() => partial.finish()).toThrow();
  });
  it("accepts only one terminal CR on Windows output without permitting embedded control text", () => {
    const decoder = new HostLineDecoder(true);
    expect(decoder.push(Buffer.from('{"ready":true,"pid":123}\r'))).toEqual([]);
    expect(decoder.push(Buffer.from('\n'))).toEqual([{ ready: true, pid: 123 }]);
    decoder.finish();
    expect(() => new HostLineDecoder(true).push(Buffer.from('{}\r\r\n'))).toThrow();
    expect(() => new HostLineDecoder(true).push(Buffer.from('{\r}\n'))).toThrow();
  });
});

describe("POSIX host state machine", () => {
  it("accepts only the prepared → ready → terminated sequence for one generation", () => {
    const protocol = machine();
    expect(protocol.accept(prepared)).toMatchObject({ type: "prepared", core: actors.core });
    expect(protocol.accept(ready)).toMatchObject({ type: "ready", entryProtocol: "http" });
    expect(protocol.accept(terminated)).toMatchObject({ cleanupConfirmed: true });
    expect(() => protocol.accept(terminated)).toThrow();
  });
  it.each([
    { ...prepared, generation: "stale-generation" },
    { ...prepared, host: { ...actors.host, pid: 999 } },
    { ...prepared, core: { ...actors.core, start: 12345678901234567890 } },
    { ...prepared, guardian: actors.core },
    { ...prepared, udsPath: "/tmp/mzx-other/../core.sock" },
    { ...prepared, udsPath: "/tmp/mzx-other/core.sock,0600" },
    { ...prepared, extra: "unrecognized" },
    { ...ready },
  ])("rejects stale identities, paths, unexpected fields and pre-prepared ready", message => {
    expect(() => machine().accept(message)).toThrowError(expect.objectContaining({ errorCode: "XRAY_HOST_PROTOCOL_INVALID" }));
  });
  it("rejects repeated prepared and role substitution at ready", () => {
    const duplicate = machine(); duplicate.accept(prepared); expect(() => duplicate.accept(prepared)).toThrow();
    const changed = machine(); changed.accept(prepared); expect(() => changed.accept({ ...ready, core: { pid: 102, start: "55" }, pid: 102 })).toThrow();
    const owner = machine(); owner.accept(prepared); expect(() => owner.accept({ ...ready, listenerOwnerPid: 101 })).toThrow();
  });
  it("requires a guardian on macOS and matches checked to check mode", () => {
    const context = { mode: "check" as const, platform: "darwin" as const, hostPid: 100, generation };
    const protocol = new PosixHostProtocol(context);
    expect(() => protocol.accept({ ...prepared, mode: "check" })).toThrow();
    const roles = { ...actors, guardian: { pid: 102, start: "123" } };
    protocol.accept({ ...prepared, mode: "check", ...roles });
    expect(protocol.accept({ protocolVersion: 2, type: "checked", mode: "check", generation, ...roles, pid: 101, valid: true })).toMatchObject({ valid: true });
    protocol.accept({ ...terminated, mode: "check", reason: "CHECK_PASSED" });
  });
  it("never interprets arbitrary code 9 as permission to retry", () => {
    expect(() => machine().accept({ ...terminated, reason: "STARTUP_TIMEOUT", exitCode: 9, retryable: true })).toThrow();
    expect(() => machine().accept({ ...terminated, reason: "PORT_BIND_CONFLICT", exitCode: 9, retryable: true, cleanupConfirmed: false })).toThrow();
    const protocol = machine(); protocol.accept(prepared); protocol.accept(ready);
    expect(() => protocol.accept({ ...terminated, reason: "PORT_BIND_CONFLICT", exitCode: 9, retryable: true })).toThrow();
    expect(() => machine().accept({ ...terminated, exitCode: 9 })).toThrow();
  });
});

describe("Windows event and inspection contract", () => {
  const winActors = { host: actors.host, core: actors.core };
  it("requires started identities before ready/check and rejects identity reuse", () => {
    const protocol = new WindowsHostProtocol({ mode: "serve", hostPid: 100 });
    expect(() => protocol.accept({ ready: true, pid: 101 })).toThrow();
    expect(protocol.accept({ started: true, ...winActors })).toMatchObject({ type: "started" });
    expect(protocol.accept({ ready: true, pid: 101, ...winActors })).toMatchObject({ type: "ready" });
    expect(() => protocol.accept({ ready: true, pid: 101, ...winActors })).toThrow();
  });
  it("keeps identity strings exact and unknown observations uncertain", () => {
    expect(parseInspection({ pid: 101, start: actors.core.start, status: "same-running" }, actors.core).start).toBe(actors.core.start);
    expect(parseInspection({ pid: 101, start: null, status: "unknown" }, actors.core).status).toBe("unknown");
    expect(() => parseInspection({ pid: 101, start: actors.core.start, status: "different" }, actors.core)).toThrow();
    expect(() => parseInspection({ pid: 101, start: null, status: "same-stopped" }, actors.core)).toThrow();
  });
  it("requires new Windows identity/inspect capabilities instead of inferring them", () => {
    const expected = { platformKey: "win32-x64", entryProtocol: "socks5", hostProtocolVersion: 1 };
    const version = { ...expected, modes: ["serve", "check"], capabilities: ["started-identities", "inspect"] };
    expect(parseHostVersion(version, expected)).toMatchObject(expected);
    expect(() => parseHostVersion({ ...expected, modes: ["serve", "check"] }, expected)).toThrow();
  });
});
