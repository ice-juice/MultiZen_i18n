import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Profile } from "@multizen/types";
import { ProfileNetworkService } from "../src/main/ProfileNetworkService";
import { diagnoseRoute } from "../src/main/network/diagnoseRoute";
vi.mock("../src/main/network/diagnoseRoute", () => ({ diagnosticUrl: () => new URL("https://example.com"), diagnoseRoute: vi.fn() }));
const diagnose = vi.mocked(diagnoseRoute), services: ProfileNetworkService[] = [];
beforeEach(() => { diagnose.mockReset(); });
afterEach(async () => { await Promise.all(services.splice(0).map(service => service.closeAll())); });
function fixture() {
  const profile = { id: "p", name: "Profile", network: { version: 1, mode: "profile", proxyId: "a" } } as Profile;
  let port = 41001;
  const profiles = { get: () => structuredClone(profile), proxies: {
    get: () => ({ id: "a", revision: port, name: "Proxy", type: "socks5", host: "127.0.0.1", port, hasAuth: false }),
    resolve: () => ({ type: "socks5", host: "127.0.0.1", port }),
  } } as any;
  const released = vi.fn(), lease = new AbortController();
  const xray = { inspect: () => ({ endpoint: { type: "socks5", host: "127.0.0.1", port: 41003 }, generation: "g", name: "Xray", node: { name: "Node", host: "private.example", port: 443 } }), acquire: vi.fn(() => ({ signal: lease.signal, assert: () => {}, release: released })) } as any;
  const service = new ProfileNetworkService({ profiles, xray, getApplicationRoute: () => ({ mode: "direct" }) }); services.push(service);
  return { profile, service, xray, released, setPort: (value: number) => { port = value; } };
}
it("diagnoses the running snapshot and flags changes to a saved route", async () => {
  const { service, profile, setPort } = fixture(); await service.prepare(profile); setPort(41002);
  diagnose.mockResolvedValue({ status: "passed" } as any);
  await service.diagnose({ scope: "running", profileId: "p", target: "ping0" });
  expect(diagnose.mock.calls[0]![0][0]!.port).toBe(41001);
  diagnose.mockImplementation(async () => { setPort(41004); return { status: "passed" } as any; });
  const result = await service.diagnose({ scope: "saved", profileId: "p", target: "ping0" });
  expect(result.stale).toBe(true);
});
it("holds the shared Xray lease and releases it on diagnostic failure", async () => {
  const { service, xray, released } = fixture(); diagnose.mockRejectedValue(new Error("test failure"));
  await expect(service.diagnose({ scope: "draft", network: { version: 1, mode: "xray", instanceId: "x" }, target: "ping0" })).rejects.toThrow("test failure");
  expect(xray.acquire).toHaveBeenCalledWith("x", expect.objectContaining({ kind: "test" }), "g"); expect(released).toHaveBeenCalledTimes(1);
});
it("does not silently diagnose a legacy system route using direct sockets", async () => {
  const { service, profile } = fixture(); profile.network = undefined;
  await expect(service.diagnose({ scope: "saved", profileId: "p", target: "ping0" })).rejects.toThrow("NETWORK_SYSTEM_UNSUPPORTED");
  expect(diagnose).not.toHaveBeenCalled();
});
it("protects proxy references while testing and aborts diagnostics during shutdown", async () => {
  const { service } = fixture();
  diagnose.mockImplementation((_hops, _target, options) => new Promise(resolve => { options.signal!.addEventListener("abort", () => resolve({ status: "failed" } as any), { once: true }); }));
  const pending = service.diagnose({ scope: "catalog", proxyId: "a", target: "ping0" });
  expect(service.usage("a")).toEqual([expect.objectContaining({ kind: "test" })]);
  await service.closeAll(); await pending; expect(service.usage("a")).toEqual([]);
  await expect(service.diagnose({ scope: "catalog", proxyId: "a", target: "ping0" })).rejects.toThrow("NETWORK_ABORTED");
});
