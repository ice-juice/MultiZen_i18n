import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsStore, normalizeAppProxyUrl, type AppSettings } from "../../../packages/settings-store/src/index";

const network = vi.hoisted(() => ({ setProxy: vi.fn().mockResolvedValue(undefined), fetch: vi.fn() }));
vi.mock("electron", () => ({ net: {}, session: {} }));
vi.mock("electron-updater", () => ({ default: { autoUpdater: { netSession: network } } }));
import { applyAppProxy, appFetch, appProxyConfig, initializeAppProxy, testAppProxy, setAppProxyCatalogResolver, applicationProxyEndpoint } from "../src/main/AppNetwork";

const roots: string[] = [];
function fixture(raw: unknown = {}) {
  const root = mkdtempSync(join(tmpdir(), "multizen-proxy-test-"));
  roots.push(root);
  const path = join(root, "settings.json");
  writeFileSync(path, JSON.stringify(raw));
  return { path, store: new SettingsStore(path) };
}
afterEach(() => {
  vi.clearAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("application proxy persistence and validation", () => {
  it.each([
    [" http://127.0.0.1:7890/ ", "http://127.0.0.1:7890"],
    ["https://proxy.test:443", "https://proxy.test:443"],
    ["http://proxy.test:80", "http://proxy.test:80"],
    ["socks5://[::1]:1080", "socks5://[::1]:1080"],
  ])("accepts and normalizes %s", (input, expected) => expect(normalizeAppProxyUrl(input)).toBe(expected));
  it.each(["localhost:7890", "http://host", "http://host:0", "http://host:65536", "http://user:secret@host:80", "http://host:80/path", "http://host:80?x=1", "http://host:80#x", "file://host:80", "socks4://host:80", "http://host:80;direct://", null, {}])("rejects malformed/rule/credential input %j", (input) => {
    expect(() => normalizeAppProxyUrl(input)).toThrow();
  });
  it("defaults legacy settings to system and preserves unrelated settings across reload", async () => {
    const { store, path } = fixture({ uiLanguage: "zh-TW", autoUpdate: false });
    expect(await store.load()).toMatchObject({ appProxyMode: "system", appProxyUrl: "" });
    await store.update({ appProxyMode: "manual", appProxyUrl: "http://127.0.0.1:7890" });
    expect(await new SettingsStore(path).load()).toMatchObject({ uiLanguage: "zh-TW", autoUpdate: false, appProxyMode: "manual", appProxyUrl: "http://127.0.0.1:7890" });
  });
  it("rejects incomplete manual configuration without overwriting disk or cache", async () => {
    const { store, path } = fixture();
    const before = readFileSync(path, "utf8");
    for (const patch of [{ appProxyMode: "manual" }, { appProxyMode: "invalid" }, { appProxyUrl: "http://user:secret@host:80" }]) {
      await expect(store.update(patch as Partial<AppSettings>)).rejects.toMatchObject({ errorCode: "APP_PROXY_INVALID" });
    }
    expect(readFileSync(path, "utf8")).toBe(before);
    expect((await store.load()).appProxyMode).toBe("system");
  });
  it("serializes independent writes and retains the endpoint when disabling the proxy", async () => {
    const { store } = fixture();
    await Promise.all([store.update({ appProxyMode: "manual", appProxyUrl: "socks5://localhost:1080" }), store.update({ usageReporting: true })]);
    await store.update({ appProxyMode: "direct" });
    expect(await store.load()).toMatchObject({ appProxyMode: "direct", appProxyUrl: "socks5://localhost:1080", usageReporting: true });
  });
  it("does not turn corrupt persisted manual settings into a direct connection", async () => {
    const { store } = fixture({ appProxyMode: "manual", appProxyUrl: "http://secret:password@proxy:80" });
    const settings = await store.load();
    expect(settings).toMatchObject({ appProxyMode: "manual", appProxyUrl: "" });
    await initializeAppProxy(settings);
    expect(network.setProxy).toHaveBeenCalledWith({ mode: "fixed_servers", proxyRules: "http://127.0.0.1:1", proxyBypassRules: "<-loopback>" });
  });
});

describe("application update transport", () => {
  it("resolves catalog references without putting credentials into Electron's proxy rules", async () => {
    setAppProxyCatalogResolver(id => {
      if (id === "missing") throw Object.assign(new Error("missing"), { errorCode: "PROXY_NOT_FOUND" });
      return { type: "https", host: "::1", port: 8443, ...(id === "auth" ? { username: "u", password: "secret" } : {}) };
    });
    expect(appProxyConfig({ appProxyMode: "catalog", appProxyUrl: "", appProxyId: "plain" })).toEqual({ mode: "fixed_servers", proxyRules: "https://[::1]:8443", proxyBypassRules: "<-loopback>" });
    expect(() => applicationProxyEndpoint({ appProxyMode: "catalog", appProxyUrl: "", appProxyId: "auth" })).toThrow("PROXY_UPSTREAM_AUTH_UNSUPPORTED");
    await initializeAppProxy({ appProxyMode: "catalog", appProxyUrl: "", appProxyId: "missing" });
    expect(network.setProxy).toHaveBeenLastCalledWith({ mode: "fixed_servers", proxyRules: "http://127.0.0.1:1", proxyBypassRules: "<-loopback>" });
    expect(() => applicationProxyEndpoint({ appProxyMode: "system", appProxyUrl: "" })).toThrow("NETWORK_SYSTEM_UNSUPPORTED");
  });
  it("sets all modes on the updater session and does not add a direct fallback", async () => {
    for (const mode of ["system", "direct"] as const) {
      await applyAppProxy({ appProxyMode: mode, appProxyUrl: "" });
      expect(network.setProxy).toHaveBeenLastCalledWith({ mode });
    }
    expect(appProxyConfig({ appProxyMode: "manual", appProxyUrl: "socks5://127.0.0.1:1080" })).toEqual({ mode: "fixed_servers", proxyRules: "socks5://127.0.0.1:1080", proxyBypassRules: "<-loopback>" });
  });
  it("uses the updater session for fetch with cancellation and request options intact", async () => {
    const response = new Response("manifest");
    network.fetch.mockResolvedValueOnce(response);
    const options = { headers: { Range: "bytes=100-" }, signal: new AbortController().signal };
    expect(await appFetch("https://updates.test/archive", options)).toBe(response);
    expect(network.fetch).toHaveBeenCalledWith("https://updates.test/archive", options);
  });
  it("tests the real update endpoint and cancels the body", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    network.fetch.mockResolvedValueOnce({ ok: true, status: 200, headers: new Headers(), body: { cancel } });
    expect(await testAppProxy()).toEqual({ outcome: "ok", httpStatus: 200, latencyMs: expect.any(Number) });
    expect(network.fetch).toHaveBeenCalledWith("https://api.github.com/repos/ice-juice/MultiZen_i18n/releases/latest", expect.objectContaining({ cache: "no-store", signal: expect.any(AbortSignal) }));
    expect(cancel).toHaveBeenCalledOnce();
  });
  it.each([
    [204, {}, "ok"],
    [404, { "x-ratelimit-remaining": "23" }, "release-unavailable"],
    [403, { "x-ratelimit-remaining": "23" }, "access-denied"],
    [403, { "x-ratelimit-remaining": "0" }, "rate-limited"],
    [403, { "retry-after": "60" }, "rate-limited"],
    [429, {}, "rate-limited"],
    [407, {}, "proxy-auth-required"],
    [502, {}, "http-error"],
  ] as const)("keeps HTTP %s distinct from a failed connection (%s -> %s)", async (status, headers, outcome) => {
    const response = new Response(status === 204 ? null : '{"message":"status fixture"}', { status, headers });
    const cancel = response.body ? vi.spyOn(response.body, "cancel") : undefined;
    network.fetch.mockResolvedValueOnce(response);
    const result = await testAppProxy();
    expect(result).toEqual({ outcome, httpStatus: status, latencyMs: expect.any(Number) });
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(network.fetch).toHaveBeenCalledOnce();
    expect(network.setProxy).not.toHaveBeenCalled();
    if (cancel) expect(cancel).toHaveBeenCalledOnce();
  });
  it("retains the known 404 response when discarding its unused body fails", async () => {
    network.fetch.mockResolvedValueOnce({ ok: false, status: 404, headers: new Headers(), body: { cancel: vi.fn().mockRejectedValue(Error("cancel failed")) } });
    expect(await testAppProxy()).toMatchObject({ outcome: "release-unavailable", httpStatus: 404 });
    expect(network.fetch).toHaveBeenCalledOnce();
  });
  it("does not expose URLs or credentials from low-level errors", async () => {
    network.fetch.mockRejectedValueOnce(new Error("http://user:secret@proxy:80"));
    await expect(testAppProxy()).rejects.toMatchObject({ message: "Update endpoint connection failed", errorCode: "APP_PROXY_TEST_FAILED" });
    expect(network.fetch).toHaveBeenCalledOnce();
    expect(network.setProxy).not.toHaveBeenCalled();
  });
  it("reports a real request timeout as a connection error without retrying or changing route", async () => {
    network.fetch.mockRejectedValueOnce(new DOMException("Request timed out", "TimeoutError"));
    await expect(testAppProxy()).rejects.toMatchObject({ errorCode: "APP_PROXY_TEST_FAILED" });
    expect(network.fetch).toHaveBeenCalledOnce();
    expect(network.setProxy).not.toHaveBeenCalled();
  });
});
