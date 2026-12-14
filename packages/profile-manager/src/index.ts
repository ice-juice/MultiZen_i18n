export { ProfileManager, normalizeProfileExtensions } from "./ProfileManager.js";
export { ExtensionLibraryRepository, validateExtensionArtifact } from "./ExtensionLibraryRepository.js";
export { ProxyCatalogStore, type ProxySecretCodec } from "./ProxyCatalogStore.js";
export {
  defaultFingerprint,
  generateFingerprint,
  generateFingerprintForEngine,
  reconcileFingerprint,
  assertFingerprintCoherence,
  migrateLegacyArchiveFingerprint,
  FingerprintReconcileError,
  hostPlatformFamily,
  deviceCatalog,
  localeCatalog,
  findLocaleIdByCountry,
  CHROME_VERSION_FULL,
  CHROME_VERSION_MAJOR,
  type DeviceCatalogEntry,
  type LocaleCatalogEntry,
} from "./fingerprint.js";
export { exportProfile, importProfile } from "./archive.js";
export type { ImportedProfile } from "./archive.js";
export type { ExportOptions, ImportOptions } from "./archive.js";
export { XrayInstanceStore } from "./XrayInstanceStore.js";
export { ensureFingerprintIdentity, createFingerprintIdentity, legacyCloakbrowserSeed, fingerprintSource, fingerprintSemanticKey, FINGERPRINT_GENERATOR_VERSION } from "./identity.js";
