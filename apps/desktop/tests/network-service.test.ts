import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProfileManager } from "@multizen/profile-manager";
import type { Profile, ProxyEndpoint } from "@multizen/types";
import { ProfileNetworkService, type ApplicationRoute } from "../src/main/ProfileNetworkService";

const services: ProfileNetworkService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map(s => s.closeAll())); });
function fixture(probe?: (route: any, timeout: number) => Promise<any>) {
  const entries = new Map([
    ["a", { id: "a", revision: 1, name: "front", type: "http", host: "127.0.0.1", port: 41001, hasAuth: false }],
    ["b", { id: "b", revision: 1, name: "exit", type: "socks5", host: "exit.invalid", port: 1080, hasAuth: true }],
  ]);
  const profile = { id: "p", name: "profile", network: { version: 1, mode: "chain", upstream: { source: "app" }, exitProxyId: "b" } } as Profile;
  let application: ApplicationRoute = { mode: "proxy", endpoint: { type: "http", host: "127.0.0.1", port: 41001 }, id: "a", revision: 1 };
  const country = vi.fn();
  const profiles = { get: (id: string) => id === profile.id ? structuredClone(profile) : null,
    setProxyCountry: country,
    proxies: { get: (id: string) => {
      const record = entries.get(id); if (!record) throw Object.assign(new Error(), { errorCode: "PROXY_NOT_FOUND" }); return { ...record };
    }, resolve: (id: string) => {
      const record = entries.get(id)!;
      return { type: record.type, host: record.host, port: record.port, ...(record.hasAuth ? { username: "u", password: "stored-secret" } : {}) } as ProxyEndpoint;
    } },
  } as unknown as ProfileManager;
  const service = new ProfileNetworkService({ profiles, getApplicationRoute: () => application, probe: probe ?? (async () => ({ country: "us", ip: "192.0.2.1" })) }); services.push(service);
  return { service, profile, country, entries, setApp: (next: ApplicationRoute) => { application = next; } };
}
describe("profile route snapshots and evidence", () => {
  it("distinguishes legacy OS behavior from explicit direct and rejects unavailable inherited proxy", () => {
    const { service, setApp } = fixture();
    expect(service.resolve({}).direct).toBe(false);
    expect(service.resolve({ network: { version: 1, mode: "direct" } }).direct).toBe(true);
    setApp({ mode: "system" });
    expect(() => service.resolve({ network: { version: 1, mode: "app" } })).toThrow("NETWORK_SYSTEM_UNSUPPORTED");
    setApp({ mode: "direct" });
    expect(service.resolve({ network: { version: 1, mode: "app" } }).direct).toBe(true);
    expect(() => service.resolve({ network: { version: 1, mode: "chain", upstream: { source: "app" }, exitProxyId: "b" } })).toThrow("NETWORK_UPSTREAM_REQUIRED");
  });
  it("running profile retains its initial endpoint/credentials until explicitly released", async () => {
    const { service, profile, setApp } = fixture();
    const first = service.prepare(profile); const second = service.prepare(profile);
    expect(first).toBe(second); // Never expose a snapshot before its listener is ready.
    const [one, two] = await Promise.all([first, second]);
    expect(one).toBe(two);
    setApp({ mode: "proxy", endpoint: { type: "http", host: "127.0.0.1", port: 41002 } });
    expect(service.current(profile.id)?.hops[0]?.port).toBe(41001);
    expect(service.state(profile).pending).toBe(true);
    expect(service.usage("a")).toMatchObject([{ kind: "running", id: "p", role: "upstream" }]);
    const text = JSON.stringify(service.state(profile));
    expect(text).not.toContain("stored-secret"); expect(text).not.toContain('"username"');
    await service.release(profile.id);
    const next = await service.prepare(profile);
    expect(next.hops[0]?.port).toBe(41002);
    expect(service.state(profile).pending).toBe(false);
  });
  it("draft tests never persist country and own a temporary usage reference", async () => {
    let finish!: (result: any) => void;
    const { service, profile, country } = fixture(() => new Promise(resolve => { finish = resolve; }));
    const testing = service.testDraft(profile.network);
    expect(service.usage("b")[0]?.kind).toBe("test");
    finish({ country: "jp" }); await testing;
    expect(country).not.toHaveBeenCalled(); expect(service.usage("b")).toHaveLength(0);
  });
  it("late saved test results cannot overwrite evidence after app proxy changes", async () => {
    let finish!: (result: any) => void;
    const { service, profile, country, setApp } = fixture(() => new Promise(resolve => { finish = resolve; }));
    const testing = service.testSaved(profile.id);
    setApp({ mode: "direct" }); finish({ country: "jp" });
    expect((await testing).stale).toBe(true); expect(country).not.toHaveBeenCalled();
  });
  it("only matching saved route evidence is committed", async () => {
    const { service, profile, country } = fixture();
    expect((await service.testSaved(profile.id)).stale).toBe(false);
    expect(country).toHaveBeenCalledExactlyOnceWith("p", "us");
  });
  it("stopping one environment does not release a different environment's snapshot or bridge", async () => {
    const { service, profile } = fixture();
    const other = { ...profile, id: "other", name: "other" };
    const [one, two] = await Promise.all([service.prepare(profile), service.prepare(other)]);
    expect(one.bridge?.port).not.toBe(two.bridge?.port);
    await service.release(profile.id);
    expect(service.current(other.id)).toBe(two);
    expect(service.usage("b")).toMatchObject([{ id: "other" }]);
  });
  it("a shutdown during bridge creation cannot publish a late listening bridge", async () => {
    const { service, profile } = fixture();
    const pending = service.prepare(profile);
    const rejected = expect(pending).rejects.toThrow("NETWORK_ABORTED");
    await service.closeAll(); await rejected;
    expect(service.current(profile.id)).toBeUndefined();
    await expect(service.prepare(profile)).rejects.toThrow("NETWORK_ABORTED");
  });
});
