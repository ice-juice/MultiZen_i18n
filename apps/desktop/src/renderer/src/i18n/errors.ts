import type { TFunction } from "i18next";
import { resources } from "../../../shared/i18n/resources";
import { UI_ERROR_MESSAGE_PREFIX } from "../../../shared/i18n/types";

/** Translate explicit UI codes; never guess from arbitrary third-party text. */
export function formatUiError(error: unknown, t: TFunction): string {
  let code = error && typeof error === "object" && "errorCode" in error
    ? (error as { errorCode?: unknown }).errorCode : undefined;
  // Electron preserves an Error's message, not its arbitrary custom fields.
  // Only parse our explicit transport envelope; arbitrary English stays opaque.
  if (!code && error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    const position = error.message.indexOf(UI_ERROR_MESSAGE_PREFIX);
    if (position >= 0) {
      try { code = (JSON.parse(error.message.slice(position + UI_ERROR_MESSAGE_PREFIX.length)) as { errorCode?: unknown }).errorCode; }
      catch { /* malformed or external diagnostics use the safe fallback */ }
    }
  }
  const key = typeof code === "string" && Object.hasOwn(resources.en.errors, code) ? code : "UNKNOWN";
  return String(t(key, { ns: "errors" }));
}
