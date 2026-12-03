import { describe, expect, it } from "vitest";
import { profileSearchStatus } from "../../../packages/types/src/searchStatus";

describe("saved search choices and running browser state", () => {
  it("keeps the live provider visible when the next launch choice changes", () => {
    const current = { state: "applied" as const, requestedProvider: "google" as const, actualProvider: "google" as const };
    const status = profileSearchStatus({ searchProviderManaged: true, searchProvider: "bing" }, true, current);
    expect(status.savedProvider).toBe("bing");
    expect(status.application.actualProvider).toBe("google");
    expect(status.appliesOnNextLaunch).toBe(true);
    expect(current.requestedProvider).toBe("google");
  });

  it("does not report an old successful launch as currently applied after stop", () => {
    expect(profileSearchStatus({ searchProviderManaged: true, searchProvider: "google" }, false,
      { state: "applied", requestedProvider: "google", actualProvider: "google" })).toEqual({
      savedProvider: "google", managed: true, isRunning: false, appliesOnNextLaunch: true,
      application: { state: "pending", requestedProvider: "google" },
    });
  });

  it("retains the live state while management is cancelled for the next launch", () => {
    const status = profileSearchStatus({ searchProviderManaged: false }, true,
      { state: "applied", requestedProvider: "duckduckgo", actualProvider: "duckduckgo" });
    expect(status.managed).toBe(false);
    expect(status.appliesOnNextLaunch).toBe(true);
    expect(status.application.actualProvider).toBe("duckduckgo");
  });

  it("preserves legacy reserved strings without adopting them", () => {
    expect(profileSearchStatus({ searchProvider: "legacy-reserved" }, false).application.state).toBe("unmanaged");
    expect(profileSearchStatus({ searchProviderManaged: true, searchProvider: "legacy-reserved" }, false).application)
      .toEqual({ state: "failed", reasonCode: "SEARCH_PROVIDER_INVALID" });
  });

  it("shows an application failure without converting it into a successful pending change", () => {
    const state = { state: "failed" as const, requestedProvider: "google" as const, reasonCode: "SEARCH_APPLY_FAILED" };
    const status = profileSearchStatus({ searchProviderManaged: true, searchProvider: "google" }, true, state);
    expect(status.application).toEqual(state);
    expect(status.appliesOnNextLaunch).toBe(false);
  });

  it("retains a failed stopped attempt separately when the saved choice changes", () => {
    const failed = { state: "failed" as const, requestedProvider: "google" as const, reasonCode: "SEARCH_CANDIDATE_HASH_MISMATCH" };
    const status = profileSearchStatus({ searchProviderManaged: true, searchProvider: "bing" }, false, failed);
    expect(status.application).toEqual({ state: "pending", requestedProvider: "bing" });
    expect(status.lastAttempt).toEqual(failed);
    expect(status.lastAttempt).not.toBe(failed);
    expect(profileSearchStatus({ searchProviderManaged: false }, false, failed)).toMatchObject({
      managed: false, application: { state: "unmanaged" }, lastAttempt: failed,
    });
  });

  it("retains unknown candidate diagnostics after stop, without retaining applied state", () => {
    for (const state of ["unsupported", "unverified"] as const) {
      expect(profileSearchStatus({ searchProviderManaged: true, searchProvider: "google" }, false,
        { state, requestedProvider: "google", reasonCode: "SEARCH_ENGINE_UNVERIFIED" }).lastAttempt?.state).toBe(state);
    }
    expect(profileSearchStatus({ searchProviderManaged: true, searchProvider: "google" }, false,
      { state: "applied", requestedProvider: "google" }).lastAttempt).toBeUndefined();
  });
});
