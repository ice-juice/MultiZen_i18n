import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import type { FingerprintConfig } from "@multizen/types";
import { assertChromiumProtocolVersion, chromiumFingerprintSeed, equivalentLocale, parseChromiumVersion, resolveChromiumGeography } from "../src/main/chromiumIdentity";
import type { ProxyGeoResult } from "../src/main/proxyGeo";
import { CdpSession } from "@multizen/cdp-driver";

describe("Chromium identity startup contracts", () => {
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
