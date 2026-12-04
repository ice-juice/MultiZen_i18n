import type { JSX } from "react";
import { useTranslation } from "react-i18next";
import { formatUiError } from "../../i18n/errors";
import { networkButton } from "./ProxyEditor";
import type { XrayCapabilityState } from "./useXrayCapabilities";

export function XrayCapabilityNotice({ state }: { state: XrayCapabilityState }): JSX.Element {
  const { t } = useTranslation("proxy");
  if (state.loading) return <p role="status" className="text-xs text-slate-400">{t("xray.platformChecking")}</p>;
  if (state.error) return <div role="alert" className="space-y-2 text-xs text-red-400">
    <p>{formatUiError({ errorCode: "XRAY_CAPABILITY_UNAVAILABLE" }, t)}</p>
    <button type="button" className={networkButton} onClick={state.reload}>{t("xray.retryPlatform")}</button>
  </div>;
  const value = state.capabilities;
  const platform = t(`xray.platformNames.${value?.platformKey}`, { defaultValue: value?.platformKey ?? "" });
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
