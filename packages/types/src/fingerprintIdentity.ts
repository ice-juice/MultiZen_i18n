import type { BrowserEngine, FingerprintConfig } from "./index.js";
import { parseBrowserPrivacyPolicy } from "./privacy.js";

/** Distribution capability only; the native adapter must still probe every Mac launch. */
export function isFingerprintLocaleSupported(engine: BrowserEngine, locale: string, platform: string | undefined): boolean {
  return engine !== "cloakbrowser" || platform !== "darwin" || locale === "en-US";
}

export type FingerprintJsonValue = string | number | boolean | null | FingerprintJsonValue[] | { [key: string]: FingerprintJsonValue };

/** Portable identity data only: never process environment, proxy credentials or paths. */
export interface EngineFingerprintSnapshot {
  schemaVersion: 1;
  identityRevision: number;
  adapterVersion: string;
  kernelIdentity: string;
  engineVersion: string;
  config: Record<string, FingerprintJsonValue>;
  firefoxUserPrefs?: Record<string, string | number | boolean>;
  sourceFingerprint: Omit<FingerprintConfig, "identity">;
}

export interface FingerprintIdentityV1 {
  schemaVersion: 1;
  revision: number;
  generatorVersion: string;
  /** Legacy Camoufox profiles without a snapshot have never had a stable identity. */
  origin: "generated" | "legacy";
  /** The final numeric Chromium seed. Do not hash this value a second time. */
  cloakbrowserSeed: string;
  snapshots?: Partial<Record<BrowserEngine, EngineFingerprintSnapshot>>;
  /** Explicit archive-only completion of the original sparse persona schema. */
  migration?: {
    schemaVersion: 1;
    archiveVersion: 1 | 2 | 3 | 4;
    originalFingerprint: Record<string, FingerprintJsonValue>;
    inferredFields: string[];
  };
}

export function fingerprintIdentityError(code: string): Error & { code: string; errorCode: string } {
  return Object.assign(new Error(code), { code, errorCode: code });
}

function need(ok: unknown): asserts ok {
  if (!ok) throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function exactKeys(value: Record<string, unknown>, keys: string[]): void {
  need(Object.keys(value).every(key => keys.includes(key)));
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096;
}

function json(value: unknown, depth = 0): void {
  need(depth <= 12);
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    if (typeof value === "string") need(value.length <= 32768);
    return;
  }
  if (typeof value === "number") { need(Number.isFinite(value)); return; }
  if (Array.isArray(value)) { need(value.length <= 8192); for (const entry of value) json(entry, depth + 1); return; }
  need(record(value));
  need(Object.keys(value).length <= 8192);
  for (const [key, entry] of Object.entries(value)) {
    need(!["__proto__", "prototype", "constructor"].includes(key));
    json(entry, depth + 1);
  }
}

export const FINGERPRINT_SOURCE_KEYS = [
  "device", "userAgent", "platform", "clientHints", "locale", "languages", "acceptLanguage", "timezone", "country",
  "screen", "availScreen", "dpr", "webgl", "hardwareConcurrency", "deviceMemory", "seed", "privacy", "timezonePolicy",
] as const;

export const LEGACY_FINGERPRINT_KEYS = ["userAgent", "locale", "timezone", "screen", "webgl", "hardwareConcurrency", "deviceMemory", "platform"] as const;

export function validateFingerprintSource(value: unknown): asserts value is Omit<FingerprintConfig, "identity"> {
  need(record(value));
  exactKeys(value, [...FINGERPRINT_SOURCE_KEYS]);
  for (const key of ["device", "userAgent", "platform", "locale", "acceptLanguage", "timezone", "country"]) need(text(value[key]));
  need(["MacIntel", "Win32", "Linux x86_64"].includes(value.platform as string));
  need(Array.isArray(value.languages) && value.languages.length > 0 && value.languages.length <= 32 && value.languages.every(text));
  for (const key of ["screen", "availScreen"]) {
    if (key === "availScreen" && value[key] === undefined) continue;
    const dimensions = value[key];
    need(record(dimensions)); exactKeys(dimensions, ["width", "height"]);
    need(Number.isSafeInteger(dimensions.width) && Number(dimensions.width) > 0 && Number(dimensions.width) <= 32768);
    need(Number.isSafeInteger(dimensions.height) && Number(dimensions.height) > 0 && Number(dimensions.height) <= 32768);
  }
  const screen = value.screen as { width: number; height: number };
  const available = value.availScreen as { width: number; height: number } | undefined;
  need(!available || (available.width <= screen.width && available.height <= screen.height));
  need(typeof value.dpr === "number" && Number.isFinite(value.dpr) && value.dpr > 0 && value.dpr <= 16);
  need(Number.isSafeInteger(value.hardwareConcurrency) && Number(value.hardwareConcurrency) > 0 && Number(value.hardwareConcurrency) <= 1024);
  need(typeof value.deviceMemory === "number" && Number.isFinite(value.deviceMemory) && value.deviceMemory > 0 && value.deviceMemory <= 4096);
  need(record(value.webgl)); exactKeys(value.webgl, ["vendor", "renderer"]);
  need(text(value.webgl.vendor) && text(value.webgl.renderer));
  need(record(value.clientHints));
  const hints = ["secChUa", "secChUaPlatform", "secChUaPlatformVersion", "secChUaArch", "secChUaBitness", "secChUaMobile", "secChUaModel", "secChUaFullVersionList"];
  exactKeys(value.clientHints, hints);
  for (const key of hints) need(typeof value.clientHints[key] === "string" && String(value.clientHints[key]).length <= 4096);
  need(value.seed === undefined || text(value.seed));
  need(value.timezonePolicy === undefined || value.timezonePolicy === "fixed" || value.timezonePolicy === "proxy");
}

