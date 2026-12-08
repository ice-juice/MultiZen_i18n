import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  parseBrowserPrivacyPolicy, privacyError, FONT_PRESET_COUNTRIES, browserPrivacyCapabilities,
  type BrowserPrivacyPolicyV1, type BrowserPrivacyApplication, type Profile, type BrowserEngine,
} from "@multizen/types";
import { CAMOUFOX_PRIVACY_FILES, CAMOUFOX_FONT_FILES, CAMOUFOX_RESOURCE_VARIANTS, BUNDLED_FONT_FAMILIES } from "./fontResources";

const applications = new Map<string, BrowserPrivacyApplication>();

/** Runtime observations are never persisted into the profile or exported. */
export function beginPrivacyApplication(profile: Profile, engine: BrowserEngine, routeFingerprint?: string): void {
  applications.set(profile.id, {
    state: "pending", engine, checkedAt: new Date().toISOString(),
    launchGeneration: randomUUID(), routeFingerprint,
  });
  const requested = parseBrowserPrivacyPolicy(profile.fingerprint?.privacy);
  applications.set(profile.id, { ...applications.get(profile.id)!, requested, state: requested ? "pending" : "legacy" });
}

export function failPrivacyApplication(profileId: string, error: unknown): void {
  const existing = applications.get(profileId);
  if (!existing) return;
  const reasonCode = (error as { errorCode?: string })?.errorCode;
  applications.set(profileId, { ...existing, effective: undefined, state: "failed", checkedAt: new Date().toISOString(), reasonCode: reasonCode?.startsWith("PRIVACY_") ? reasonCode : "PROFILE_LAUNCH_FAILED" });
}

export function getPrivacyApplication(profileId: string, running: boolean): BrowserPrivacyApplication | undefined {
  const value = applications.get(profileId);
  if (!value) return undefined;
  // A stopped browser has no currently applied policy. Preserve the last failure.
  return structuredClone(!running && value.state === "applied" ? { ...value, effective: undefined, state: "inactive" } : value);
}

export interface PrivacyLaunchPlan {
  requested?: BrowserPrivacyPolicyV1;
  fonts?: string[];
  country?: string;
  fontSeed?: number;
  webrtc?: "disabled" | "real";
  normalizeDefaultFonts?: boolean;
  requiresKernelVerification: boolean;
}

export function privacyNeedsProxyCountry(profile: Profile): boolean {
  const fonts = parseBrowserPrivacyPolicy(profile.fingerprint?.privacy)?.fonts;
  return fonts?.mode === "region-preset" && fonts.regionSource === "proxy";
}

/** Capability checks run before any browser is started; unverified masking never falls back. */
export function resolvePrivacyLaunch(
  profile: Profile, engine: BrowserEngine,
  facts: { hasProxy: boolean; country?: string; platform?: string; arch?: string } = { hasProxy: false },
): PrivacyLaunchPlan {
  const requested = parseBrowserPrivacyPolicy(profile.fingerprint?.privacy);
  const host = { platform: facts.platform ?? process.platform, arch: facts.arch ?? process.arch };
  const plan: PrivacyLaunchPlan = { requested, requiresKernelVerification: false,
    normalizeDefaultFonts: engine === "camoufox" && host.platform === "win32" && host.arch === "x64" };
  if (!requested) return plan;
  if (requested.webrtc === "masked") throw privacyError("PRIVACY_WEBRTC_MASK_UNVERIFIED");
  const controlledFonts = requested.fonts?.mode === "region-preset";
  if (!controlledFonts && !requested.webrtc) return plan;
  if (engine !== "camoufox") throw privacyError("PRIVACY_ENGINE_UNSUPPORTED");
  const capabilities = browserPrivacyCapabilities(engine, host, profile.fingerprint.device);
  if (requested.webrtc && !capabilities.webrtc[requested.webrtc]) throw privacyError("PRIVACY_PLATFORM_UNSUPPORTED");
  if (controlledFonts) {
    if (!browserPrivacyCapabilities(engine, host).fonts.regionPreset) throw privacyError("PRIVACY_PLATFORM_UNSUPPORTED");
    if (!capabilities.fonts.regionPreset) throw privacyError("PRIVACY_FONT_PRESET_UNSUPPORTED");
    const policy = requested.fonts!;
    if (policy.mode !== "region-preset") throw privacyError("PRIVACY_INVALID");
    if (policy.regionSource === "proxy" && (!facts.hasProxy || !facts.country)) throw privacyError("PRIVACY_GEO_REQUIRED");
    const country = (policy.regionSource === "proxy" ? facts.country : policy.country)?.toUpperCase();
    if (!country || !FONT_PRESET_COUNTRIES.includes(country as typeof FONT_PRESET_COUNTRIES[number])) throw privacyError("PRIVACY_FONT_PRESET_UNSUPPORTED");
    plan.country = country;
    plan.fonts = [...BUNDLED_FONT_FAMILIES];
    plan.fontSeed = createHash("sha256").update(profile.fingerprint.seed ?? profile.id).digest().readUInt32BE(0) || 1;
  }
  plan.webrtc = requested.webrtc as "disabled" | "real" | undefined;
  plan.requiresKernelVerification = true;
  return plan;
}

