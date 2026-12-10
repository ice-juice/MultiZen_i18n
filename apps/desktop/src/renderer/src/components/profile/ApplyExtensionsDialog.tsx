import { useEffect, useRef, useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, Loader2 } from "lucide-react";
import type { ExtensionApplyAction, ExtensionApplyPreview, ExtensionApplyPreviewRow, ExtensionJob, ProfileSummary } from "@multizen/types";
import { Select } from "../atoms/Select";
import { ExtensionDialog, ExtensionError, ExtensionLoading, ExtensionReason, ExtensionStatus, newOperationId } from "./ExtensionManagerShared";

const rowKey = (row: ExtensionApplyPreviewRow): string => `${row.profileId}:${row.artifactId}`;
function actionsFor(row: ExtensionApplyPreviewRow): ExtensionApplyAction[] {
  if (row.allowedActions) return row.allowedActions;
  if (["ready", "pending-verification"].includes(row.status)) return ["add", "skip"];
  if (row.status === "conflict") return ["replace", "skip"];
  if (row.status === "already-installed" && row.existingEnabled === false) return ["enable", "skip"];
  return ["skip"];
}

export function ApplyExtensionsDialog({ artifactIds, defaultProfileId, onClose, onJob }: {
  artifactIds: string[]; defaultProfileId?: string; onClose: () => void; onJob: (job: ExtensionJob) => void;
}): JSX.Element {
  const { t } = useTranslation("extensions");
  const [profiles, setProfiles] = useState<ProfileSummary[] | null>(null);
  const [selected, setSelected] = useState<string[]>(defaultProfileId ? [defaultProfileId] : []);
  const [search, setSearch] = useState("");
  const [preview, setPreview] = useState<ExtensionApplyPreview | null>(null);
  const [decisions, setDecisions] = useState<Record<string, ExtensionApplyAction>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // Retain the ID after an uncertain transport result. A retry reads the same operation.
  const operation = useRef<string | undefined>(undefined);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    void window.multizen.profiles.list().then(value => { if (active.current) setProfiles(value); }).catch(cause => { if (active.current) setError(cause); });
    return () => { active.current = false; };
  }, []);
  const filtered = (profiles ?? []).filter(profile => `${profile.name} ${profile.profileNumber ?? ""}`.toLowerCase().includes(search.trim().toLowerCase()));
  const applyCount = preview?.rows.filter(row => decisions[rowKey(row)] && decisions[rowKey(row)] !== "skip").length ?? 0;
  async function inspect(): Promise<void> {
    setBusy(true); setError(null);
    try {
      const result = await window.multizen.extensions.previewApply(artifactIds, selected);
      if (!active.current) return;
      setPreview(result);
      setDecisions(Object.fromEntries(result.rows.map(row => [rowKey(row), ["ready", "pending-verification"].includes(row.status) && actionsFor(row).includes("add") ? "add" : "skip"])));
      operation.current = undefined;
    } catch (cause) { if (active.current) setError(cause); }
    finally { if (active.current) setBusy(false); }
  }
  async function apply(): Promise<void> {
    if (!preview || !applyCount || busy) return;
    setBusy(true); setError(null);
    operation.current ??= newOperationId();
    try {
      const job = await window.multizen.extensions.apply({ operationId: operation.current, previewId: preview.previewId,
        decisions: preview.rows.map(row => ({ profileId: row.profileId, artifactId: row.artifactId, action: decisions[rowKey(row)] ?? "skip" })) });
      onJob(job); onClose();
    } catch (cause) { if (active.current) setError(cause); }
    finally { if (active.current) setBusy(false); }
  }
  return <ExtensionDialog title={t("manager.applyTitle")} onClose={onClose} width={820} footer={<>
    <button type="button" className="ext-button btn-ghost" onClick={onClose}>{t("manager.close")}</button>
    {preview ? <>
      <button type="button" className="ext-button btn-ghost" disabled={busy} onClick={() => { setPreview(null); setError(null); operation.current = undefined; }}>{t("manager.changeTargets")}</button>
      <button type="button" className="ext-button btn-brand" disabled={busy || applyCount === 0} onClick={() => void apply()}>{busy && <Loader2 size={13} className="animate-spin" />}{t("manager.applyCount", { count: applyCount })}</button>
    </> : <button type="button" className="ext-button btn-brand" disabled={busy || selected.length === 0} onClick={() => void inspect()}>{busy && <Loader2 size={13} className="animate-spin" />}{t("manager.preview")}</button>}
  </>}>
    <ExtensionError error={error} />
    {!preview ? <>
      <label className="ext-name" htmlFor="extension-target-search">{t("manager.chooseTargets")}</label>
      <input id="extension-target-search" className="ext-input mt-2" data-autofocus value={search} onChange={event => setSearch(event.target.value)} placeholder={t("manager.searchTargets")} />
      <div className="ext-meta">{t("manager.selectedTargets", { count: selected.length })}</div>
      {profiles === null ? <ExtensionLoading /> : filtered.length === 0 ? <div className="ext-empty">{t("noMatch")}</div> : <div className="ext-target-list">
        {filtered.map(profile => <label key={profile.id} className="ext-target ext-checkbox">
          <input type="checkbox" checked={selected.includes(profile.id)} onChange={event => setSelected(current => event.target.checked ? [...current, profile.id] : current.filter(id => id !== profile.id))} />
          <span><span className="ext-name">{profile.name}</span><span className="ext-meta">{profile.profileNumber ? `#${profile.profileNumber} · ` : ""}{profile.engine === "camoufox" ? "Firefox" : "Chromium"}</span></span>
        </label>)}
      </div>}
    </> : <>
      <p className="ext-notice">{t("manager.conflictDefault")}</p>
      {preview.rows.map(row => <div key={rowKey(row)} className={`ext-row ${row.status === "conflict" ? "ext-conflict" : ""}`}>
        <div className="ext-row-main">
          <span className="ext-name">{row.profileName}</span>
          <div className="ext-meta"><span>{row.artifactName}</span><span>{row.targetEngine === "camoufox" ? "Firefox" : "Chromium"}</span></div>
          <div className="ext-meta"><span>{row.currentVersion ?? t("manager.notInstalled")}</span><ArrowRight size={12} /><span>{row.requestedVersion}</span></div>
          <div className="ext-meta"><span>{t(`manager.previewStatus.${row.status}`)}</span><ExtensionReason code={row.reasonCode} /></div>
          {row.running && <div className="ext-meta"><ExtensionStatus state="pending-restart" /></div>}
        </div>
        <div className="ext-actions" style={{ minWidth: 145 }}><Select aria-label={t("manager.actionFor", { profile: row.profileName, extension: row.artifactName })} value={decisions[rowKey(row)] ?? "skip"} disabled={busy || actionsFor(row).length === 1 || !!operation.current} options={actionsFor(row).map(action => ({ value: action, label: t(`manager.action.${action}`) }))} onValueChange={value => setDecisions(current => ({ ...current, [rowKey(row)]: value as ExtensionApplyAction }))} /></div>
      </div>)}
      {preview.rows.length === 0 && <div className="ext-empty">{t("manager.noApplicable")}</div>}
    </>}
  </ExtensionDialog>;
}
