import { createInstance, type i18n } from "i18next";
import type { ResolvedUiLanguage } from "./types";
import enCommon from "./locales/en/common.json";
import enApp from "./locales/en/app.json";
import enShell from "./locales/en/shell.json";
import enSettings from "./locales/en/settings.json";
import enOnboarding from "./locales/en/onboarding.json";
import enProfiles from "./locales/en/profiles.json";
import enProxy from "./locales/en/proxy.json";
import enFingerprint from "./locales/en/fingerprint.json";
import enExtensions from "./locales/en/extensions.json";
import enMcp from "./locales/en/mcp.json";
import enUpdates from "./locales/en/updates.json";
import enNative from "./locales/en/native.json";
import enErrors from "./locales/en/errors.json";
import cnCommon from "./locales/zh-CN/common.json";
import cnApp from "./locales/zh-CN/app.json";
import cnShell from "./locales/zh-CN/shell.json";
import cnSettings from "./locales/zh-CN/settings.json";
import cnOnboarding from "./locales/zh-CN/onboarding.json";
import cnProfiles from "./locales/zh-CN/profiles.json";
import cnProxy from "./locales/zh-CN/proxy.json";
import cnFingerprint from "./locales/zh-CN/fingerprint.json";
import cnExtensions from "./locales/zh-CN/extensions.json";
import cnMcp from "./locales/zh-CN/mcp.json";
import cnUpdates from "./locales/zh-CN/updates.json";
import cnNative from "./locales/zh-CN/native.json";
import cnErrors from "./locales/zh-CN/errors.json";
import twCommon from "./locales/zh-TW/common.json";
import twApp from "./locales/zh-TW/app.json";
import twShell from "./locales/zh-TW/shell.json";
import twSettings from "./locales/zh-TW/settings.json";
import twOnboarding from "./locales/zh-TW/onboarding.json";
import twProfiles from "./locales/zh-TW/profiles.json";
import twProxy from "./locales/zh-TW/proxy.json";
import twFingerprint from "./locales/zh-TW/fingerprint.json";
import twExtensions from "./locales/zh-TW/extensions.json";
import twMcp from "./locales/zh-TW/mcp.json";
import twUpdates from "./locales/zh-TW/updates.json";
import twNative from "./locales/zh-TW/native.json";
import twErrors from "./locales/zh-TW/errors.json";

// Static imports bundle identically in main and file:// renderer; no network loader.
export const resources = {
  "en": { common: enCommon, app: enApp, shell: enShell, settings: enSettings, onboarding: enOnboarding, profiles: enProfiles, proxy: enProxy, fingerprint: enFingerprint, extensions: enExtensions, mcp: enMcp, updates: enUpdates, native: enNative, errors: enErrors },
  "zh-CN": { common: cnCommon, app: cnApp, shell: cnShell, settings: cnSettings, onboarding: cnOnboarding, profiles: cnProfiles, proxy: cnProxy, fingerprint: cnFingerprint, extensions: cnExtensions, mcp: cnMcp, updates: cnUpdates, native: cnNative, errors: cnErrors },
  "zh-TW": { common: twCommon, app: twApp, shell: twShell, settings: twSettings, onboarding: twOnboarding, profiles: twProfiles, proxy: twProxy, fingerprint: twFingerprint, extensions: twExtensions, mcp: twMcp, updates: twUpdates, native: twNative, errors: twErrors },
};

export function createI18n(language: ResolvedUiLanguage = "en"): i18n {
  const instance = createInstance();
  void instance.init({ resources, lng: language, fallbackLng: "en", supportedLngs: ["en", "zh-CN", "zh-TW"],
    load: "currentOnly", ns: Object.keys(resources.en), defaultNS: "common", initImmediate: false,
    interpolation: { escapeValue: false }, returnNull: false,
    saveMissing: true,
    // Log only the developer-owned key, never interpolation data/user values.
    missingKeyHandler: (_languages, namespace, key) => {
      console.warn(`[i18n] Missing message: ${namespace}:${key}`);
    },
    parseMissingKeyHandler: () => resources[(instance.resolvedLanguage as ResolvedUiLanguage) || "en"].errors.UNKNOWN,
  });
  return instance;
}
