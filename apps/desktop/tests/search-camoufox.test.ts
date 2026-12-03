import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertCamoufoxSearchLaunchPath, camoufoxSearchCandidateDirectory, interpretCamoufoxSearchStatus, needsCamoufoxSearchCandidate, prepareCamoufoxSearch } from "../src/main/search/camoufoxSearch";
import {
  CAMOUFOX_SEARCH_ADOPTION_FILE, CAMOUFOX_SEARCH_PATCH_ID, camoufoxSearchConfiguration,
  camoufoxNativeSearchHook, patchCamoufoxPolicies, patchCamoufoxSelector, patchCamoufoxService,
} from "../src/main/search/camoufoxSearchPatch";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
const status = (patch: Record<string, unknown> = {}) => ({
  schemaVersion: 1, patchId: CAMOUFOX_SEARCH_PATCH_ID, nonce: "current-launch", requested: "bing",
  state: "applied", initialized: true, actualProvider: "bing", actualName: "Bing", actualUrl: "https://www.bing.com/search?q={searchTerms}", ...patch,
});

describe("Windows Camoufox loader path boundary", () => {
  it.skipIf(process.platform !== "win32")("uses UTF-8 bytes including the dependent-list terminator rather than JS character count", () => {
    const root = "C:\\中文\\";
    const make = (bytes: number) => join(root, "x".repeat(bytes - Buffer.byteLength(root, "utf8")), "camoufox.exe");
    expect(() => assertCamoufoxSearchLaunchPath(make(240))).not.toThrow();
    expect(() => assertCamoufoxSearchLaunchPath(make(241))).toThrow("SEARCH_CANDIDATE_PATH_TOO_LONG");
    try { assertCamoufoxSearchLaunchPath(make(246)); }
    catch (error) { expect(error).toMatchObject({ errorCode: "SEARCH_CANDIDATE_PATH_TOO_LONG" }); }
  });

  it("retains all 64 content-digest characters in the compact layout and rejects path-like identities", () => {
    const digest = "a".repeat(64), id = CAMOUFOX_SEARCH_PATCH_ID + "-" + digest;
    expect(camoufoxSearchCandidateDirectory(join(tmpdir(), "owned"), id)).toBe(join(tmpdir(), "owned", digest));
    expect(() => camoufoxSearchCandidateDirectory(tmpdir(), CAMOUFOX_SEARCH_PATCH_ID + "-../escape")).toThrow("SEARCH_ADOPTION_INVALID");
  });
});

describe("native hook launch ownership", () => {
  it("does not reapply a persisted old request before cancellation arrives", async () => {
    const oldNonce = "00000000-0000-0000-0000-000000000001", currentNonce = "00000000-0000-0000-0000-000000000002";
    const prefs: Record<string, string> = { "multizen.search.provider": "google", "multizen.search.nonce": oldNonce };
    const observers: Array<{ observe(): void }> = [], writes: any[] = [];
    const Services = { prefs: { getStringPref: (key: string, fallback: string) => prefs[key] ?? fallback, addObserver: (_key: string, observer: any) => observers.push(observer) }, env: { get: () => currentNonce }, dirsvc: { get: () => ({ path: "/owned-profile" }) } };
    const IOUtils = { writeJSON: async (_path: string, value: unknown) => { writes.push(value); } };
    const factory = new Function("Services", "IOUtils", "PathUtils", "Ci", `return class NativeService {
      changes = 0; hasSuccessfullyInitialized = true; CHANGE_REASON = {USER:'user'};
      engines = {Google:{name:'Google',getSubmission:token=>({uri:{spec:'https://www.google.com/search?q='+token}})},Bing:{name:'Bing',getSubmission:token=>({uri:{spec:'https://www.bing.com/search?q='+token}})}};
      defaultEngine = this.engines.Bing;
      getEngineByName(name) { return this.engines[name]; }
      #setEngineDefault(_private, selected) { this.changes++; this.defaultEngine = selected; }
      async initialize() { ${camoufoxNativeSearchHook()} }
    }`);
    const NativeService = factory(Services, IOUtils, { join: (...parts: string[]) => parts.join("/") }, { nsIFile: {} });
    const native = new NativeService();
    await native.initialize(); await new Promise(setImmediate);
    expect(native.defaultEngine.name).toBe("Bing"); expect(native.changes).toBe(0); expect(writes).toHaveLength(0);
    prefs["multizen.search.provider"] = ""; prefs["multizen.search.nonce"] = currentNonce;
    observers[0].observe(); await new Promise(setImmediate);
    expect(native.defaultEngine.name).toBe("Bing"); expect(native.changes).toBe(0);
    expect(writes).toEqual([expect.objectContaining({ state: "unmanaged", actualProvider: "bing", nonce: currentNonce })]);
  });
});

