import type { JSX } from "react";
import { useTranslation } from "react-i18next";
import { formatUiError } from "../../i18n/errors";
import { networkButton } from "./ProxyEditor";
import type { XrayCapabilityState } from "./useXrayCapabilities";
import { HelpTip } from "../atoms/HelpTip";

export function XrayCapabilityNotice({ state, compact = false }: { state: XrayCapabilityState; compact?: boolean }): JSX.Element {
  const { t } = useTranslation("proxy");
  if (state.loading) return <p role="status" className="text-xs text-slate-400">{t("xray.platformChecking")}</p>;
  if (state.error) return <div role="alert" className="space-y-2 text-xs text-red-400">
    <p>{formatUiError({ errorCode: "XRAY_CAPABILITY_UNAVAILABLE" }, t)}</p>
    <button type="button" className={networkButton} onClick={state.reload}>{t("xray.retryPlatform")}</button>
  </div>;
  const value = state.capabilities;
  const platform = t(`xray.platformNames.${value?.platformKey}`, { defaultValue: value?.platformKey ?? "" });
  if (compact && value?.availability === "supported") return <span className="inline-flex items-center gap-1 text-xs text-slate-500"><HelpTip label={t("xray.platformInfo")}>{t("xray.platform", { platform })}<br />{t("xray.supportedHint")}</HelpTip></span>;
  return <div role="status" className="space-y-1 text-xs text-slate-400">
    <p>{t("xray.platform", { platform })}</p>
    {value?.availability === "supported"
      ? <p>{t("xray.supportedHint")}</p>
      : <>
        <p>{formatUiError({ errorCode: value?.reasonCode ?? "XRAY_PLATFORM_UNSUPPORTED" }, t)}</p>
        <p>{t("xray.unavailableHint")}</p>
      </>}
  </div>;
}
