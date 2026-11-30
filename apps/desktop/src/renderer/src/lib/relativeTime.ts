import i18n from "../i18n";

export function relativeTime(iso: string | undefined, locale = i18n.resolvedLanguage || "en"): string {
  if (!iso) return i18n.t("time.never", { ns: "common", lng: locale });
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return i18n.t("time.invalid", { ns: "common", lng: locale });
  const diff = Date.now() - d.getTime();
  if (diff < 0) return i18n.t("time.justNow", { ns: "common", lng: locale });
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" });
  const s = Math.floor(diff / 1000);
  if (s < 60) return formatter.format(-s, "second");
  const m = Math.floor(s / 60);
  if (m < 60) return formatter.format(-m, "minute");
  const h = Math.floor(m / 60);
  if (h < 24) return formatter.format(-h, "hour");
  const days = Math.floor(h / 24);
  if (days < 30) return formatter.format(-days, "day");
  return new Intl.DateTimeFormat(locale).format(d);
}

export function formatTime(iso: string, locale = i18n.resolvedLanguage || "en"): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return i18n.t("time.invalid", { ns: "common", lng: locale });
  return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(d);
}
