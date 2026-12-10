import { useCallback, useEffect, useRef, useState, type Dispatch, type JSX, type SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import { Download, History, LayoutGrid, Library, Loader2, Plus, Trash2 } from "lucide-react";
import { extensionFamilyForEngine, type BrowserEngine, type ExtensionConfig, type ExtensionJob, type ExtensionRuntimeReport } from "@multizen/types";
import { HelpTip } from "../atoms/HelpTip";
import { ExtIcon } from "./ExtIcon";
import { ExtensionCatalog } from "./ExtensionCatalog";
import { ExtensionLibraryDialog } from "./ExtensionLibraryDialog";
import { ExtractExtensionsDialog } from "./ExtractExtensionsDialog";
import { ApplyExtensionsDialog } from "./ApplyExtensionsDialog";
import { ExtensionDialog, ExtensionError, ExtensionJobs, ExtensionLoading, ExtensionReason, ExtensionStatus, useExtensionJobs } from "./ExtensionManagerShared";

interface Props {
  profileId: string | null;
  engine?: BrowserEngine;
  isRunning?: boolean;
  configurationPending?: boolean;
  operationsLocked?: boolean;
  onBindingsChanged?: () => void;
  staged?: ExtensionConfig[];
  onStagedChange?: Dispatch<SetStateAction<ExtensionConfig[]>>;
  /** Owned by NewProfileSheet so its lease survives section switches. */
  onStageArtifacts?: (artifactIds: string[]) => Promise<void>;
}

export function ExtensionsSection({ profileId, engine = "cloakbrowser", isRunning = false, configurationPending = false, operationsLocked = false, onBindingsChanged, staged, onStagedChange, onStageArtifacts }: Props): JSX.Element {
  const { t } = useTranslation("extensions");
  const [items, setItems] = useState<ExtensionConfig[] | null>(profileId ? null : staged ?? []);
  const [runtime, setRuntime] = useState<ExtensionRuntimeReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [extractOpen, setExtractOpen] = useState(false);
  const [jobsOpen, setJobsOpen] = useState(false);
  const [showCatalog, setShowCatalog] = useState(false);
  const [url, setUrl] = useState("");
  const [catalogBusy, setCatalogBusy] = useState<string | null>(null);
  const [applyIds, setApplyIds] = useState<string[] | null>(null);
  const [removeCandidate, setRemoveCandidate] = useState<ExtensionConfig | null>(null);
  const mounted = useRef(true), request = useRef(0);
  const runtimeReceivedAt = useRef("");
  useEffect(() => { runtimeReceivedAt.current = ""; setRuntime(null); setItems(profileId ? null : staged ?? []); }, [profileId]);
  const acceptRuntime = useCallback((report: ExtensionRuntimeReport): void => {
    if (report.profileId !== profileId || report.checkedAt < runtimeReceivedAt.current) return;
    runtimeReceivedAt.current = report.checkedAt;
    setRuntime(report);
  }, [profileId]);
  const refresh = useCallback(async (): Promise<void> => {
    if (!profileId) return;
    const sequence = ++request.current;
    const responses = await Promise.allSettled([window.multizen.extensions.list(profileId), window.multizen.extensions.runtimeStatus(profileId)]);
    if (!mounted.current || sequence !== request.current) return;
    const [list, status] = responses;
    if (list.status === "fulfilled") setItems(list.value); else { setError(list.reason); setItems(previous => previous ?? []); }
    if (status.status === "fulfilled") acceptRuntime(status.value); else setError(status.reason);
  }, [profileId, acceptRuntime]);
  const jobs = useExtensionJobs(profileId ?? undefined, () => { void refresh(); });
  const recordJob = (job: ExtensionJob): void => { jobs.record(job); setJobsOpen(true); void refresh(); };
  useEffect(() => { if (!profileId) setItems(staged ?? []); }, [profileId, staged]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    const offInstalled = window.multizen.extensions.onInstalled(event => { if (event.profileId === profileId) { void refresh(); if (!event.ok) setError(event); } });
    const offRunning = window.multizen.profiles.onRunningChanged?.(event => { if (event.profileId === profileId) void refresh(); });
    const offRuntime = window.multizen.extensions.onRuntimeChanged(report => { if (report.profileId === profileId && mounted.current) acceptRuntime(report); });
    return () => { mounted.current = false; ++request.current; offInstalled(); offRunning?.(); offRuntime(); };
  }, [refresh, profileId, engine, isRunning, acceptRuntime]);
  async function mutate(action: () => Promise<ExtensionConfig[]>): Promise<void> {
    setBusy(true); setError(null);
    try { const next = await action(); if (mounted.current) { setItems(next); await refresh(); onBindingsChanged?.(); } }
    catch (cause) { if (mounted.current) setError(cause); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function fromStore(value: string): Promise<void> {
    setBusy(true); setError(null); setCatalogBusy(value);
    try {
      const entry = await window.multizen.extensions.prepareFromWebStore(value);
      if (!entry.artifactId) throw { errorCode: "EXT_ARTIFACT_INVALID" };
      if (profileId) setApplyIds([entry.artifactId]);
      else if (onStageArtifacts) await onStageArtifacts([entry.artifactId]);
      setUrl("");
    } catch (cause) { if (mounted.current) setError(cause); }
    finally { if (mounted.current) { setBusy(false); setCatalogBusy(null); } }
  }
  const controlsDisabled = busy || operationsLocked;
  const addingDisabled = controlsDisabled || configurationPending;
  const list = profileId ? items : staged ?? [];
  const remove = (entry: ExtensionConfig): void => {
    if (!profileId) { onStagedChange?.(current => current.filter(item => (item.bindingId ?? item.id) !== (entry.bindingId ?? entry.id))); return; }
    void mutate(() => window.multizen.extensions.remove(profileId, entry.bindingId ?? entry.id));
  };
  return <div className="extension-manager">
    <div className="ext-toolbar">
      <button type="button" className="ext-button btn-secondary" disabled={addingDisabled} onClick={() => setLibraryOpen(true)}><Library size={14} />{t("manager.library")}</button>
      {profileId && <button type="button" className="ext-button btn-ghost" disabled={addingDisabled} onClick={() => setExtractOpen(true)}><Download size={14} />{t("manager.extract")}</button>}
      <button type="button" className="ext-button btn-ghost" aria-expanded={jobsOpen} onClick={() => setJobsOpen(current => !current)}><History size={14} />{t("manager.jobs")}{jobs.jobs.some(job => job.state === "running" || job.state === "queued") && <span className="w-1.5 h-1.5 rounded-full bg-purple-400" />}</button>
      <HelpTip label={t("manager.programOnly")}>{t("stagingHelp")}</HelpTip>
    </div>
    {configurationPending && <p className="ext-notice ext-warning">{t("manager.engineChangePending")}</p>}
    <ExtensionError error={error} />
    {list === null ? <ExtensionLoading /> : list.length === 0 ? <div className="ext-empty">{t("manager.noBindings")}</div> : <div className="mt-2">{list.map(entry => {
      const observed = runtime?.engine === engine ? runtime.items.find(item => (entry.bindingId && item.bindingId === entry.bindingId) || (entry.artifactId && item.artifactId === entry.artifactId) || (!entry.artifactId && item.id === entry.id)) : undefined;
      const incompatible = (entry.family ?? "chromium") !== extensionFamilyForEngine(engine);
      const state = observed?.state ?? (!entry.enabled ? "disabled" : isRunning ? "unverified" : "pending");
      return <div className="ext-row" key={entry.bindingId ?? `${entry.family ?? "chromium"}:${entry.id}`}>
        <div className="pt-1"><ExtIcon id={entry.browserExtensionId ?? entry.id} ext={entry} profileId={profileId} size={18} /></div>
        <div className="ext-row-main"><span className="ext-name">{entry.name}</span><div className="ext-meta"><span>{entry.family === "firefox" ? "Firefox" : "Chromium"}</span><span>{entry.version}</span><ExtensionStatus state={state} /></div>
          {incompatible && <p className="ext-meta text-amber-300">{t("manager.draftFamilyMismatch")}</p>}
          {observed?.reasonCode && <p className="ext-meta"><ExtensionReason code={observed.reasonCode} /></p>}
          {observed?.actualVersion && observed.actualVersion !== entry.version && <p className="ext-meta text-amber-300">{t("manager.actualVersion", { version: observed.actualVersion })}</p>}
        </div>
        <div className="ext-actions"><label className="ext-checkbox"><input type="checkbox" checked={entry.enabled} disabled={controlsDisabled || (incompatible && !entry.enabled)} aria-label={t("manager.enableNamed", { name: entry.name })} onChange={event => {
          const enabled = event.target.checked;
          if (profileId) void mutate(() => window.multizen.extensions.toggle(profileId, entry.bindingId ?? entry.id, enabled));
          else onStagedChange?.(current => current.map(item => (item.bindingId ?? item.id) === (entry.bindingId ?? entry.id) ? { ...item, enabled } : item));
        }} />{t("enabled")}</label>
          <button type="button" className="ext-button ext-button-small btn-ghost" aria-label={t("manager.removeNamed", { name: entry.name })} disabled={controlsDisabled} onClick={() => profileId && entry.family === "firefox" ? setRemoveCandidate(entry) : remove(entry)}><Trash2 size={14} /></button>
        </div>
      </div>;
    })}</div>}
    {engine !== "camoufox" && <div className="ext-section">
      <div className="ext-toolbar"><input className="ext-input" style={{ flex: "1 1 170px" }} aria-label={t("placeholder")} placeholder={t("placeholder")} value={url} onChange={event => setUrl(event.target.value)} disabled={addingDisabled} />
        <button type="button" className="ext-button btn-secondary" disabled={addingDisabled || !url.trim()} onClick={() => void fromStore(url.trim())}>{busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}{t("add")}</button>
        <HelpTip label={t("manager.webStore")}>{t("storeHelp")}</HelpTip>
      </div>
      <button type="button" className="ext-button btn-ghost mt-2" aria-expanded={showCatalog} onClick={() => setShowCatalog(value => !value)}><LayoutGrid size={13} />{t(showCatalog ? "hideCatalog" : "browseCatalog")}</button>
      {showCatalog && <ExtensionCatalog installedIds={new Set((list ?? []).map(entry => entry.browserExtensionId ?? entry.id))} busyId={catalogBusy} onInstall={entry => { if (!addingDisabled) void fromStore(entry.id); }} />}
    </div>}
    {jobsOpen && <div className="ext-section"><ExtensionJobs {...jobs} onApply={ids => setApplyIds(ids)} /></div>}
    {libraryOpen && <ExtensionLibraryDialog engine={engine} profileId={profileId ?? undefined} onClose={() => setLibraryOpen(false)} onJob={recordJob} onStage={profileId ? undefined : onStageArtifacts} />}
    {extractOpen && profileId && <ExtractExtensionsDialog profileId={profileId} onClose={() => setExtractOpen(false)} onJob={recordJob} />}
    {applyIds && <ApplyExtensionsDialog artifactIds={applyIds} defaultProfileId={profileId ?? undefined} onClose={() => setApplyIds(null)} onJob={recordJob} />}
    {removeCandidate && <ExtensionDialog title={t("manager.removeTitle", { name: removeCandidate.name })} onClose={() => setRemoveCandidate(null)} width={460} footer={<>
      <button type="button" className="ext-button btn-ghost" onClick={() => setRemoveCandidate(null)}>{t("manager.cancel")}</button>
      <button type="button" className="ext-button btn-secondary text-red-300" onClick={() => { remove(removeCandidate); setRemoveCandidate(null); }}>{t("remove")}</button>
    </>}><p className="ext-notice ext-warning">{t("manager.firefoxRemoveWarning")}</p></ExtensionDialog>}
  </div>;
}
