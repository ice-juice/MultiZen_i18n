import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import { Download, FolderOpen, Library, Loader2, Plus, RefreshCw, Upload } from "lucide-react";
import type { BrowserEngine, ExtensionFamily, ExtensionJob, ExtensionLibraryEntry } from "@multizen/types";
import { extensionFamilyForEngine } from "@multizen/types";
import { Select } from "../atoms/Select";
import { ApplyExtensionsDialog } from "./ApplyExtensionsDialog";
import { ExtensionDialog, ExtensionError, ExtensionLoading, ExtensionReason, newOperationId } from "./ExtensionManagerShared";

const PAGE_SIZE = 100;
const identity = (entry: ExtensionLibraryEntry): string => `${entry.family}:${entry.browserExtensionId ?? entry.sourceBrowserExtensionId ?? entry.name}`;

export function ExtensionLibraryDialog({ engine, profileId, onClose, onJob, onStage }: {
  engine: BrowserEngine; profileId?: string; onClose: () => void; onJob: (job: ExtensionJob) => void; onStage?: (artifactIds: string[]) => Promise<void>;
}): JSX.Element {
  const { t } = useTranslation("extensions");
  const [family, setFamily] = useState<ExtensionFamily | "all">(extensionFamilyForEngine(engine));
  const [search, setSearch] = useState("");
  const [items, setItems] = useState<ExtensionLibraryEntry[] | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [allowNewIdentity, setAllowNewIdentity] = useState(false);
  const [applyOpen, setApplyOpen] = useState(false);
  const [notice, setNotice] = useState<{ key: "manager.imported" | "manager.unpinned"; count: number } | null>(null);
  const known = useRef(new Map<string, ExtensionLibraryEntry>());
  const request = useRef(0);
  const mounted = useRef(true);
  const load = useCallback(async (offset = 0): Promise<void> => {
    const sequence = ++request.current;
    try {
      const values = await window.multizen.extensions.libraryList({ family: family === "all" ? undefined : family, search: search.trim() || undefined, offset, limit: PAGE_SIZE });
      if (!mounted.current || sequence !== request.current) return;
      for (const value of values) known.current.set(value.artifactId, value);
      setItems(previous => offset ? [...(previous ?? []), ...values] : values);
      setMore(values.length === PAGE_SIZE); setError(null);
    } catch (cause) { if (mounted.current && sequence === request.current) { setError(cause); setItems(previous => previous ?? []); } }
  }, [family, search]);
  useEffect(() => {
    mounted.current = true;
    const timer = window.setTimeout(() => void load(), 150);
    return () => { mounted.current = false; ++request.current; window.clearTimeout(timer); };
  }, [load]);
  const chosen = selected.map(id => known.current.get(id)).filter((entry): entry is ExtensionLibraryEntry => !!entry);
  const canStage = chosen.length > 0 && chosen.every(entry => entry.family === extensionFamilyForEngine(engine));
  const groups = new Map<string, ExtensionLibraryEntry[]>();
  for (const item of items ?? []) { const key = identity(item); groups.set(key, [...(groups.get(key) ?? []), item]); }
  async function importItems(folder: boolean): Promise<void> {
    setBusy(true); setError(null); setNotice(null);
    try {
      const options = { family: family === "all" ? undefined : family, allowNewIdentity };
      const added = await (folder ? window.multizen.extensions.importFolder(options) : window.multizen.extensions.importFile(options));
      if (!mounted.current) return;
      if (added.length) { setNotice({ key: "manager.imported", count: added.length }); await load(); }
    } catch (cause) { if (mounted.current) setError(cause); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function exportItems(): Promise<void> {
    if (!chosen.length) return;
    setBusy(true); setError(null);
    try {
      const job = await window.multizen.extensions.exportItems({ operationId: newOperationId(), artifactIds: selected,
        format: chosen.length === 1 ? (chosen[0]!.family === "firefox" ? "xpi" : "zip") : "mzext" });
      if (job) onJob(job);
    } catch (cause) { if (mounted.current) setError(cause); }
    finally { if (mounted.current) setBusy(false); }
  }
  return <>
    <ExtensionDialog title={t("manager.library")} onClose={onClose} width={820} footer={<>
      <span className="mr-auto text-slate-400">{t("manager.selected", { count: selected.length })}</span>
      <button type="button" className="ext-button btn-ghost" onClick={onClose}>{t("manager.close")}</button>
      <button type="button" className="ext-button btn-secondary" disabled={busy || !chosen.length} onClick={() => void exportItems()}><Download size={13} />{chosen.length > 1 ? t("manager.exportBundle") : t("manager.export")}</button>
      {onStage ? <button type="button" className="ext-button btn-brand" disabled={busy || !canStage} onClick={async () => {
        setBusy(true); setError(null); try { await onStage(selected); onClose(); } catch (cause) { setError(cause); } finally { setBusy(false); }
      }}>{busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}{t("manager.addToDraft")}</button>
        : <button type="button" className="ext-button btn-brand" disabled={busy || !chosen.length} onClick={() => setApplyOpen(true)}><Plus size={13} />{t("manager.applyToProfiles")}</button>}
    </>}>
      <div className="ext-search-row">
        <input className="ext-input" data-autofocus value={search} onChange={event => setSearch(event.target.value)} aria-label={t("manager.searchLibrary")} placeholder={t("manager.searchLibrary")} />
        <Select aria-label={t("manager.family")} value={family} onValueChange={value => setFamily(value as ExtensionFamily | "all")} options={[{ value: "all", label: t("manager.allFamilies") }, { value: "chromium", label: "Chromium" }, { value: "firefox", label: "Firefox" }]} />
      </div>
      <div className="ext-toolbar mt-3">
        <button type="button" className="ext-button btn-ghost" disabled={busy} onClick={() => void importItems(false)}><Upload size={13} />{t("manager.importFile")}</button>
        <button type="button" className="ext-button btn-ghost" disabled={busy || family === "firefox"} onClick={() => void importItems(true)}><FolderOpen size={13} />{t("manager.importFolder")}</button>
        <button type="button" className="ext-button btn-ghost" onClick={() => void load()} disabled={busy} aria-label={t("manager.refresh")}><RefreshCw size={13} /></button>
      </div>
      <details className="ext-details"><summary>{t("manager.importOptions")}</summary><label className="ext-checkbox"><input type="checkbox" checked={allowNewIdentity} onChange={event => setAllowNewIdentity(event.target.checked)} disabled={busy} />{t("manager.allowNewIdentity")}</label><p className="ext-notice ext-warning">{t("manager.newIdentityWarning")}</p></details>
      <ExtensionError error={error} />
      {notice && <p role="status" className="ext-notice">{t(notice.key, { count: notice.count })}</p>}
      {onStage && chosen.some(entry => entry.family !== extensionFamilyForEngine(engine)) && <p className="ext-notice ext-warning">{t("manager.draftFamilyMismatch")}</p>}
      {items === null ? <ExtensionLoading /> : items.length === 0 ? <div className="ext-empty"><Library size={22} className="mx-auto mb-2" />{search ? t("noMatch") : t("manager.emptyLibrary")}</div> : [...groups].map(([key, entries]) => <section key={key} className="ext-section" aria-label={entries[0]!.name}>
        <span className="ext-name">{entries[0]!.name}</span><span className="ext-meta">{entries[0]!.family === "firefox" ? "Firefox" : "Chromium"} · <span className="ext-code">{entries[0]!.browserExtensionId ?? entries[0]!.sourceBrowserExtensionId ?? t("manager.unknownIdentity")}</span></span>
        {entries.map(entry => <div key={entry.artifactId} className="ext-row">
          <label className="ext-checkbox" aria-label={t("manager.selectVersion", { name: entry.name, version: entry.version })}><input type="checkbox" checked={selected.includes(entry.artifactId)} disabled={entry.integrity === "invalid" || entry.integrity === "missing"} onChange={event => setSelected(previous => event.target.checked
            ? [...previous.filter(id => !known.current.get(id) || identity(known.current.get(id)!) !== key), entry.artifactId] : previous.filter(id => id !== entry.artifactId))} /></label>
          <div className="ext-row-main">
            <span className="ext-name">{entry.version || t("manager.versionUnknown")}</span>
            <div className="ext-meta"><span>{t("manager.usedBy", { count: entry.referenceCount })}</span><span>{entry.pinnedInLibrary ? t("manager.savedInLibrary") : t("manager.usedEntry")}</span><span>{t(`manager.integrity.${entry.integrity ?? "unverified"}`)}</span></div>
            {entry.identityMode !== "preserved" && <div className="ext-meta">{t(`manager.identity.${entry.identityMode}`)}</div>}
            {entry.requirements.nativeMessaging && <div className="ext-meta text-amber-300">{t("manager.nativeDependency")}</div>}
            {entry.reasonCode && <p className="ext-meta"><ExtensionReason code={entry.reasonCode} /></p>}
            <details className="ext-details"><summary>{t("manager.details")}</summary><dl>
              <dt>{t("manager.source")}</dt><dd>{t(`manager.origin.${entry.source.kind}`)}</dd>
              <dt>{t("manager.signature")}</dt><dd>{t(`manager.signatureState.${entry.signature}`)}</dd>
              <dt>{t("manager.checksum")}</dt><dd className="ext-code">{entry.digest}</dd>
              <dt>{t("manager.requiresVersion")}</dt><dd>{[entry.requirements.minEngineVersion, entry.requirements.maxEngineVersion].filter(Boolean).join(" – ") || t("manager.notDeclared")}</dd>
            </dl></details>
          </div>
          {entry.pinnedInLibrary && <button type="button" className="ext-button ext-button-small btn-ghost" disabled={busy} onClick={async () => {
            setBusy(true); setError(null); try { await window.multizen.extensions.unpinLibraryEntry(entry.artifactId); setSelected(previous => previous.filter(id => id !== entry.artifactId)); setNotice({ key: "manager.unpinned", count: entry.referenceCount }); await load(); } catch (cause) { setError(cause); } finally { setBusy(false); }
          }}>{t("manager.unpin")}</button>}
        </div>)}
      </section>)}
      {more && <button type="button" className="ext-button btn-ghost mt-3" onClick={() => void load(items?.length ?? 0)}>{t("manager.loadMore")}</button>}
    </ExtensionDialog>
    {applyOpen && <ApplyExtensionsDialog artifactIds={selected} defaultProfileId={profileId} onClose={() => setApplyOpen(false)} onJob={job => { onJob(job); void load(); }} />}
  </>;
}
