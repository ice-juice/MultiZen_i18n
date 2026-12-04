import { useEffect, useState, type JSX } from "react";
import { HelpTip } from "../atoms/HelpTip";
import { useTranslation } from "react-i18next";
import type { XrayState } from "@multizen/types";
import { networkInput } from "./ProxyEditor";
import { useXrayCapabilities } from "./useXrayCapabilities";
import { XrayCapabilityNotice } from "./XrayCapabilityNotice";
export function XraySelector({
  value,
  onChange,
}: {
  value: string;
  onChange(id: string): void;
}): JSX.Element {
  const { t } = useTranslation("proxy");
  const capability = useXrayCapabilities();
  const [items, setItems] = useState<XrayState[]>([]);
  useEffect(() => {
    let alive = true;
    const load = () => {
      void window.multizen.xray
        ?.list()
        .then((r) => {
          if (alive) setItems(r);
        })
        .catch(() => {});
    };
    load();
    const off = window.multizen.network.onChanged(load);
    return () => {
      alive = false;
      off();
    };
  }, []);
  return (
    <div className="space-y-2 text-xs text-slate-400">
      <div className="flex items-center gap-1.5">{t("xray.selectInstance")}{items.some(i => i.status === "ready") && <HelpTip label={t("xray.selectInstance")}>{t("xray.selectHint")}</HelpTip>}</div>
      <select
        aria-label={t("xray.selectInstance")}
        className={networkInput}
        value={value}
        disabled={!capability.canRun}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">{t("xray.selectInstance")}</option>
        {value && !items.some((i) => i.id === value) && (
          <option disabled value={value}>
            {t("xray.unavailable")}
          </option>
        )}
        {items.map((i) => (
          <option key={i.id} value={i.id} disabled={!capability.canRun || i.status !== "ready"}>
            {i.name} · {i.nodeName} · {t(`xray.${i.status}`)}
          </option>
        ))}
      </select>
      {!items.some(i => i.status === "ready") && <span className="block mt-1">{t("xray.selectHint")}</span>}
      <XrayCapabilityNotice state={capability} />
    </div>
  );
}
