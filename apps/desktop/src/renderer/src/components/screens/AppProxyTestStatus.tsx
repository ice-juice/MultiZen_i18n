import type { JSX } from "react";
import { useTranslation } from "react-i18next";
import type { AppProxyTestResult } from "../../../../shared/appNetwork";

export function AppProxyTestStatus({ result }: { result: AppProxyTestResult }): JSX.Element {
  const { t } = useTranslation("settings");
  const key = result.outcome === "ok" ? "network.connected"
    : result.outcome === "release-unavailable" ? "network.releaseUnavailable"
    : result.outcome === "rate-limited" ? "network.rateLimited"
    : result.outcome === "access-denied" ? "network.accessDenied"
    : result.outcome === "proxy-auth-required" ? "network.proxyAuthRequired"
    : "network.httpError";
  return <p role="status" className={`text-xs ${result.outcome === "ok" ? "text-emerald-400" : "text-amber-300"}`}>
    {t(key, { ms: result.latencyMs, status: result.httpStatus })}
  </p>;
}
