import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Download } from "lucide-react";
import type { DiagnosticRequest, DiagnosticTarget, NetworkDiagnosticReport } from "@multizen/types";
import { Select } from "../atoms/Select";
import { IconButton } from "../atoms/IconButton";
import { HelpTip } from "../atoms/HelpTip";
import { formatUiError } from "../../i18n/errors";

export function NetworkDiagnostics({ request, disabled = false }: { request: DiagnosticRequest; disabled?: boolean }) {
  const { t, i18n } = useTranslation("proxy");
  const [target, setTarget] = useState<DiagnosticTarget>("connectivity");
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false), [report, setReport] = useState<NetworkDiagnosticReport>(), [error, setError] = useState<unknown>();
  const generation = useRef(0), locked = useRef(false);
  const identity = JSON.stringify(request);
  useEffect(() => {
    const invalidate = () => { generation.current++; setReport(undefined); setError(undefined); };
    invalidate(); const off = window.multizen.network.onChanged(invalidate);
    return () => { generation.current++; off(); };
  }, [identity, target]);
  async function run() {
    if (locked.current || disabled) return;
    locked.current = true; const current = generation.current;
    setBusy(true); setReport(undefined); setError(undefined);
    try { const result = await window.multizen.network.diagnose({ ...request, target }); if (current === generation.current) setReport(result); }
    catch (reason) { if (current === generation.current) setError(reason); }
    finally { locked.current = false; setBusy(false); }
  }
  function download() {
    if (!report) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
    const anchor = document.createElement("a"); anchor.href = url; anchor.download = `network-diagnostic-${report.startedAt.replace(/[:.]/g, "-")}.json`; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <details className="rounded-lg border border-white/10 px-3 py-2 text-xs text-slate-300" data-network-diagnostics onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer select-none py-1 focus-visible:outline-purple-400">{t("diagnostics.title")} · {t(`diagnostics.scopes.${request.scope}`)}</summary>
    {expanded && <div className="mt-3 space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="min-w-0 flex-1 space-y-1"><span>{t("diagnostics.target")}</span><Select className="w-full" aria-label={t("diagnostics.target")} value={target} disabled={busy} onValueChange={value => setTarget(value as DiagnosticTarget)}>
          {(["connectivity", "ping0", "ping0Probe", "browserleaks"] as const).map(value => <option key={value} value={value}>{t(`diagnostics.targets.${value}`)}</option>)}
        </Select></label>
        <button type="button" disabled={disabled || busy} className="rounded-lg bg-white/5 px-3 py-2 text-xs hover:bg-white/10 disabled:opacity-40" onClick={() => void run()}>{t(busy ? "diagnostics.running" : "diagnostics.run")}</button>
        <HelpTip label={t("diagnostics.about")}>{t("diagnostics.boundary")}</HelpTip>
      </div>
      <div aria-live="polite">{!!error && <p role="alert" className="text-red-300">{formatUiError(error, t)}</p>}
        {report && <>
          <div className="flex items-center justify-between gap-2"><p className={report.status === "passed" && !report.stale ? "text-emerald-300" : "text-amber-300"}>{t(report.stale ? "diagnostics.stale" : `diagnostics.result.${report.status}`)} · {report.durationMs} ms</p><IconButton label={t("diagnostics.export")} onClick={download}><Download size={15} aria-hidden="true" /></IconButton></div>
          <p className="mt-1 break-all text-slate-400">{report.targetHost} · {new Date(report.startedAt).toLocaleTimeString(i18n.resolvedLanguage)}</p>
          <ol className="mt-3 divide-y divide-white/5">{report.steps.map((step, index) => <li key={index} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2"><span>{t(`diagnostics.phases.${step.phase}`)}</span><span className={step.status === "failed" ? "text-red-300" : "text-slate-400"}>{t(`diagnostics.status.${step.status}`)} · {step.durationMs} ms{step.code ? ` · ${t(`diagnostics.codes.${step.code}`)}` : ""}{step.phase === "http" && report.httpStatus ? ` · HTTP ${report.httpStatus}` : ""}</span></li>)}</ol>
          <p className="mt-2 text-slate-400">{t(report.dns === "proxy" ? "diagnostics.remoteDns" : "diagnostics.systemDns")}</p>
          <p className="mt-1 text-slate-500">{t("diagnostics.notLeakTest")}</p>
        </>}
      </div>
    </div>}
  </details>;
}
