import { useEffect, useRef, useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import type { ProfileSummary } from "@multizen/types";
import { formatUiError } from "../../i18n/errors";

/** Route labels never claim that the saved route is the currently running one. */
export function NetworkStatusBadge({ profile }: { profile: ProfileSummary }): JSX.Element {
  const { t } = useTranslation("proxy");
  const [busy, setBusy] = useState(false);
  const [label, setLabel] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const generation = useRef(0);
  const fingerprint = profile.networkState?.running?.fingerprint ?? profile.networkState?.saved?.fingerprint;
  useEffect(() => { generation.current++; setLabel(null); setError(null); return () => { generation.current++; }; }, [fingerprint]);
  const mode = profile.networkState?.running?.mode ?? profile.network?.mode;
  const name = mode === "xray" ? t("xray.useInstance") : mode === "chain" ? t("manager.chain") : mode === "app" ? t("manager.app") : mode === "profile" ? t("manager.single") : t("manager.direct");
  async function test(): Promise<void> {
    const captured = generation.current; setBusy(true); setLabel(null); setError(null);
    try {
      const result = profile.isRunning ? await window.multizen.network.testRunning(profile.id) : await window.multizen.network.testSaved(profile.id);
      if (captured === generation.current) {
        if ("stale" in result && result.stale) setError({ errorCode: "NETWORK_RESULT_STALE" });
        else setLabel(`${result.geo.ip} · ${result.geo.countryName}`);
      }
    } catch (e) { if (captured === generation.current) setError(e); } finally { setBusy(false); }
  }
  return <div className="min-w-0 text-xs" onClick={event => event.stopPropagation()}>
    <button type="button" disabled={busy} className="text-purple-300 hover:text-purple-200 text-left" onClick={() => void test()}>{busy ? t("manager.busy") : name}</button>
    {profile.networkState?.pending && <span className="block text-amber-300 text-[10px]">{t("manager.pending")}</span>}
    {label && <span className="block text-emerald-400 break-words">{label}</span>}
    {!!error && <span className="block text-red-400">{formatUiError(error, t)}</span>}
  </div>;
}