export function camoufoxPrivacyInput(plan: PrivacyLaunchPlan): Record<string, unknown> {
  return {
    ...(plan.webrtc ? { block_webrtc: plan.webrtc === "disabled" } : {}),
  };
}

function nativeFontConfig(env: Record<string, string | undefined> | undefined): Record<string, unknown> {
  const chunks = Object.entries(env ?? {}).filter(([key]) => /^CAMOU_CONFIG_\d+$/.test(key)).sort(([a], [b]) => Number(a.slice(13)) - Number(b.slice(13)));
  const config = JSON.parse(chunks.map(([, value]) => value).join("")) as Record<string, unknown>;
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
  return config;
}

/** Keep the generated default system-font list while separating it from the
 * kernel's FontFace gate. This compatibility fix is validated on Windows x64. */
export function camoufoxDefaultFontPrefs(env: Record<string, string | undefined> | undefined, plan: PrivacyLaunchPlan): Record<string, string> {
  if (plan.fonts || !plan.normalizeDefaultFonts) return {};
  if (!Object.keys(env ?? {}).some(key => /^CAMOU_CONFIG_\d+$/.test(key))) return {};
  try {
    const fonts = nativeFontConfig(env).fonts;
    if (fonts === undefined) return {};
    if (!Array.isArray(fonts) || fonts.some(font => typeof font !== "string" || !font.trim() || /[,\r\n\0]/.test(font))) throw new Error();
    return fonts.length ? { "font.system.whitelist": fonts.join(",") } : {};
  } catch { throw privacyError("PRIVACY_KERNEL_UNVERIFIED"); }
}

/** The kernel's config.fonts also blocks downloaded fonts. System-font lists
 * belong in Gecko preferences, including when restoring the generated default.
 * Preserve the default spacing seed and all other native identity values. */
export function camoufoxPrivacyEnvironment(env: Record<string, string | undefined> | undefined, plan: PrivacyLaunchPlan): Record<string, string | undefined> | undefined {
  if (!plan.fonts && !plan.normalizeDefaultFonts) return env;
  if (!plan.fonts && !Object.keys(env ?? {}).some(key => /^CAMOU_CONFIG_\d+$/.test(key))) return env;
  try {
    const config = nativeFontConfig(env);
    delete config.fonts;
    if (plan.fonts) config["fonts:spacing_seed"] = plan.fontSeed;
    const result = Object.fromEntries(Object.entries(env ?? {}).filter(([key]) => !/^CAMOU_CONFIG_\d+$/.test(key)));
    const encoded = JSON.stringify(config);
    for (let index = 0; index < encoded.length; index += 2047) result[`CAMOU_CONFIG_${Math.floor(index / 2047) + 1}`] = encoded.slice(index, index + 2047);
    return result;
  } catch { throw privacyError("PRIVACY_KERNEL_UNVERIFIED"); }
}

/** Apply AFTER launchOptions and other preference merges. */
export function camoufoxPrivacyPrefs(plan: PrivacyLaunchPlan): Record<string, string | number | boolean> {
  return {
    ...(plan.fonts ? {
      "gfx.bundled-fonts.activate": 1,
      "font.system.whitelist": plan.fonts.join(","),
      // Generic fallback stays inside the bundled, allowlisted families.
      "font.name.sans-serif.x-western": "Arimo", "font.name.serif.x-western": "Tinos",
      "font.name.monospace.x-western": "Cousine",
      "font.name.sans-serif.zh-CN": "Noto Sans SC", "font.name.serif.zh-CN": "Noto Sans SC",
      "font.name.sans-serif.zh-TW": "Noto Sans TC", "font.name.serif.zh-TW": "Noto Sans TC",
      "font.name.sans-serif.zh-HK": "Noto Sans TC", "font.name.serif.zh-HK": "Noto Sans TC",
      "font.name.sans-serif.ja": "Noto Sans JP", "font.name.serif.ja": "Noto Sans JP",
      "font.name.sans-serif.ko": "Noto Sans KR", "font.name.serif.ko": "Noto Sans KR",
    } : {}),
    ...(plan.webrtc ? { "media.peerconnection.enabled": plan.webrtc !== "disabled" } : {}),
    ...(plan.webrtc === "real" ? {
      "media.peerconnection.ice.proxy_only_if_behind_proxy": false,
      "media.peerconnection.ice.proxy_only_if_pbmode": false,
      "media.peerconnection.ice.proxy_only": false,
    } : {}),
  };
}

