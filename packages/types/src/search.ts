/** The complete product roster. Browser-provided entries do not expand it. */
export const SEARCH_PROVIDER_IDS = ["google", "bing", "duckduckgo"] as const;
export type SearchProviderId = (typeof SEARCH_PROVIDER_IDS)[number];
export const DEFAULT_SEARCH_PROVIDER: SearchProviderId = "google";

export interface SearchProviderDefinition {
  readonly id: SearchProviderId;
  readonly name: string;
  readonly keyword: string;
  /** Native adapters translate this placeholder into their engine's syntax. */
  readonly searchUrl: string;
}

export const SEARCH_PROVIDERS: ReadonlyArray<SearchProviderDefinition> = Object.freeze([
  Object.freeze({ id: "google" as const, name: "Google", keyword: "multizen-google", searchUrl: "https://www.google.com/search?q={searchTerms}" }),
  Object.freeze({ id: "bing" as const, name: "Bing", keyword: "multizen-bing", searchUrl: "https://www.bing.com/search?q={searchTerms}" }),
  Object.freeze({ id: "duckduckgo" as const, name: "DuckDuckGo", keyword: "multizen-duckduckgo", searchUrl: "https://duckduckgo.com/?q={searchTerms}" }),
]);

export function isSearchProviderId(value: unknown): value is SearchProviderId {
  return typeof value === "string" && (SEARCH_PROVIDER_IDS as readonly string[]).includes(value);
}

export function searchConfigError(code = "SEARCH_PROVIDER_INVALID"): Error & { code: string; errorCode: string } {
  return Object.assign(new Error(code), { code, errorCode: code });
}

export function assertSearchProviderId(value: unknown): asserts value is SearchProviderId {
  if (!isSearchProviderId(value)) throw searchConfigError();
}

export function getSearchProviderDefinition(id: SearchProviderId): SearchProviderDefinition {
  assertSearchProviderId(id);
  return SEARCH_PROVIDERS.find(provider => provider.id === id)!;
}

export interface StoredSearchConfig {
  /** Legacy reserved strings remain readable when management is disabled. */
  searchProvider?: string;
  searchProviderManaged?: boolean;
}

/** Import/export keeps legacy profiles unmanaged rather than inheriting a new default. */
export function normalizeImportedSearchConfig(value: {
  searchProvider?: unknown;
  searchProviderManaged?: unknown;
}): StoredSearchConfig & { searchProviderManaged: boolean } {
  if (value.searchProviderManaged !== undefined && typeof value.searchProviderManaged !== "boolean") {
    throw searchConfigError("SEARCH_MANAGEMENT_INVALID");
  }
  if (value.searchProvider !== undefined && typeof value.searchProvider !== "string") {
    throw searchConfigError();
  }
  if (value.searchProviderManaged === true) assertSearchProviderId(value.searchProvider);
  return { searchProvider: value.searchProvider, searchProviderManaged: value.searchProviderManaged === true };
}

/** Invalid managed data must be diagnosed, never silently treated as unmanaged. */
export function getManagedSearchProvider(value: StoredSearchConfig): SearchProviderId | undefined {
  if (value.searchProviderManaged !== true) return undefined;
  assertSearchProviderId(value.searchProvider);
  return value.searchProvider;
}

export type SearchApplicationState = "unmanaged" | "pending" | "applied" | "failed" | "unsupported" | "unverified";
export type SearchCapability = "configuration-proven" | "end-to-end-proven" | "blocked" | "unknown";

/** Ephemeral launch diagnostics. Never transfer this as imported profile configuration. */
export interface SearchApplicationResult {
  state: SearchApplicationState;
  requestedProvider?: SearchProviderId;
  actualProvider?: SearchProviderId;
  actualName?: string;
  actualSearchUrl?: string;
  reasonCode?: string;
  checkedAt?: string;
  engineVersion?: string;
  adapterVersion?: string;
  capability?: SearchCapability;
}
