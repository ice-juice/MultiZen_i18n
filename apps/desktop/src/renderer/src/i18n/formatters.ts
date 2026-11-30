import i18n from "./index";
export { relativeTime, formatTime } from "../lib/relativeTime";
export function formatNumber(value: number, locale = i18n.resolvedLanguage || "en", options?: Intl.NumberFormatOptions) {
  return new Intl.NumberFormat(locale, options).format(value);
}
export function formatBytes(bytes: number, locale = i18n.resolvedLanguage || "en") {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(4, Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1024)));
  return `${formatNumber(bytes / 1024 ** index, locale, { maximumFractionDigits: 1 })} ${units[index]}`;
}
