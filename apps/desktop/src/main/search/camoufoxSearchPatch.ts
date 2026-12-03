import { createHash } from "node:crypto";
import AdmZip from "adm-zip";
import { SEARCH_PROVIDERS } from "@multizen/types";

/** A derived resource candidate, distinct from the original verified upstream archive. */
export const CAMOUFOX_SEARCH_PATCH_ID = "152.0.4-beta.30-multizen-search-v1";
export const CAMOUFOX_SEARCH_ADAPTER_VERSION = "profile-native-v1";
export const CAMOUFOX_SEARCH_STATUS_FILE = "multizen-search-status.json";
export const CAMOUFOX_SEARCH_ADOPTION_FILE = "multizen-search-adoption.json";
export const CAMOUFOX_SEARCH_PROVIDER_PREF = "multizen.search.provider";
export const CAMOUFOX_SEARCH_NONCE_PREF = "multizen.search.nonce";
export const CAMOUFOX_SEARCH_NONCE_ENV = "MULTIZEN_SEARCH_NONCE";

/** Only the exact Windows x64 candidate measured by P0 is eligible for this patch. */
export const CAMOUFOX_SEARCH_SOURCE_HASHES: Readonly<Record<string, string>> = Object.freeze({
  "camoufox.exe": "02c0a72610014670aec0d82f9b10b33cf99db89758e0863db0ae283775a08e72",
  "xul.dll": "a4ff74c368bc785f91ceeffef7968528e1f04187fc90e780df13833dba6af136",
  "omni.ja": "bc56050665ec1815c2af31d931a7d633c74805c97a4af9b4469c2554c1d1038b",
  "browser/omni.ja": "46cef624723c07d00a44ac651749e5e6267f54799c933397e86b18ae7a5c3861",
  "distribution/policies.json": "10eae90f5e057e5586b4a0dde0b7bee0cf7d19e174ee861a4a084162aa446f24",
  "camoufox.cfg": "d6fe06646948cb38911a36797fbba2c569d88ff8215984b45f6af384c9b2ea61",
});
export const CAMOUFOX_SEARCH_SOURCE_ENTRIES = {
  selector: "moz-src/toolkit/components/search/SearchEngineSelector.sys.mjs",
  service: "moz-src/toolkit/components/search/SearchService.sys.mjs",
} as const;
const ENTRY_HASHES = {
  selector: "ca843d9379f8cf4b5ed04e3da35fa7ace2cbbe6f2ec5a652afea09f8642ffff3",
  service: "80d983f5c679f21a043886a569c43166c3da6cc4153fcc8aa77bfbfe5fc765e3",
} as const;
export const sha256 = (value: Buffer | string): string => createHash("sha256").update(value).digest("hex");
/** Identifies the exact generated hook/configuration, not merely the human label. */
export function camoufoxSearchRecipeHash(): string {
  return sha256(JSON.stringify(camoufoxSearchConfiguration()) + camoufoxNativeSearchHook() + "selector-local-config-and-empty-overrides;remove-SearchEngines-policy;v1");
}

/** Complete v2 records, without partner params, suggestions or remote configuration access. */
export function camoufoxSearchConfiguration(): object[] {
  return [
    ...SEARCH_PROVIDERS.map(provider => ({
      recordType: "engine", identifier: `multizen-${provider.id}`,
      base: {
        name: provider.name, aliases: [provider.keyword], classification: "general",
        urls: { search: { base: provider.searchUrl.split("?")[0], searchTermParamName: "q" } },
      },
      variants: [{ environment: { allRegionsAndLocales: true } }],
    })),
    { recordType: "defaultEngines", globalDefault: "multizen-google", specificDefaults: [] },
  ];
}

