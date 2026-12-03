import { describe, expect, it, vi } from "vitest";
import {
  applyChromiumSearchWithClient, applyChromiumSearchProvider, isKnownChromiumSearchBinary,
  cleanupOwnedSearchPage, readChromiumSearchVersion, searchProviderFromTemplate, type ChromiumSearchClient, type ChromiumSearchEntry,
} from "../src/main/search/chromiumSearch";

const urls = {
  google: "https://www.google.com/search?q=%s",
  bing: "https://www.bing.com/search?q=%s",
  duckduckgo: "https://duckduckgo.com/?q=%s",
};
function entry(name: string, keyword: string, url: string, index: number, active = false): ChromiumSearchEntry {
  return { name, keyword, url, id: index + 10, modelIndex: index, default: active, canBeDefault: true };
}
function service(initial?: ChromiumSearchEntry[]) {
  let model = initial ?? [entry("No Search", "nosearch", "http://%s", 0, true)];
  const read = vi.fn(async () => ({ defaults: model.map(value => ({ ...value })), actives: [], others: [] }));
  const add = vi.fn(async (value: { name: string; keyword: string; url: string }) => { model.push(entry(value.name, value.keyword, value.url, model.length)); });
  const setDefault = vi.fn(async (index: number) => { model = model.map(value => ({ ...value, default: value.modelIndex === index })); });
  return { client: { read, add, setDefault } satisfies ChromiumSearchClient, model: () => model, replace: (entries: ChromiumSearchEntry[]) => { model = entries; } };
}

