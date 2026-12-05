import { Select } from "../atoms/Select";
import { HelpTip } from "../atoms/HelpTip";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { UiLanguage } from "../../../../shared/i18n/types";
import { useLanguage } from "../../i18n/LanguageProvider";
import { resolveLanguage } from "../../../../shared/i18n/resolveLanguage";

const names = { en: "English", "zh-CN": "简体中文", "zh-TW": "繁體中文" };
export function LanguageSwitcher({ compact = false }: { compact?: boolean }) {
  const id = useId();
  const { t } = useTranslation("common");
  const { snapshot, saving, error, setLanguage } = useLanguage();
  const label = t("language.label");
  return <div className={`no-drag ${compact ? "flex items-center gap-1.5 min-w-0" : "flex flex-col gap-2"}`}>
    <div className={compact ? "sr-only" : "flex items-center gap-1.5"}><label htmlFor={id} className="text-[13px] text-slate-100 font-medium">{label}</label>{!compact && <HelpTip label={label}>{t("language.hint")}</HelpTip>}</div>
    <Select id={id} aria-label={label} value={snapshot.preference}
      disabled={saving || error === "language.saveUnknown"}
      onValueChange={(nextValue) => void setLanguage(nextValue as UiLanguage)}
      className="max-w-full min-w-0 rounded-lg bg-[#15161d] text-slate-200 border border-white/10 px-2 py-1.5 text-[12px] disabled:opacity-60 focus-visible:outline-purple-400"
      style={{ maxWidth: compact ? 158 : 280 }}>
      <option value="system">{t("language.system", { language: names[resolveLanguage("system", snapshot.systemLocale)] })}</option>
      {Object.entries(names).map(([value, name]) => <option key={value} value={value} lang={value}>{name}</option>)}
    </Select>
    {saving && <span role="status" className="text-xs text-slate-400">{t("language.saving")}</span>}
  </div>;
}
