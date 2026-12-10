import { createHash } from "node:crypto";
import type { FingerprintConfig, FingerprintIdentityV1 } from "@multizen/types";
import { FINGERPRINT_SOURCE_KEYS, fingerprintIdentityError, parseFingerprintIdentity, validateFingerprintSource } from "@multizen/types";

export const FINGERPRINT_GENERATOR_VERSION = "multizen-persona-v2";

/** Matches the historical CloakBrowser derivation exactly. */
export function legacyCloakbrowserSeed(material: string): string {
  const hex = createHash("sha256").update(material).digest("hex").slice(0, 8);
  return String(10000 + (Number.parseInt(hex, 16) % 90000));
}

export function createFingerprintIdentity(seed: string, origin: "generated" | "legacy" = "generated"): FingerprintIdentityV1 {
  if (typeof seed !== "string" || !seed.length || seed.length > 4096) throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
  return { schemaVersion: 1, revision: 1, generatorVersion: FINGERPRINT_GENERATOR_VERSION, origin, cloakbrowserSeed: legacyCloakbrowserSeed(seed) };
}

export function fingerprintSource(fp: FingerprintConfig): Omit<FingerprintConfig, "identity"> {
  const source = Object.fromEntries(FINGERPRINT_SOURCE_KEYS.filter(key => fp[key] !== undefined).map(key => [key, structuredClone(fp[key])])) as Omit<FingerprintConfig, "identity">;
  return source;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a.localeCompare(b, "en")).map(([key, entry]) => [key, canonical(entry)]));
  return value;
}

export function fingerprintSemanticKey(fp: FingerprintConfig): string {
  return JSON.stringify(canonical(fingerprintSource(fp)));
}

export function fingerprintSnapshotKey(value: unknown): string {
  return JSON.stringify(canonical(value));
}

/** Call before changing an archive's local id, so missing seeds keep their original material. */
export function ensureFingerprintIdentity(fp: FingerprintConfig, originalProfileId: string): FingerprintConfig {
  if (!fp || typeof fp !== "object" || Array.isArray(fp)) throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
  if (fp.seed !== undefined && (typeof fp.seed !== "string" || !fp.seed.length || fp.seed.length > 4096)) throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
  if (fp.timezonePolicy !== undefined && fp.timezonePolicy !== "fixed" && fp.timezonePolicy !== "proxy") throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
  const { identity: ignored, ...rawSource } = fp;
  void ignored;
  validateFingerprintSource(rawSource);
  const parsed = parseFingerprintIdentity(fp.identity);
  const seed = fp.seed ?? originalProfileId;
  if (parsed && (fp.seed === undefined || parsed.cloakbrowserSeed !== legacyCloakbrowserSeed(seed))) throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
  if (parsed?.snapshots) for (const snapshot of Object.values(parsed.snapshots)) {
    if (!snapshot) continue;
    if (snapshot.sourceFingerprint.seed !== seed || snapshot.sourceFingerprint.device !== fp.device
      || (snapshot.identityRevision === parsed.revision && fingerprintSemanticKey(snapshot.sourceFingerprint) !== fingerprintSemanticKey(fp))) {
      throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
    }
  }
  return { ...fp, seed, timezonePolicy: fp.timezonePolicy ?? "fixed", identity: parsed ?? createFingerprintIdentity(seed, "legacy") };
}

/** Saved snapshots stay available to adapters for locale/screen-only revisions. */
export function reviseFingerprint(current: FingerprintConfig, requested: FingerprintConfig): FingerprintConfig {
  const previous = parseFingerprintIdentity(current.identity);
  if (!previous || !current.seed) throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
  if (requested.identity !== undefined) parseFingerprintIdentity(requested.identity);
  const { identity: ignored, ...requestedSource } = requested;
  void ignored;
  validateFingerprintSource(requestedSource);
  const next = fingerprintSource(requested);
  validateFingerprintSource(next);
  if (!next.seed) throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
  if (fingerprintSemanticKey(current) === fingerprintSemanticKey(next)) return current;
  const changedSeed = next.seed !== current.seed;
  const identity: FingerprintIdentityV1 = {
    ...(changedSeed ? createFingerprintIdentity(next.seed) : previous),
    revision: previous.revision + 1,
  };
  if (!Number.isSafeInteger(identity.revision)) throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
  // Device changes need a new coherent GPU capability pool. Locale, screen and
  // policy changes preserve the old native snapshot for targeted reconciliation.
  if (changedSeed || next.device !== current.device) delete identity.snapshots;
  return { ...next, identity };
}
