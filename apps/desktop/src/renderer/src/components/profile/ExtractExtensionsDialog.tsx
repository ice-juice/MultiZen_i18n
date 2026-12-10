import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import { Download, Library, Loader2, RefreshCw } from "lucide-react";
import type { ExtensionJob, ExtensionScanResult, InstalledExtensionCandidate } from "@multizen/types";
import { ExtensionDialog, ExtensionError, ExtensionLoading, ExtensionReason, newOperationId } from "./ExtensionManagerShared";

export function ExtractExtensionsDialog({ profileId, onClose, onJob }: {
  profileId: string; onClose: () => void; onJob: (job: ExtensionJob) => void;
}): JSX.Element {
  const { t } = useTranslation("extensions");
  const [scan, setScan] = useState<ExtensionScanResult | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [showUnavailable, setShowUnavailable] = useState(false);
  const [allowNewIdentity, setAllowNewIdentity] = useState(false);
  const [scanning, setScanning] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [submitted, setSubmitted] = useState(false);
  const mounted = useRef(true);
  const scanSequence = useRef(0);
  const operations = useRef<{ extract?: string; export?: string }>({});
  const refresh = useCallback(async (): Promise<void> => {
    const sequence = ++scanSequence.current; setScanning(true); setError(null);
    try {
      const result = await window.multizen.extensions.scanInstalled(profileId);
      if (!mounted.current || sequence !== scanSequence.current) return;
      setScan(result); setSelected([]); setSubmitted(false); operations.current = {};
    } catch (cause) { if (mounted.current && sequence === scanSequence.current) setError(cause); }
    finally { if (mounted.current && sequence === scanSequence.current) setScanning(false); }
  }, [profileId]);
  useEffect(() => { mounted.current = true; void refresh(); return () => { mounted.current = false; ++scanSequence.current; }; }, [refresh]);
  const eligible = (item: InstalledExtensionCandidate): boolean => (item.extractable || (allowNewIdentity && item.reasonCode === "EXT_ID_UNPRESERVABLE"))
    && !(scan?.profileRunning && item.requiresStoppedProfile) && item.source !== "builtin";
  const visible = (scan?.items ?? []).filter(item => (showUnavailable || item.extractable || item.reasonCode === "EXT_ID_UNPRESERVABLE")
    && `${item.name} ${item.browserExtensionId ?? ""}`.toLowerCase().includes(search.trim().toLowerCase()));
  const chosen = (scan?.items ?? []).filter(item => selected.includes(item.itemId) && eligible(item));
  const selectionChanged = (items: string[]): void => { setSelected(items); operations.current = {}; setSubmitted(false); };
  async function perform(action: "extract" | "export"): Promise<void> {
    if (!scan || !chosen.length) return;
    setBusy(true); setError(null); operations.current[action] ??= newOperationId();
    try {
      const base = { operationId: operations.current[action]!, scanId: scan.scanId, itemIds: chosen.map(item => item.itemId), allowNewIdentity };
      const job = action === "extract" ? await window.multizen.extensions.extract({ ...base, pin: true })
        : await window.multizen.extensions.exportItems({ ...base, format: chosen.length === 1 ? (chosen[0]!.family === "firefox" ? "xpi" : "zip") : "mzext" });
      if (job) { onJob(job); if (mounted.current) setSubmitted(true); }
      else delete operations.current[action];
    } catch (cause) { if (mounted.current) setError(cause); }
    finally { if (mounted.current) setBusy(false); }
  }
  return <ExtensionDialog title={t("manager.extract")} onClose={onClose} width={800} footer={<>
    <span className="mr-auto text-slate-400">{t("manager.selected", { count: chosen.length })}</span>
    <button type="button" className="ext-button btn-ghost" onClick={onClose}>{t("manager.close")}</button>
    <button type="button" className="ext-button btn-secondary" disabled={busy || scanning || !chosen.length} onClick={() => void perform("export")}><Download size={13} />{t("manager.export")}</button>
    <button type="button" className="ext-button btn-brand" disabled={busy || scanning || !chosen.length} onClick={() => void perform("extract")}>{busy ? <Loader2 size={13} className="animate-spin" /> : <Library size={13} />}{t("manager.saveToLibrary")}</button>
  </>}>
    <p className="ext-notice">{t("manager.programOnly")}</p>
    {scan?.profileRunning && <p className="ext-notice ext-warning">{t("manager.sourceRunning")}</p>}
    <div className="ext-toolbar mt-3">
      <input className="ext-input" data-autofocus style={{ flex: "1 1 180px" }} value={search} onChange={event => setSearch(event.target.value)} aria-label={t("manager.searchInstalled")} placeholder={t("manager.searchInstalled")} />
      <button type="button" className="ext-button btn-ghost" disabled={busy || scanning} onClick={() => void refresh()}><RefreshCw size={13} />{t("manager.rescan")}</button>
    </div>
    <div className="ext-toolbar mt-2"><label className="ext-checkbox"><input type="checkbox" checked={showUnavailable} onChange={event => setShowUnavailable(event.target.checked)} />{t("manager.showUnavailable")}</label></div>
    <details className="ext-details"><summary>{t("manager.identityOptions")}</summary><label className="ext-checkbox"><input type="checkbox" disabled={busy} checked={allowNewIdentity} onChange={event => { setAllowNewIdentity(event.target.checked); selectionChanged([]); }} />{t("manager.allowNewIdentity")}</label><p className="ext-notice ext-warning">{t("manager.newIdentityWarning")}</p></details>
    <ExtensionError error={error} />
    {submitted && <p className="ext-notice" role="status">{t("manager.taskSubmitted")}</p>}
    {scanning ? <ExtensionLoading /> : visible.length === 0 ? <div className="ext-empty">{t("manager.noInstalled")}</div> : visible.map(item => <div key={item.itemId} className="ext-row">
      <label className="ext-checkbox" aria-label={t("manager.selectVersion", { name: item.name, version: item.version })}><input type="checkbox" disabled={busy || !eligible(item)} checked={selected.includes(item.itemId) && eligible(item)} onChange={event => selectionChanged(event.target.checked ? [...selected, item.itemId] : selected.filter(id => id !== item.itemId))} /></label>
      <div className="ext-row-main"><span className="ext-name">{item.name}</span>
        <div className="ext-meta"><span>{item.family === "firefox" ? "Firefox" : "Chromium"}</span><span>{item.version || t("manager.versionUnknown")}</span><span>{t(`manager.installedSource.${item.source}`)}</span><span>{item.enabled ? t("enabled") : t("manager.state.disabled")}</span></div>
        <span className="ext-meta ext-code">{item.browserExtensionId ?? t("manager.unknownIdentity")}</span>
        {item.identityMode !== "preserved" && <p className="ext-meta">{t(`manager.identity.${item.identityMode}`)}</p>}
        {scan?.profileRunning && item.requiresStoppedProfile && <p className="ext-meta text-amber-300">{t("manager.closeSourceFirst")}</p>}
        {item.reasonCode && <p className="ext-meta"><ExtensionReason code={item.reasonCode} /></p>}
        {item.nativeMessaging && <p className="ext-meta text-amber-300">{t("manager.nativeDependency")}</p>}
      </div>
    </div>)}
  </ExtensionDialog>;
}
