import { isSearchProviderId, type SearchApplicationResult, type SearchProviderId, type StoredSearchConfig } from "./search.js";

export interface ProfileSearchStatus {
  savedProvider?: SearchProviderId;
  managed: boolean;
  isRunning: boolean;
  appliesOnNextLaunch: boolean;
  /** Actual launch snapshot, never overwritten by a subsequently saved choice. */
  application: SearchApplicationResult;
  /** A failed/unsupported last attempt, not a claim about a stopped browser. */
  lastAttempt?: SearchApplicationResult;
}

/** Compose saved intent and an immutable launch observation without claiming live reconfiguration. */
export function profileSearchStatus(
  profile: StoredSearchConfig,
  isRunning: boolean,
  current?: SearchApplicationResult,
): ProfileSearchStatus {
  const managed = profile.searchProviderManaged === true;
  const savedProvider = isSearchProviderId(profile.searchProvider) ? profile.searchProvider : undefined;
  const invalid = managed && !savedProvider;
  const application: SearchApplicationResult = isRunning && current
    ? { ...current }
    : invalid
      ? { state: "failed", reasonCode: "SEARCH_PROVIDER_INVALID" }
      : managed
        ? { state: "pending", requestedProvider: savedProvider }
        : { state: "unmanaged" };
  const launchManaged = current?.state !== "unmanaged";
  const appliesOnNextLaunch = isRunning
    ? (current === undefined ? managed : launchManaged !== managed || (managed && current.requestedProvider !== savedProvider))
    : managed;
  const lastAttempt = !isRunning && current && ["failed", "unsupported", "unverified"].includes(current.state)
    ? { ...current } : undefined;
  return { savedProvider: managed ? savedProvider : undefined, managed, isRunning, appliesOnNextLaunch, application,
    ...(lastAttempt ? { lastAttempt } : {}) };
}