describe("Camoufox native search confirmation", () => {
  it("requires a current nonce and matching saved request", () => {
    expect(interpretCamoufoxSearchStatus(status({ nonce: "previous-launch" }), "current-launch", "bing")).toBeUndefined();
    expect(interpretCamoufoxSearchStatus(status(), "current-launch", "google")).toBeUndefined();
    expect(interpretCamoufoxSearchStatus(status({ patchId: "unknown-candidate" }), "current-launch", "bing")).toBeUndefined();
  });
  it("only reports applied after successful native initialization and exact URL readback", () => {
    expect(interpretCamoufoxSearchStatus(status(), "current-launch", "bing")).toMatchObject({ state: "applied", actualProvider: "bing" });
    expect(interpretCamoufoxSearchStatus(status({ initialized: false }), "current-launch", "bing")).toMatchObject({ state: "failed", reasonCode: "SEARCH_NATIVE_INITIALIZATION_FAILED" });
    expect(interpretCamoufoxSearchStatus(status({ initialized: "false" }), "current-launch", "bing")).toMatchObject({ state: "failed", reasonCode: "SEARCH_NATIVE_INITIALIZATION_FAILED" });
    for (const actualUrl of ["https://www.bing.com.evil.test/search?q={searchTerms}", "https://www.bing.com/search?q={searchTerms}&affiliate=1", "http://www.bing.com/search?q={searchTerms}"]) {
      expect(interpretCamoufoxSearchStatus(status({ actualUrl }), "current-launch", "bing")).toMatchObject({ state: "failed", reasonCode: "SEARCH_NATIVE_READBACK_MISMATCH" });
    }
  });
  it("retains actual state on a reported failure without claiming the old value was preserved", () => {
    expect(interpretCamoufoxSearchStatus(status({ state: "failed", reasonCode: "SEARCH_NATIVE_APPLY_FAILED", actualName: "Google", actualProvider: "google", actualUrl: "https://www.google.com/search?q={searchTerms}" }), "current-launch", "bing")).toMatchObject({ state: "failed", actualProvider: "google", requestedProvider: "bing" });
  });
  it("allows cancellation to preserve a native default without applying a replacement", () => {
    expect(interpretCamoufoxSearchStatus(status({ state: "unmanaged", requested: "" }), "current-launch", undefined)).toMatchObject({ state: "unmanaged", actualProvider: "bing" });
    expect(needsCamoufoxSearchCandidate({ searchProviderManaged: false }, true)).toBe(true);
    expect(needsCamoufoxSearchCandidate({ searchProviderManaged: false }, false)).toBe(false);
  });
});

