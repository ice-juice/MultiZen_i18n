import type { UiLanguage } from "@multizen/settings-store";

export type { UiLanguage };
export type ResolvedUiLanguage = Exclude<UiLanguage, "system">;
export interface LanguageSnapshot {
  preference: UiLanguage;
  systemLocale: string;
  resolvedLanguage: ResolvedUiLanguage;
  revision: number;
}
export interface LanguageApi {
  get(): Promise<LanguageSnapshot>;
  set(preference: UiLanguage): Promise<LanguageSnapshot>;
  onChanged(callback: (snapshot: LanguageSnapshot) => void): () => void;
}

/** Additive UI-only error metadata; existing MCP errors and tool IDs stay intact. */
export const UI_ERROR_MESSAGE_PREFIX = "MULTIZEN_UI_ERROR:";

export interface UiErrorDetails {
  errorCode?: string;
  params?: Record<string, string | number>;
}

export interface UiErrorEnvelope extends UiErrorDetails {
  __multizenUiError: true;
  message: string;
}
