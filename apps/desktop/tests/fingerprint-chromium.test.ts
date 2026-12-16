import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FingerprintConfig } from "@multizen/types";
import { isFingerprintLocaleSupported } from "@multizen/types";
import { generateFingerprint, generateFingerprintForEngine, reconcileFingerprint } from "../../../packages/profile-manager/src/fingerprint";
import { assertChromiumProtocolVersion, chromiumFingerprintSeed, chromiumNativeLocaleEnvironment, macChromiumIdentityFiles, consistentChromiumLocale, equivalentLocale, parseChromiumVersion, readChromiumNativePersona, resolveChromiumGeography, waitForChromiumProbeConnection, waitForChromiumProbePage } from "../src/main/chromiumIdentity";
import type { ProxyGeoResult } from "../src/main/proxyGeo";
import { CdpSession } from "@multizen/cdp-driver";

describe("Chromium identity startup contracts", () => {
  it("accepts a slow cold-start handshake within its remaining budget without reconnecting", async () => {
    vi.useFakeTimers();
    try {
      const connection = { close: vi.fn(async () => {}) };
      const opening = new Promise<typeof connection>(resolve => setTimeout(() => resolve(connection), 12000));
      const ready = waitForChromiumProbeConnection(opening, 30000);
      await vi.advanceTimersByTimeAsync(12000);
      expect(await ready).toBe(connection);
      expect(connection.close).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("expires a stalled handshake and closes a connection that arrives after abandonment", async () => {
    vi.useFakeTimers();
    try {
      const connection = { close: vi.fn(async () => {}) };
      let finish!: (value: typeof connection) => void;
      const ready = waitForChromiumProbeConnection(new Promise<typeof connection>(resolve => { finish = resolve; }), 60000);
      const rejected = expect(ready).rejects.toThrow("FINGERPRINT_IDENTITY_APPLY_FAILED");
      await vi.advanceTimersByTimeAsync(60000);
      await rejected;
      finish(connection);
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("waits through endpoint readiness and an uncommitted page before probing the isolated blank page", async () => {
    const page = { targetId: "owned-blank", type: "page", url: "about:blank" };
    const observations = [[], [{ ...page, url: "" }], [page]];
    const client = { send: async () => ({ targetInfos: observations.shift() }) };
    expect(await waitForChromiumProbePage(client)).toEqual(page);
    expect(observations).toEqual([]);
  });

  it("refuses unexpected startup pages and never treats a missing page as successful isolation", async () => {
    for (const pages of [[{ targetId: "external", type: "page", url: "https://unexpected.invalid/" }],
      [{ targetId: "one", type: "page", url: "about:blank" }, { targetId: "two", type: "page", url: "about:blank" }]]) {
      await expect(waitForChromiumProbePage({ send: async () => ({ targetInfos: pages }) })).rejects.toThrow("FINGERPRINT_IDENTITY_APPLY_FAILED");
    }
    await expect(waitForChromiumProbePage({ send: async () => ({ targetInfos: [] }) }, 15)).rejects.toThrow("FINGERPRINT_IDENTITY_APPLY_FAILED");
  });

  it("reads native values in an isolated world and reacquires a replaced context without navigating user tabs", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const persona = { date: "en-US", number: "en-US", language: "en-US", platform: "Win32", ua: "actual native UA", dpr: 1 };
    let reads = 0;
    const session = { cdpSend: async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "restored-frame" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 42 + reads };
      if (method === "Runtime.evaluate") {
        if (++reads === 1) throw Error("Cannot find context with specified id");
        expect(params?.contextId).toBe(43);
        return { result: { value: persona } };
      }
      throw Error("Unexpected mutation or target lifecycle operation");
    } };
    expect(await readChromiumNativePersona(session)).toEqual(persona);
    expect(reads).toBe(2);
    expect(calls.every(call => ["Page.getFrameTree", "Page.createIsolatedWorld", "Runtime.evaluate"].includes(call.method))).toBe(true);
  });

  it("does not retry a failed native observation or an unrelated protocol error", async () => {
    for (const failure of ["exception", "protocol"]) {
      let reads = 0;
      const session = { cdpSend: async (method: string) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "restored-frame" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 42 };
        reads++;
        if (failure === "protocol") throw Error("owned protocol failure");
        return { exceptionDetails: { text: "no native observation" } };
      } };
      await expect(readChromiumNativePersona(session)).rejects.toThrow(failure === "protocol" ? "owned protocol failure" : "FINGERPRINT_IDENTITY_APPLY_FAILED");
      expect(reads).toBe(1);
    }
  });

  it("uses supported new-identity defaults and preserves explicit or historical identities", () => {
    for (let i = 0; i < 20; i++) {
      const seed = `mac-release-${i}`;
      const original = generateFingerprint(seed);
      expect(generateFingerprintForEngine(seed, "cloakbrowser", "darwin").locale).toBe("en-US");
      expect(generateFingerprintForEngine(seed, "camoufox", "darwin")).toEqual(original);
      expect(generateFingerprintForEngine(seed, "camoufox", "win32").screen).toEqual({ width: 1920, height: 1080 });
      expect(generateFingerprintForEngine(seed, "cloakbrowser", "win32")).toEqual(original);
      const explicit = reconcileFingerprint(original, { localeId: "de-DE" });
      expect(isFingerprintLocaleSupported("cloakbrowser", explicit.locale, "darwin")).toBe(false);
      expect(isFingerprintLocaleSupported("camoufox", explicit.locale, "darwin")).toBe(true);
      expect(explicit.locale).toBe("de-DE");
    }
  });
  it("applies Cocoa locale only to the owned child process and preserves Windows behavior", () => {
    const env=Object.freeze({HOME:"owned-home",LANG:"en_US.UTF-8",LC_ALL:"system"});
    expect(chromiumNativeLocaleEnvironment("zh-CN",env,"darwin")).toEqual({HOME:"owned-home",LANG:"zh_CN.UTF-8",LC_ALL:"zh_CN.UTF-8"});
    expect(env.LC_ALL).toBe("system");
    expect(chromiumNativeLocaleEnvironment("zh-CN",env,"win32")).toBe(env);
    expect(()=>chromiumNativeLocaleEnvironment("en-US;invalid",env,"darwin")).toThrow();
  });

  it("binds the actual Mac framework and locale resources and refuses ambiguous versions", async () => {
    const root=await mkdtemp(join(tmpdir(),"multizen-mac-kernel-"));
    try {
      const contents=join(root,"Chromium.app","Contents"),binary=join(contents,"MacOS","Chromium");
      const versions=join(contents,"Frameworks","Chromium Framework.framework","Versions");
      const active=join(versions,"145.0.7632.109"),resources=join(active,"Resources");
      await mkdir(join(contents,"MacOS"),{recursive:true});await mkdir(join(resources,"en.lproj"),{recursive:true});
      for(const path of [binary,join(contents,"Info.plist"),join(active,"Chromium Framework"),join(resources,"resources.pak"),join(resources,"icudtl.dat"),join(resources,"en.lproj","locale.pak")])await writeFile(path,"synthetic resource");
      expect(await macChromiumIdentityFiles(binary)).toHaveLength(6);
      await mkdir(join(versions,"146.0.0.1"));
      await expect(macChromiumIdentityFiles(binary)).rejects.toThrow("FINGERPRINT_KERNEL_UNVERIFIED");
    } finally {await rm(root,{recursive:true,force:true});}
  });
  it("separates an engine release patch from the browser version, without inventing unknown versions", () => {
    expect(parseChromiumVersion("146.0.7680.177.5", true)).toEqual({ major: 146, full: "146.0.7680.177" });
    for (const value of [undefined, null, "", "unknown", "Chrome/147", "146.0.7680.177.5", "146.0.7680.177\nwrong"]) expect(parseChromiumVersion(value)).toBeUndefined();
  });

  it("requires the running protocol product to match executable metadata", () => {
    const version = { major: 146, full: "146.0.7680.177" };
    for (const product of ["Chrome/146.0.7680.177", "HeadlessChrome/146.0.7680.177", "Chromium/146.0.7680.177"])
      expect(() => assertChromiumProtocolVersion(product, version)).not.toThrow();
    for (const product of [undefined, "Chrome/147.0.7727.138", "Firefox/152.0", "Chrome/146.0.0.0"])
      expect(() => assertChromiumProtocolVersion(product, version)).toThrow("FINGERPRINT_ENGINE_VERSION_MISMATCH");
  });

  it("keeps the final persisted native seed through imports rather than hashing it again", () => {
    const oldId = "old-profile-id";
    const expected = String(10000 + Number.parseInt(createHash("sha256").update(oldId).digest("hex").slice(0, 8), 16) % 90000);
    const original = {} as FingerprintConfig;
    expect(chromiumFingerprintSeed(oldId, original)).toBe(expected);
    const moved = { seed: oldId, identity: { schemaVersion: 1, revision: 1, generatorVersion: "legacy", origin: "legacy", cloakbrowserSeed: expected } } as FingerprintConfig;
    expect(chromiumFingerprintSeed("new-local-record-id", moved)).toBe(expected);
    expect(chromiumFingerprintSeed("new-local-record-id", { ...moved, identity: undefined })).toBe(expected);
    expect(() => chromiumFingerprintSeed("new-id", { ...moved, identity: { ...moved.identity!, cloakbrowserSeed: "not-a-number" } })).toThrow("FINGERPRINT_IDENTITY_APPLY_FAILED");
  });

  it("accepts native resource aliases but rejects different regional identities", () => {
    for (const [actual, expected] of [["de", "de-DE"], ["ja", "ja-JP"], ["th", "th-TH"], ["zh-CN", "zh-Hans-CN"]])
      expect(equivalentLocale(actual, expected!)).toBe(true);
    for (const [actual, expected] of [["en-US", "en-PK"], ["zh-CN", "zh-TW"], ["de", "en-US"], ["invalid_locale", "en-US"]])
      expect(equivalentLocale(actual, expected!)).toBe(false);
  });

  it.each(["fr-LU", "de-LU", "fr-BE", "de-CH"])("accepts a uniform Windows formatting resource for %s", locale => {
    const language = new Intl.Locale(locale).language;
    const values = Array.from({ length: 6 }, () => ({ language: locale, date: language, number: language }));
    expect(equivalentLocale(language, locale)).toBe(false);
    expect(consistentChromiumLocale(locale, values, "win32")).toBe(true);
    expect(consistentChromiumLocale(locale, [...values, values[0]!], "win32")).toBe(true);
    expect(consistentChromiumLocale(locale, values, "darwin")).toBe(false);
  });

  it("rejects a mixed probe or a live profile that diverges from its probe", () => {
    const shared = { language: "fr-LU", date: "fr", number: "fr" };
    const exact = { language: "fr-LU", date: "fr-LU", number: "fr-LU" };
    const probe = Array(6).fill(shared);
    expect(consistentChromiumLocale("fr-LU", [exact], "win32")).toBe(true);
    expect(consistentChromiumLocale("fr-LU", [shared, exact], "win32")).toBe(false);
    for (const changed of [exact, { ...shared, language: "fr" }, { ...shared, number: "fr-FR" },
      { ...shared, date: "de" }, { ...shared, date: "fr-FR", number: "fr-FR" }, {}]) {
      expect(consistentChromiumLocale("fr-LU", [...probe, changed], "win32")).toBe(false);
    }
    expect(consistentChromiumLocale("fr-LU", [], "win32")).toBe(false);
    expect(consistentChromiumLocale("fr-LU", [{ ...shared, language: "invalid_locale" }], "win32")).toBe(false);
    expect(consistentChromiumLocale("zh-TW", [{ language: "zh-TW", date: "zh", number: "zh" }], "win32")).toBe(false);
    expect(consistentChromiumLocale("en-PK", [{ language: "en-PK", date: "en-US", number: "en-US" }], "win32")).toBe(false);
  });

  it("keeps fixed timezone and changes only an explicitly proxy-following timezone", () => {
    const fp = { timezone: "America/New_York", timezonePolicy: "fixed" } as FingerprintConfig;
    const geo = { ip: "203.0.113.8", latitude: 35, longitude: 139, timezone: "Asia/Tokyo" } as ProxyGeoResult;
    expect(resolveChromiumGeography(fp, true, geo)).toMatchObject({ timezone: "America/New_York", ip: geo.ip });
    expect(resolveChromiumGeography({ ...fp, timezonePolicy: "proxy" }, true, geo)).toMatchObject({ timezone: "Asia/Tokyo", ip: geo.ip });
    expect(fp.timezone).toBe("America/New_York");
  });

  it("does not replace a failed or partial route lookup with a different identity", () => {
    const fp = { timezone: "America/New_York", timezonePolicy: "proxy" } as FingerprintConfig;
    const geo = { ip: "203.0.113.8", latitude: 35, longitude: 139, timezone: "Asia/Tokyo" } as ProxyGeoResult;
    expect(() => resolveChromiumGeography(fp, false)).toThrow("FINGERPRINT_GEO_REQUIRED");
    for (const invalid of [undefined, { ...geo, ip: "invalid" }, { ...geo, latitude: undefined }, { ...geo, longitude: 181 }, { ...geo, timezone: "invalid" }])
      expect(() => resolveChromiumGeography(fp, true, invalid)).toThrow("FINGERPRINT_GEO_REQUIRED");
    expect(() => resolveChromiumGeography({ ...fp, timezonePolicy: "fixed" }, true)).toThrow("FINGERPRINT_GEO_REQUIRED");
  });

  it("observes targets emitted while auto-attach is being enabled", async () => {
    let attached: ((p: {sessionId:string;targetInfo:{type:string}}) => void) | undefined;
    const calls: string[] = [];
    const client = {
      Target: { getTargets: async () => ({ targetInfos: [] }), setAutoAttach: async () => { attached?.({sessionId:"new-target",targetInfo:{type:"page"}}); } },
      on: (name: string, listener: typeof attached) => { if (name === "Target.attachedToTarget") attached=listener; },
      send: async (method: string, _params: unknown, sid?: string) => { calls.push(`${sid ?? "root"}:${method}`); },
    };
    const session = new CdpSession({port:1});
    (session as unknown as {client:unknown}).client = client;
    await session.bootstrapTargets(async send => { await send("Emulation.setLocaleOverride", {locale:"de-DE"}); });
    await new Promise(r => setTimeout(r, 0));
    expect(calls).toContain("new-target:Emulation.setLocaleOverride");
    expect(calls).toContain("new-target:Runtime.runIfWaitingForDebugger");
  });
});
