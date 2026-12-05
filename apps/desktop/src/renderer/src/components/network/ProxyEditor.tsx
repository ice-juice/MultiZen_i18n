import { Select } from "../atoms/Select";
import { useRef, useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import type { CatalogProxyInput, CatalogProxySummary } from "@multizen/types";
import { HelpTip } from "../atoms/HelpTip";
import { Modal } from "../atoms/Modal";
import { formatUiError } from "../../i18n/errors";
import { NetworkDiagnostics } from "./NetworkDiagnostics";
import type { ProxyGeoResult } from "../../types";

export const networkInput = "w-full rounded-lg border border-white/10 bg-slate-900 px-3 py-2 text-sm text-slate-200";
export const networkButton = "rounded-lg bg-white/5 px-3 py-2 text-xs text-slate-300 hover:bg-white/10 disabled:opacity-40";

export function ProxyEditor({ proxy, onClose, onSaved }: { proxy?: CatalogProxySummary; onClose(): void; onSaved(proxy: CatalogProxySummary): void }): JSX.Element {
  const { t } = useTranslation("proxy");
  const [form, setForm] = useState<CatalogProxyInput>(() => ({ name: proxy?.name ?? "", type: proxy?.type ?? "socks5", host: proxy?.host ?? "", port: proxy?.port ?? 1080, username: "", password: "" }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [geo, setGeo] = useState<ProxyGeoResult | null>(null);
  const revision = useRef(0);
  function patch(update: Partial<CatalogProxyInput>): void { revision.current++; setForm(current => ({ ...current, ...update })); setGeo(null); setError(null); }
  async function run(test: boolean): Promise<void> {
    const request = ++revision.current; setBusy(true); setError(null); setGeo(null);
    try {
      if (test) {
        const result = await window.multizen.network.testEndpoint(form, proxy?.id);
        if (request === revision.current) setGeo(result.geo);
      } else {
        const saved = proxy ? await window.multizen.network.update(proxy.id, proxy.revision, form) : await window.multizen.network.create(form);
        onSaved(saved);
      }
    } catch (reason) { if (request === revision.current) setError(reason); }
    finally { if (request === revision.current) setBusy(false); }
  }
  return <Modal open onClose={() => { if (!busy) onClose(); }} title={<span className="inline-flex items-center gap-1.5">{t(proxy ? "manager.edit" : "manager.new")}<HelpTip label={t("manager.title")}>{t("manager.protocolHint")} {t("manager.changesNext")}</HelpTip></span>} width={580}>
    <form className="space-y-4 p-5" onSubmit={event => { event.preventDefault(); void run(false); }}>
      <fieldset disabled={busy} className="space-y-3">
        <label className="block text-xs text-slate-400">{t("manager.name")}<input required maxLength={120} className={networkInput} value={form.name} onChange={e => patch({ name: e.target.value })} /></label>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs text-slate-400">{t("field.type")}<Select aria-label={t("field.type")} className={networkInput} value={form.type} onValueChange={selectedValue => patch({ type: selectedValue as CatalogProxyInput["type"] })}><option value="http">HTTP</option><option value="https">HTTPS</option><option value="socks5">SOCKS5</option></Select></label>
          <label className="text-xs text-slate-400">{t("field.port")}<input required type="number" min={1} max={65535} className={networkInput} value={form.port || ""} onChange={e => patch({ port: Number(e.target.value) })} /></label>
        </div>
        <label className="block text-xs text-slate-400">{t("field.host")}<input required autoComplete="off" spellCheck={false} className={networkInput} value={form.host} onChange={e => patch({ host: e.target.value })} /></label>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs text-slate-400">{t("field.username")}<input autoComplete="off" disabled={form.clearAuth} className={networkInput} value={form.username ?? ""} onChange={e => patch({ username: e.target.value })} /></label>
          <label className="text-xs text-slate-400">{t("field.password")}<input type="password" autoComplete="new-password" disabled={form.clearAuth} className={networkInput} value={form.password ?? ""} onChange={e => patch({ password: e.target.value })} /></label>
        </div>
        {proxy?.hasAuth && <><p className="text-xs text-slate-500">{t("manager.secretKeep")}</p><label className="flex gap-2 text-xs text-slate-300"><input type="checkbox" checked={!!form.clearAuth} onChange={e => patch({ clearAuth: e.target.checked, username: "", password: "" })} />{t("manager.clearAuth")}</label></>}
        <div className="flex gap-2"><button type="submit" className={`${networkButton} bg-purple-500/20 text-purple-200`}>{t("manager.save")}</button><button type="button" className={networkButton} onClick={() => void run(true)}>{t("manager.test")}</button><button type="button" className={networkButton} onClick={onClose}>{t("manager.cancel")}</button></div>
      </fieldset>
      <div aria-live="polite">{busy && <p className="text-xs text-slate-400">{t("manager.busy")}</p>}{!!error && <p role="alert" className="text-sm text-red-400">{formatUiError(error, t)}</p>}{geo && <p className="text-sm text-emerald-400">{geo.ip} · {geo.countryName} · {t("manager.ms", { value: geo.latencyMs ?? 0 })}</p>}</div>
      <NetworkDiagnostics disabled={busy || !form.host || !form.port} request={{ scope: "endpoint", input: form, proxyId: proxy?.id, target: "connectivity" }} />
    </form>
  </Modal>;
}
