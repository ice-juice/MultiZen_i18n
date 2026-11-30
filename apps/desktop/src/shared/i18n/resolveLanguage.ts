import type { UiLanguage, ResolvedUiLanguage } from "./types";

/** Script takes precedence over region: zh-Hans-TW is simplified Chinese. */
export function resolveLanguage(preference: UiLanguage, systemLocale: string): ResolvedUiLanguage {
  if (preference !== "system") return preference;
  try {
    const locale = new Intl.Locale(systemLocale);
    if (locale.language !== "zh") return "en";
    if (locale.script === "Hant") return "zh-TW";
    if (locale.script === "Hans") return "zh-CN";
    return ["TW", "HK", "MO"].includes(locale.region ?? "") ? "zh-TW" : "zh-CN";
  } catch {
    return "en";
  }
}
