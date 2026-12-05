import { Select } from "../atoms/Select";
import { useEffect, useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import type { XrayState } from "@multizen/types";
import { networkInput } from "./ProxyEditor";
export function XraySelector({
  value,
  onChange,
}: {
  value: string;
  onChange(id: string): void;
}): JSX.Element {
  const { t } = useTranslation("proxy");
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
    <label className="block text-xs text-slate-400">
      {t("xray.selectInstance")}
      <Select
        aria-label={t("xray.selectInstance")}
        className={networkInput}
        value={value}
        onValueChange={(nextValue) => onChange(nextValue)}
      >
        <option value="">{t("xray.selectInstance")}</option>
        {value && !items.some((i) => i.id === value) && (
          <option disabled value={value}>
            {t("xray.unavailable")}
          </option>
        )}
        {items.map((i) => (
          <option key={i.id} value={i.id} disabled={i.status !== "ready"}>
            {i.name} · {i.nodeName} · {t(`xray.${i.status}`)}
          </option>
        ))}
      </Select>
      <span className="block mt-1">{t("xray.selectHint")}</span>
    </label>
  );
}