describe("Chromium native search adapter", () => {
  it("uses the running protocol product when the Windows CLI version is absent", async () => {
    const getVersion = vi.fn(async () => ({ product: "Chrome/146.0.7680.177", userAgent: "Mozilla/5.0 Chrome/999.1.2.3 Safari/537.36" }));
    expect(await readChromiumSearchVersion(getVersion)).toBe("146.0.7680.177");
    expect(getVersion).toHaveBeenCalledTimes(1);
    expect(await readChromiumSearchVersion(async () => ({ userAgent: "Chrome/146.0.7680.177" }))).toBeUndefined();
  });

  it("keeps missing or timed-out running-version evidence unverified", async () => {
    expect(await readChromiumSearchVersion(async () => ({ product: "FakeBrowser/146.0.7680.177" }))).toBeUndefined();
    expect(await readChromiumSearchVersion(async () => { throw Error("connection closed"); })).toBeUndefined();
    expect(await readChromiumSearchVersion(() => new Promise(() => {}), 5)).toBeUndefined();
  });

  it("closes a late-created owned page before disconnecting, without an unbounded caller wait", async () => {
    const order: string[] = [];
    let resolvePage!: (page: { isClosed(): boolean; close(): Promise<void> }) => void;
    const creation = new Promise<{ isClosed(): boolean; close(): Promise<void> }>(resolve => { resolvePage = resolve; });
    const client = { close: vi.fn(async () => { order.push("disconnect"); }) };
    expect(await cleanupOwnedSearchPage(creation, client, 5)).toBe(false);
    expect(client.close).not.toHaveBeenCalled();
    resolvePage({ isClosed: () => false, close: async () => { order.push("close-owned-page"); } });
    await vi.waitFor(() => expect(order).toEqual(["close-owned-page", "disconnect"]));
  });

  it("bounds a stalled disconnect and still drains its promise", async () => {
    let finish!: () => void;
    const close = new Promise<void>(resolve => { finish = resolve; });
    expect(await cleanupOwnedSearchPage(undefined, { close: () => close }, 5)).toBe(false);
    finish(); await close;
  });

  it.each(["google", "bing", "duckduckgo"] as const)("registers and reads back %s, without duplicate registration", async provider => {
    const s = service();
    const first = await applyChromiumSearchWithClient(s.client, provider);
    expect(first).toMatchObject({ state: "applied", actualProvider: provider, actualSearchUrl: urls[provider], capability: "configuration-proven" });
    expect(await applyChromiumSearchWithClient(s.client, provider)).toMatchObject({ state: "applied" });
    expect(s.client.add).toHaveBeenCalledTimes(1);
    expect(s.client.setDefault).toHaveBeenCalledTimes(1);
  });

  it("waits for a genuinely loaded model, rather than treating initial emptiness as absence", async () => {
    const s = service();
    s.client.read.mockResolvedValueOnce({ defaults: [], actives: [], others: [] });
    const result = await applyChromiumSearchWithClient(s.client, "google", { pollMs: 1 });
    expect(result.state).toBe("applied");
    expect(s.client.add).toHaveBeenCalledTimes(1);
  });

  it("does not spend the mutation budget waiting for first-run model initialization", async () => {
    const s = service();
    const read = s.client.read.getMockImplementation()!;
    s.client.read.mockImplementationOnce(async () => { await new Promise(resolve => setTimeout(resolve, 25)); return read(); });
    const result = await applyChromiumSearchWithClient(s.client, "google", { initializationTimeoutMs: 100, timeoutMs: 10, pollMs: 1 });
    expect(result.state).toBe("applied");
    expect(s.client.setDefault).toHaveBeenCalledTimes(1);
  });

  it("does not execute mutations while the model never becomes ready", async () => {
    const s = service([]);
    const result = await applyChromiumSearchWithClient(s.client, "google", { timeoutMs: 5, pollMs: 1 });
    expect(result).toMatchObject({ state: "failed", reasonCode: "SEARCH_MODEL_TIMEOUT" });
    expect(s.client.add).not.toHaveBeenCalled();
    expect(s.client.setDefault).not.toHaveBeenCalled();
  });

  it("reuses an exact native URL even when the display name is localized", async () => {
    const s = service([entry("No Search", "nosearch", "http://%s", 0, true), entry("Localized Google", "g", urls.google, 1)]);
    expect(await applyChromiumSearchWithClient(s.client, "google")).toMatchObject({ state: "applied", actualName: "Localized Google" });
    expect(s.client.add).not.toHaveBeenCalled();
  });

  it("preserves a same-name tracking entry and finds a stable unoccupied keyword", async () => {
    const original = entry("Google", "multizen-google", urls.google + "&tracking=partner", 1);
    const s = service([entry("No Search", "nosearch", "http://%s", 0, true), original]);
    expect(await applyChromiumSearchWithClient(s.client, "google")).toMatchObject({ state: "applied", actualSearchUrl: urls.google });
    expect(s.client.add).toHaveBeenCalledWith({ name: "Google", keyword: "multizen-google-2", url: urls.google });
    expect(s.model().find(value => value.id === original.id)).toMatchObject(original);
    await applyChromiumSearchWithClient(s.client, "google");
    expect(s.client.add).toHaveBeenCalledTimes(1);
  });

  it("refreshes modelIndex before changing the default", async () => {
    const s = service([entry("Original", "o", "http://%s", 0, true), entry("Google", "g", urls.google, 1)]);
    const normalRead = s.client.read.getMockImplementation()!;
    s.client.read.mockImplementationOnce(normalRead).mockImplementationOnce(async () => {
      s.replace(s.model().map(value => ({ ...value, modelIndex: value.modelIndex + 20 })));
      return normalRead();
    });
    expect((await applyChromiumSearchWithClient(s.client, "google")).state).toBe("applied");
    expect(s.client.setDefault).toHaveBeenCalledWith(21);
  });

  it("does not replay uncertain native additions", async () => {
    const s = service();
    const normalAdd = s.client.add.getMockImplementation()!;
    s.client.add.mockImplementation(async input => { await normalAdd(input); throw new Error("lost acknowledgement"); });
    const result = await applyChromiumSearchWithClient(s.client, "google");
    expect(result).toMatchObject({ state: "failed", actualName: "No Search", reasonCode: "SEARCH_APPLY_FAILED" });
    expect(s.client.add).toHaveBeenCalledTimes(1);
    expect(s.client.setDefault).not.toHaveBeenCalled();
    // A later explicit retry observes the already-created exact entry.
    expect((await applyChromiumSearchWithClient(s.client, "google")).state).toBe("applied");
    expect(s.client.add).toHaveBeenCalledTimes(1);
  });

  it("accepts authoritative readback after a lost default-setting acknowledgement", async () => {
    const s = service();
    const setDefault = s.client.setDefault.getMockImplementation()!;
    s.client.setDefault.mockImplementation(async index => { await setDefault(index); throw new Error("acknowledgement lost"); });
    expect(await applyChromiumSearchWithClient(s.client, "google")).toMatchObject({ state: "applied", actualProvider: "google" });
    expect(s.client.setDefault).toHaveBeenCalledTimes(1);
  });

  it("does not overwrite a concurrent user default when the native operation fails", async () => {
    const s = service();
    s.client.setDefault.mockImplementation(async () => {
      s.replace([entry("User search", "user", "https://example.test/?q=%s", 34, true)]);
      throw new Error("native error");
    });
    expect(await applyChromiumSearchWithClient(s.client, "google")).toMatchObject({ state: "failed", actualName: "User search", actualSearchUrl: "https://example.test/?q=%s" });
    expect(s.client.setDefault).toHaveBeenCalledTimes(1);
  });

  it("reports uncertainty without inventing an unchanged default", async () => {
    const s = service();
    s.client.read.mockRejectedValue(new Error("disconnected"));
    const result = await applyChromiumSearchWithClient(s.client, "google");
    expect(result.state).toBe("failed");
    expect(result.actualName).toBeUndefined();
  });

  it("does not confuse lookalike, fragment or tracking URLs with a supported template", () => {
    expect(searchProviderFromTemplate(urls.google)).toBe("google");
    for (const candidate of [urls.google + "&src=affiliate", urls.google + "#x", "https://www.google.com.evil.test/search?q=%s", "http://www.google.com/search?q=%s"]) expect(searchProviderFromTemplate(candidate)).toBeUndefined();
  });

  it("does not connect to or modify unmanaged, invalid, or unknown candidates", async () => {
    const input = { cdpEndpoint: "http://127.0.0.1:1", binaryPath: "nonexistent", engineVersion: "999.0" };
    expect(await applyChromiumSearchProvider({ ...input, profile: { searchProvider: "legacy-reserved-value" } })).toMatchObject({ state: "unmanaged" });
    expect(await applyChromiumSearchProvider({ ...input, profile: { searchProvider: "baidu", searchProviderManaged: true } })).toMatchObject({ state: "failed", reasonCode: "SEARCH_PROVIDER_INVALID" });
    expect(await applyChromiumSearchProvider({ ...input, profile: { searchProvider: "google", searchProviderManaged: true } })).toMatchObject({ state: "unverified", capability: "unknown" });
    expect(await isKnownChromiumSearchBinary("another.exe", "146.0.7680.177")).toBe(false);
  });
});
