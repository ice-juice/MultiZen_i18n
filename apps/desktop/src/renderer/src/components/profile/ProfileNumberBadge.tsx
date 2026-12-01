import { useTranslation } from "react-i18next";

export function ProfileNumberBadge({ number, profileId }: { number?: number; profileId: string }) {
  const { t } = useTranslation("profiles");
  if (!Number.isSafeInteger(number) || number! < 1) return null;
  const label = t("profiles:number", { number });
  return <span className="mono text-[11px] text-slate-400 shrink-0 tabular-nums" aria-label={label} title={`${label} · ${profileId}`}>#{number}</span>;
}
