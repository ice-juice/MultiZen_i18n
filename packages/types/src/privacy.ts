/** Versioned, engine-neutral choices. Missing policy retains legacy behavior. */
export const FONT_PRESET_REVISION = "camoufox-win-v1" as const;
export const FONT_PRESET_COUNTRIES = ["US", "GB", "SG", "CN", "TW", "HK", "JP", "KR"] as const;
export type FontPresetCountry = typeof FONT_PRESET_COUNTRIES[number];
export type WebRtcMode = "disabled" | "masked" | "real";
export type FontPolicy =
  | { mode: "engine-default" }
  | { mode: "region-preset"; regionSource: "proxy"; presetRevision: typeof FONT_PRESET_REVISION }
  | { mode: "region-preset"; regionSource: "fixed"; country: FontPresetCountry; presetRevision: typeof FONT_PRESET_REVISION };

export interface BrowserPrivacyPolicyV1 {
  schemaVersion: 1;
  fonts?: FontPolicy;
  webrtc?: WebRtcMode;
}

export interface BrowserPrivacyHost {
  platform?: string;
  arch?: string;
}

/** Configuration eligibility only. Launch still verifies the exact engine files
 * and applied behavior. macOS arm64 registers WebRTC after its native MAC-02
 * verification; macOS fonts remain unregistered until MAC-03. */
export function browserPrivacyCapabilities(
  engine: "camoufox" | "cloakbrowser", host: BrowserPrivacyHost, device?: string,
): { webrtc: Record<WebRtcMode, boolean>; fonts: { regionPreset: boolean } } {
  const windowsCamoufox = engine === "camoufox" && host.platform === "win32" && host.arch === "x64";
  const macosArmCamoufox = engine === "camoufox" && host.platform === "darwin" && host.arch === "arm64";
  const webrtcSupported = windowsCamoufox || macosArmCamoufox;
  return {
    webrtc: { disabled: webrtcSupported, real: webrtcSupported, masked: false },
    fonts: { regionPreset: windowsCamoufox && (device === undefined || device.startsWith("windows")) },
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
      if (fonts.presetRevision !== FONT_PRESET_REVISION) throw privacyError();
      if (fonts.regionSource === "proxy") {
        if (Object.hasOwn(fonts, "country")) throw privacyError();
        result.fonts = { mode: "region-preset", regionSource: "proxy", presetRevision: FONT_PRESET_REVISION };
      } else if (fonts.regionSource === "fixed") {
        const country = typeof fonts.country === "string" ? fonts.country.toUpperCase() : "";
        if (!(FONT_PRESET_COUNTRIES as readonly string[]).includes(country)) throw privacyError();
        result.fonts = { mode: "region-preset", regionSource: "fixed", country: country as FontPresetCountry, presetRevision: FONT_PRESET_REVISION };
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