describe("Camoufox compatibility and source transform", () => {
  it("leaves a never-managed profile and original executable alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "multizen-search-test-")); dirs.push(dir);
    const prepared = await prepareCamoufoxSearch({ searchProvider: "legacy-unknown" }, dir, join(dir, "nonexistent-original.exe"));
    expect(prepared.executablePath).toBeUndefined();
    expect(prepared.firefoxUserPrefs).toBeUndefined();
    expect(await prepared.finish()).toMatchObject({ state: "unmanaged" });
    await expect(readFile(join(dir, CAMOUFOX_SEARCH_ADOPTION_FILE))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("does not adopt a fresh profile when its managed provider is invalid", async () => {
    const dir = await mkdtemp(join(tmpdir(), "multizen-search-test-")); dirs.push(dir);
    const prepared = await prepareCamoufoxSearch({ searchProviderManaged: true, searchProvider: "baidu" }, dir, join(dir, "nonexistent-original.exe"));
    expect(await prepared.finish()).toMatchObject({ state: "failed", reasonCode: "SEARCH_PROVIDER_INVALID" });
    expect(prepared.executablePath).toBeUndefined();
  });
  it("refuses an implicit downgrade if an adopted candidate is unavailable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "multizen-search-test-")); dirs.push(dir);
    await writeFile(join(dir, CAMOUFOX_SEARCH_ADOPTION_FILE), JSON.stringify({ schemaVersion: 2, patchId: CAMOUFOX_SEARCH_PATCH_ID, candidateId: CAMOUFOX_SEARCH_PATCH_ID + "-" + "a".repeat(64), manifestHash: "b".repeat(64) }));
    await expect(prepareCamoufoxSearch({ searchProviderManaged: false }, dir, join(dir, "missing", "camoufox.exe"))).rejects.toMatchObject({ errorCode: "SEARCH_ADOPTED_CANDIDATE_UNAVAILABLE" });
  });
  it("does not interpret a corrupt adoption marker as a legacy unmanaged profile", async () => {
    const dir = await mkdtemp(join(tmpdir(), "multizen-search-test-")); dirs.push(dir);
    await writeFile(join(dir, CAMOUFOX_SEARCH_ADOPTION_FILE), "{}");
    await expect(prepareCamoufoxSearch({}, dir, join(dir, "camoufox.exe"))).rejects.toThrow("SEARCH_ADOPTION_INVALID");
  });
  it("rejects a candidate identifier containing a relative path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "multizen-search-test-")); dirs.push(dir);
    await writeFile(join(dir, CAMOUFOX_SEARCH_ADOPTION_FILE), JSON.stringify({ schemaVersion: 2, patchId: CAMOUFOX_SEARCH_PATCH_ID, candidateId: CAMOUFOX_SEARCH_PATCH_ID + "-../escape", manifestHash: "a".repeat(64) }));
    await expect(prepareCamoufoxSearch({}, dir, join(dir, "camoufox.exe"))).rejects.toThrow("SEARCH_ADOPTION_INVALID");
  });
  it("defines only the three allowed HTTPS engines with no partner parameters", () => {
    const records = camoufoxSearchConfiguration() as any[];
    expect(records.filter(record => record.recordType === "engine").map(record => record.base.name)).toEqual(["Google", "Bing", "DuckDuckGo"]);
    for (const record of records.filter(record => record.recordType === "engine")) {
      expect(record.variants[0].environment.allRegionsAndLocales).toBe(true);
      expect(record.base.urls.search.base).toMatch(/^https:\/\//);
      expect(record.base.urls.search).not.toHaveProperty("params");
      expect(record.base.urls).not.toHaveProperty("suggestions");
    }
  });
  it("removes only the conflicting search policy", () => {
    const input = { policies: { SearchEngines: { Default: "None", PreventInstalls: true }, DisableTelemetry: true, Extensions: { Uninstall: ["example"] }, DNSOverHTTPS: { Enabled: false } }, note: "preserve" };
    const output = JSON.parse(patchCamoufoxPolicies(JSON.stringify(input)));
    expect(output).toEqual({ policies: { DisableTelemetry: true, Extensions: { Uninstall: ["example"] }, DNSOverHTTPS: { Enabled: false } }, note: "preserve" });
    expect(() => patchCamoufoxPolicies('{"policies":{}}')).toThrow("SEARCH_PATCH_POLICY_MISMATCH");
  });
  it("fails closed when source anchors drift", () => {
    expect(() => patchCamoufoxSelector("different upstream source")).toThrow("SEARCH_PATCH_SOURCE_MISMATCH");
    expect(() => patchCamoufoxService("different upstream source")).toThrow("SEARCH_PATCH_SOURCE_MISMATCH");
    expect(() => patchCamoufoxService("    this.#initDeferredPromise.resolve();\n    this.#initDeferredPromise.resolve();")).toThrow("SEARCH_PATCH_SOURCE_MISMATCH");
  });
});