/** Validates the portable metadata envelope. Native property support is checked by the engine adapter. */
export function parseEngineFingerprintSnapshot(value: unknown): EngineFingerprintSnapshot {
  need(record(value));
  exactKeys(value, ["schemaVersion", "identityRevision", "adapterVersion", "kernelIdentity", "engineVersion", "config", "firefoxUserPrefs", "sourceFingerprint"]);
  need(value.schemaVersion === 1 && Number.isSafeInteger(value.identityRevision) && Number(value.identityRevision) >= 1);
  need(text(value.adapterVersion) && text(value.kernelIdentity) && text(value.engineVersion));
  need(record(value.config));
  for (const key of Object.keys(value.config)) {
    need(!/(?:proxy|password|credential|executable|addon|geolocation|webrtc|(?:^|[.:_])(?:env|path|ip)(?:$|[.:_]))/i.test(key));
  }
  json(value.config);
  need(record(value.sourceFingerprint));
  validateFingerprintSource(value.sourceFingerprint);
  parseBrowserPrivacyPolicy(value.sourceFingerprint.privacy);
  need(text(value.sourceFingerprint.seed));
  if (value.firefoxUserPrefs !== undefined) {
    need(record(value.firefoxUserPrefs));
    for (const [key, entry] of Object.entries(value.firefoxUserPrefs)) {
      need(!/(?:proxy|password|credential|path|directory|download)/i.test(key));
      need(typeof entry === "string" || typeof entry === "boolean" || (typeof entry === "number" && Number.isFinite(entry)));
    }
  }
  need(JSON.stringify(value).length <= 1024 * 1024);
  return structuredClone(value) as unknown as EngineFingerprintSnapshot;
}

export function parseFingerprintIdentity(value: unknown): FingerprintIdentityV1 | undefined {
  if (value === undefined) return undefined;
  need(record(value));
  exactKeys(value, ["schemaVersion", "revision", "generatorVersion", "origin", "cloakbrowserSeed", "snapshots", "migration"]);
  need(value.schemaVersion === 1 && Number.isSafeInteger(value.revision) && Number(value.revision) >= 1);
  need(text(value.generatorVersion));
  need(value.origin === "generated" || value.origin === "legacy");
  need(typeof value.cloakbrowserSeed === "string" && /^\d{5}$/.test(value.cloakbrowserSeed) && Number(value.cloakbrowserSeed) >= 10000);
  const result: FingerprintIdentityV1 = {
    schemaVersion: 1, revision: Number(value.revision), generatorVersion: value.generatorVersion,
    origin: value.origin, cloakbrowserSeed: value.cloakbrowserSeed,
  };
  if (value.snapshots !== undefined) {
    need(record(value.snapshots));
    exactKeys(value.snapshots, ["cloakbrowser", "camoufox"]);
    result.snapshots = {};
    for (const engine of ["cloakbrowser", "camoufox"] as const) {
      if (value.snapshots[engine] === undefined) continue;
      const snapshot = parseEngineFingerprintSnapshot(value.snapshots[engine]);
      need(snapshot.identityRevision <= result.revision);
      result.snapshots[engine] = snapshot;
    }
  }
  if (value.migration !== undefined) {
    need(value.origin === "legacy" && record(value.migration));
    exactKeys(value.migration, ["schemaVersion", "archiveVersion", "originalFingerprint", "inferredFields"]);
    need(value.migration.schemaVersion === 1 && [1, 2, 3, 4].includes(Number(value.migration.archiveVersion)) && typeof value.migration.archiveVersion === "number");
    need(record(value.migration.originalFingerprint));
    exactKeys(value.migration.originalFingerprint, [...LEGACY_FINGERPRINT_KEYS]);
    json(value.migration.originalFingerprint);
    need(Array.isArray(value.migration.inferredFields) && value.migration.inferredFields.every(field => typeof field === "string" && (FINGERPRINT_SOURCE_KEYS as readonly string[]).includes(field)));
    result.migration = structuredClone(value.migration) as unknown as NonNullable<FingerprintIdentityV1["migration"]>;
  }
  return result;
}
