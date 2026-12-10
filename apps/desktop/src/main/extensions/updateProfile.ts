import type { ProfileManager } from "@multizen/profile-manager";
import { extensionError, resolveEngine, type BrowserEngine, type Profile } from "@multizen/types";
import type { ExtensionsService } from "./ExtensionsService";

interface ProfileUpdateDependencies {
  profileManager: Pick<ProfileManager, "get" | "update">;
  extensionsService: Pick<ExtensionsService, "withStoreCommit" | "validateBindingsForEngine">;
  browserDriver: { isRunning(id: string): boolean; isLaunching(id: string): boolean; isExtensionBusy(id: string): boolean };
  getDefaultEngine(): BrowserEngine;
}

/** Async file validation must not turn a formerly stopped profile into an
 * engine switch on a browser that started while validation was in progress. */
export async function updateProfileWithExtensions(
  dependencies: ProfileUpdateDependencies,
  id: string,
  patch: Parameters<ProfileManager["update"]>[1],
  expectedFingerprintRevision?: number,
): Promise<Profile> {
  const { profileManager, browserDriver, extensionsService, getDefaultEngine } = dependencies;
  const assertEngineChange = (profile: Profile): void => {
    if (patch.engine !== undefined && resolveEngine(profile.engine, getDefaultEngine()) !== resolveEngine(patch.engine, getDefaultEngine()) &&
      (browserDriver.isRunning(id) || browserDriver.isLaunching(id) || browserDriver.isExtensionBusy(id))) {
      throw Object.assign(new Error("Stop the profile before changing its engine."), { errorCode: "PROFILE_RUNNING_ENGINE_CHANGE" });
    }
  };
  const requiresValidation = patch.extensions !== undefined || patch.engine !== undefined;
  const update = async (): Promise<Profile> => {
    const initial = profileManager.get(id);
    if (!initial) throw extensionError("PROFILE_NOT_FOUND");
    assertEngineChange(initial);
    if (requiresValidation) {
      if (browserDriver.isExtensionBusy(id)) throw extensionError("EXT_SOURCE_BUSY");
      const defaultEngine = getDefaultEngine();
      await extensionsService.validateBindingsForEngine(patch.extensions ?? initial.extensions ?? [], resolveEngine(patch.engine === undefined ? initial.engine : patch.engine, defaultEngine));
      const current = profileManager.get(id);
      if (!current) throw extensionError("PROFILE_NOT_FOUND");
      assertEngineChange(current);
      if (browserDriver.isExtensionBusy(id)) throw extensionError("EXT_SOURCE_BUSY");
      if (getDefaultEngine() !== defaultEngine || resolveEngine(current.engine, defaultEngine) !== resolveEngine(initial.engine, defaultEngine) ||
        (current.extensionsRevision ?? 0) !== (initial.extensionsRevision ?? 0)) throw extensionError("EXT_CONFIG_CONFLICT");
    }
    // No await between the final lifecycle checks and the synchronous SQLite CAS.
    return profileManager.update(id, patch, expectedFingerprintRevision === undefined ? undefined : { expectedFingerprintRevision });
  };
  return requiresValidation ? extensionsService.withStoreCommit(update) : update();
}
