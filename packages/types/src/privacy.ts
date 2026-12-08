/** Versioned, engine-neutral choices. Missing policy retains legacy behavior.
 * The Windows revision remains the historical Windows x64 preset; the macOS
 * revision identifies the natively measured macOS arm64 resource/policy set.
 * They are distinct so a Mac profile never silently applies an unverified
 * Windows request (and vice versa). */
export const FONT_PRESET_REVISION = "camoufox-win-v1" as const;
export const FONT_PRESET_REVISION_MACOS = "camoufox-mac-v1" as const;
export const FONT_PRESET_REVISIONS = [FONT_PRESET_REVISION, FONT_PRESET_REVISION_MACOS] as const;
export type FontPresetRevision = typeof FONT_PRESET_REVISIONS[number];
export const FONT_PRESET_COUNTRIES = ["US", "GB", "SG", "CN", "TW", "HK", "JP", "KR"] as const;
export type FontPresetCountry = typeof FONT_PRESET_COUNTRIES[number];
export type WebRtcMode = "disabled" | "masked" | "real";
export type FontPolicy =
  | { mode: "engine-default" }
  | { mode: "region-preset"; regionSource: "proxy"; presetRevision: FontPresetRevision }
  | { mode: "region-preset"; regionSource: "fixed"; country: FontPresetCountry; presetRevision: FontPresetRevision };

export interface BrowserPrivacyPolicyV1 {
  schemaVersion: 1;
  fonts?: FontPolicy;
  webrtc?: WebRtcMode;
}

export interface BrowserPrivacyHost {
  platform?: string;
  arch?: string;
}

export interface BrowserPrivacyFontCapability {
  regionPreset: boolean;
  /** Host's measured preset revision; present even when the selected device is
   * not eligible, so callers can distinguish "wrong device" from "no host". */
  presetRevision?: FontPresetRevision;
}

/** Configuration eligibility only. Launch still verifies the exact engine files
 * and applied behavior. macOS arm64 registers WebRTC (MAC-02) and its measured
 * font preset (MAC-03); macOS x64 remains unregistered. */
export function browserPrivacyCapabilities(
  engine: "camoufox" | "cloakbrowser", host: BrowserPrivacyHost, device?: string,
): { webrtc: Record<WebRtcMode, boolean>; fonts: BrowserPrivacyFontCapability } {
  const windowsCamoufox = engine === "camoufox" && host.platform === "win32" && host.arch === "x64";
  const macosArmCamoufox = engine === "camoufox" && host.platform === "darwin" && host.arch === "arm64";
  const webrtcSupported = windowsCamoufox || macosArmCamoufox;
  const presetRevision = windowsCamoufox ? FONT_PRESET_REVISION : macosArmCamoufox ? FONT_PRESET_REVISION_MACOS : undefined;
  const windowsDevice = device === undefined || device.startsWith("windows");
  const macDevice = device === undefined || device.startsWith("mac") || device.startsWith("imac");
  const regionPreset = windowsCamoufox ? windowsDevice : macosArmCamoufox ? macDevice || windowsDevice : false;
  return {
    webrtc: { disabled: webrtcSupported, real: webrtcSupported, masked: false },
    fonts: { regionPreset, ...(presetRevision ? { presetRevision } : {}) },
  };
}

/** Only new profiles receive a default; explicit and imported policies are kept. */
export function defaultBrowserPrivacyPolicy(
  engine: "camoufox" | "cloakbrowser", host: BrowserPrivacyHost,
): BrowserPrivacyPolicyV1 | undefined {
  return browserPrivacyCapabilities(engine, host).webrtc.disabled
    ? { schemaVersion: 1, webrtc: "disabled" }
    : undefined;
}

/** Runtime outcome; never accepted as user configuration or carried in an archive. */
export interface BrowserPrivacyApplication {
  state: "legacy" | "pending" | "applied" | "failed" | "inactive";
  requested?: BrowserPrivacyPolicyV1;
  effective?: BrowserPrivacyPolicyV1;
  engine: "cloakbrowser" | "camoufox";
  checkedAt: string;
  reasonCode?: string;
  engineVersion?: string;
  engineIdentity?: string;
  routeFingerprint?: string;
  launchGeneration?: string;
  fontPreset?: string;
}

export function privacyError(code = "PRIVACY_INVALID"): Error & { code: string; errorCode: string } {
  return Object.assign(new Error(code), { code, errorCode: code });
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw privacyError();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw privacyError();
  if (Object.keys(value).some(key => !keys.includes(key))) throw privacyError();
  return value as Record<string, unknown>;
}

/** Returns a detached normalized value. Never substitutes real mode for invalid data. */
export function parseBrowserPrivacyPolicy(value: unknown): BrowserPrivacyPolicyV1 | undefined {
  if (value === undefined) return undefined;
  const input = record(value, ["schemaVersion", "fonts", "webrtc"]);
  if (input.schemaVersion !== 1) throw privacyError();
  const result: BrowserPrivacyPolicyV1 = { schemaVersion: 1 };
  if (input.webrtc !== undefined) {
    if (input.webrtc !== "disabled" && input.webrtc !== "masked" && input.webrtc !== "real") throw privacyError();
    result.webrtc = input.webrtc;
  }
  if (input.fonts !== undefined) {
    const fonts = record(input.fonts, ["mode", "regionSource", "country", "presetRevision"]);
    if (fonts.mode === "engine-default") {
      if (Object.keys(fonts).some(key => key !== "mode")) throw privacyError();
      result.fonts = { mode: "engine-default" };
    } else if (fonts.mode === "region-preset") {
      if (!(FONT_PRESET_REVISIONS as readonly string[]).includes(fonts.presetRevision as string)) throw privacyError();
      const presetRevision = fonts.presetRevision as FontPresetRevision;
      if (fonts.regionSource === "proxy") {
        if (Object.hasOwn(fonts, "country")) throw privacyError();
        result.fonts = { mode: "region-preset", regionSource: "proxy", presetRevision };
      } else if (fonts.regionSource === "fixed") {
        const country = typeof fonts.country === "string" ? fonts.country.toUpperCase() : "";
        if (!(FONT_PRESET_COUNTRIES as readonly string[]).includes(country)) throw privacyError();
        result.fonts = { mode: "region-preset", regionSource: "fixed", country: country as FontPresetCountry, presetRevision };
      } else throw privacyError();
    } else throw privacyError();
  }
  return result;
}

/** Omission preserves the whole policy; an explicit envelope replaces it completely. */
export function mergeBrowserPrivacyPolicy(current: unknown, patch: unknown): BrowserPrivacyPolicyV1 | undefined {
  return parseBrowserPrivacyPolicy(patch === undefined ? current : patch);
}

/** List/get remain usable for repairs; callers must still validate before launching. */
export function privacyDiagnostic(value: unknown): "PRIVACY_INVALID" | undefined {
  try { parseBrowserPrivacyPolicy(value); return undefined; }
  catch { return "PRIVACY_INVALID"; }
}