async function digestFile(path: string): Promise<string> {
  const state = await lstat(path);
  if (!state.isFile() || state.isSymbolicLink()) throw privacyError("PRIVACY_KERNEL_UNVERIFIED");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Exact measured candidate only; checking each launch also covers offline replacement/rollback. */
export async function verifyPrivacyKernel(executable: string, plan: PrivacyLaunchPlan): Promise<string | undefined> {
  if (!plan.requiresKernelVerification) return undefined;
  try {
    const manifest = { ...CAMOUFOX_PRIVACY_FILES, ...(plan.fonts ? CAMOUFOX_FONT_FILES : {}) };
    const identity = createHash("sha256");
    const base = dirname(executable);
    // Unknown preference sources can lock and override a requested policy.
    for (const [directory, expected] of [["defaults", ["pref"]], ["defaults/pref", ["channel-prefs.js"]], ["distribution", ["policies.json"]]] as const) {
      const names = (await readdir(join(base, directory))).sort();
      if (JSON.stringify(names) !== JSON.stringify(expected)) throw privacyError("PRIVACY_KERNEL_UNVERIFIED");
    }
    const omni = await digestFile(join(base, "omni.ja")), policies = await digestFile(join(base, "distribution/policies.json"));
    if (!CAMOUFOX_RESOURCE_VARIANTS.some(variant => variant["omni.ja"] === omni && variant["distribution/policies.json"] === policies)) throw privacyError("PRIVACY_KERNEL_UNVERIFIED");
    identity.update(omni).update(policies);
    for (const [file, expected] of Object.entries(manifest)) {
      const actual = await digestFile(join(dirname(executable), file));
      if (actual !== expected) throw privacyError("PRIVACY_KERNEL_UNVERIFIED");
      identity.update(file).update(actual);
    }
    return identity.digest("hex");
  } catch { throw privacyError("PRIVACY_KERNEL_UNVERIFIED"); }
}

/** Read back critical page-visible behavior before exposing a successful launch. */
export async function verifyAppliedPrivacy(page: { evaluate(expression: string): Promise<unknown> }, plan: PrivacyLaunchPlan): Promise<void> {
  if (!plan.requiresKernelVerification) return;
  try {
    const observed = await page.evaluate(`(() => {
      const ctx = document.createElement('canvas').getContext('2d');
      const unexpectedFonts = [];
      if (${Boolean(plan.fonts)}) {
        for (const base of ['monospace', 'sans-serif', 'serif']) {
          ctx.font = '20px ' + base;
          const width = ctx.measureText('mwlxg阅日').width;
          for (const name of ['SimSun', 'Microsoft YaHei', 'Bahnschrift']) {
            ctx.font = '20px "' + name + '",' + base;
            if (Math.abs(ctx.measureText('mwlxg阅日').width - width) > 0.1) unexpectedFonts.push(name);
          }
        }
      }
      return { rtc: typeof RTCPeerConnection === 'function', unexpectedFonts };
    })()`) as { rtc?: boolean; unexpectedFonts?: unknown[] };
    if (plan.webrtc && observed.rtc !== (plan.webrtc === "real")) throw new Error();
    if (plan.fonts && (!Array.isArray(observed.unexpectedFonts) || observed.unexpectedFonts.length)) throw new Error();
  } catch { throw privacyError("PRIVACY_APPLY_FAILED"); }
}

export function completePrivacyApplication(profileId: string, plan: PrivacyLaunchPlan, engineIdentity?: string): BrowserPrivacyApplication | undefined {
  const state = applications.get(profileId);
  if (!state) return undefined;
  const result: BrowserPrivacyApplication = {
    ...state, state: plan.requested ? "applied" : "legacy", effective: plan.requested,
    checkedAt: new Date().toISOString(), engineIdentity,
    engineVersion: engineIdentity ? "152.0.4-beta.30" : undefined,
    fontPreset: plan.fonts ? `${plan.requested?.fonts?.mode === "region-preset" ? plan.requested.fonts.presetRevision : ""}:${plan.country}` : undefined,
  };
  applications.set(profileId, result);
  return structuredClone(result);
}