// The patched module retains its original MPL-2.0 header. This is the full source
// of the added hook; it never fetches or submits a query and has no remote listener.
export function camoufoxNativeSearchHook(): string {
  const providers = Object.fromEntries(SEARCH_PROVIDERS.map(p => [p.id, { name: p.name, url: p.searchUrl }]));
  return `
    // ${CAMOUFOX_SEARCH_PATCH_ID}: per-profile request, applied after native initialization.
    let multizenSearchQueue = Promise.resolve();
    const multizenApplySearch = async () => {
      const nonce = Services.prefs.getStringPref("${CAMOUFOX_SEARCH_NONCE_PREF}", "");
      const expectedNonce = Services.env.get("${CAMOUFOX_SEARCH_NONCE_ENV}");
      // Persisted prefs can contain yesterday's request before Juggler writes
      // today's values. Reject it BEFORE any native default is changed.
      if (!/^[a-f0-9-]{36}$/.test(nonce) || nonce !== expectedNonce) return;
      const requested = Services.prefs.getStringPref("${CAMOUFOX_SEARCH_PROVIDER_PREF}", "");
      const providers = ${JSON.stringify(providers)};
      const result = { schemaVersion: 1, patchId: "${CAMOUFOX_SEARCH_PATCH_ID}", nonce, requested, initialized: this.hasSuccessfullyInitialized };
      let previous, selected;
      try {
        if (!this.hasSuccessfullyInitialized) throw new Error("SEARCH_NATIVE_INITIALIZATION_FAILED");
        previous = this.defaultEngine;
        if (requested) {
          if (!Object.hasOwn(providers, requested)) throw new Error("SEARCH_PROVIDER_INVALID");
          selected = this.getEngineByName(providers[requested].name);
          const selectedUrl = selected?.getSubmission("MULTIZEN_SEARCH_PROBE").uri.spec.replace("MULTIZEN_SEARCH_PROBE", "{searchTerms}");
          if (selectedUrl !== providers[requested].url) throw new Error("SEARCH_NATIVE_TEMPLATE_MISMATCH");
          this.#setEngineDefault(false, selected, this.CHANGE_REASON.USER);
        }
        const actual = this.defaultEngine;
        result.actualName = actual.name;
        result.actualUrl = actual.getSubmission("MULTIZEN_SEARCH_PROBE").uri.spec.replace("MULTIZEN_SEARCH_PROBE", "{searchTerms}");
        result.actualProvider = Object.keys(providers).find(id => providers[id].url === result.actualUrl);
        if (requested && result.actualProvider !== requested) throw new Error("SEARCH_NATIVE_READBACK_MISMATCH");
        result.state = requested ? "applied" : "unmanaged";
      } catch (error) {
        result.state = "failed";
        result.reasonCode = /^SEARCH_[A-Z_]+$/.test(error.message ?? "") ? error.message : "SEARCH_NATIVE_APPLY_FAILED";
        try {
          if (previous && selected && this.defaultEngine === selected) this.#setEngineDefault(false, previous, this.CHANGE_REASON.USER);
          const actual = this.defaultEngine;
          result.actualName = actual?.name;
          result.actualUrl = actual?.getSubmission("MULTIZEN_SEARCH_PROBE").uri.spec.replace("MULTIZEN_SEARCH_PROBE", "{searchTerms}");
          result.actualProvider = Object.keys(providers).find(id => providers[id].url === result.actualUrl);
        } catch { /* Unknown actual value remains unknown. */ }
      }
      // The nonce is launch-specific, preventing a prior status file from being accepted.
      if (Services.prefs.getStringPref("${CAMOUFOX_SEARCH_NONCE_PREF}", "") !== nonce) return;
      const target = PathUtils.join(Services.dirsvc.get("ProfD", Ci.nsIFile).path, "${CAMOUFOX_SEARCH_STATUS_FILE}");
      await IOUtils.writeJSON(target, result, { tmpPath: target + ".tmp" });
    };
    const multizenScheduleSearch = () => {
      multizenSearchQueue = multizenSearchQueue.then(multizenApplySearch).catch(error => console.error("MultiZen search status write failed", error));
    };
    // Juggler applies firefoxUserPrefs after the search service may have initialized.
    // Schedule a microtask so provider and nonce from one batch are observed together.
    Services.prefs.addObserver("${CAMOUFOX_SEARCH_NONCE_PREF}", { observe: multizenScheduleSearch });
    multizenScheduleSearch();
`;
}

export function patchCamoufoxSelector(source: string): string {
  const start = source.indexOf("    if (true) {", source.indexOf("  async #getConfiguration(firstTime = true) {"));
  const end = source.indexOf("    let result = [];", start);
  if (start < 0 || end < 0 || !source.slice(start, end).includes('"none@mozilla.org"')) throw new Error("SEARCH_PATCH_SOURCE_MISMATCH");
  const next = source.slice(0, start) + `    return ${JSON.stringify(camoufoxSearchConfiguration())};\n` + source.slice(end);
  const marker = "  async #getConfigurationOverrides() {";
  if (next.split(marker).length !== 2) throw new Error("SEARCH_PATCH_SOURCE_MISMATCH");
  return next.replace(marker, marker + "\n    return []; // Fixed local configuration has no remote overrides.");
}

export function patchCamoufoxService(source: string): string {
  const marker = "    this.#initDeferredPromise.resolve();";
  if (source.split(marker).length !== 2) throw new Error("SEARCH_PATCH_SOURCE_MISMATCH");
  return source.replace(marker, camoufoxNativeSearchHook() + "\n" + marker);
}

export function patchCamoufoxPolicies(source: string): string {
  const parsed = JSON.parse(source);
  if (parsed?.policies?.SearchEngines?.Default !== "None" || parsed.policies.SearchEngines.PreventInstalls !== true) throw new Error("SEARCH_PATCH_POLICY_MISMATCH");
  // This candidate is only used for adopted profiles. All other policy entries stay intact.
  delete parsed.policies.SearchEngines;
  return JSON.stringify(parsed, null, 2) + "\n";
}

export function buildCamoufoxPatchedResources(omni: Buffer, policies: string): {
  omni: Buffer; policies: string; entryHashes: Record<string, string>;
} {
  if (sha256(omni) !== CAMOUFOX_SEARCH_SOURCE_HASHES["omni.ja"] || sha256(policies) !== CAMOUFOX_SEARCH_SOURCE_HASHES["distribution/policies.json"]) throw new Error("SEARCH_PATCH_SOURCE_MISMATCH");
  const zip = new AdmZip(omni);
  const entryHashes: Record<string, string> = {};
  for (const key of ["selector", "service"] as const) {
    const path = CAMOUFOX_SEARCH_SOURCE_ENTRIES[key];
    const entry = zip.getEntry(path);
    if (!entry) throw new Error("SEARCH_PATCH_SOURCE_MISMATCH");
    const data = entry.getData();
    if (sha256(data) !== ENTRY_HASHES[key]) throw new Error("SEARCH_PATCH_SOURCE_MISMATCH");
    const updated = Buffer.from(key === "selector" ? patchCamoufoxSelector(data.toString("utf8")) : patchCamoufoxService(data.toString("utf8")), "utf8");
    zip.updateFile(entry, updated);
    entryHashes[path] = sha256(updated);
  }
  return { omni: zip.toBuffer(), policies: patchCamoufoxPolicies(policies), entryHashes };
}
