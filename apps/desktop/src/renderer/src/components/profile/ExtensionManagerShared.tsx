import { useCallback, useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, Check, Loader2, RefreshCw } from "lucide-react";
import type { ExtensionJob, ExtensionRuntimeState } from "@multizen/types";
import { Modal } from "../atoms/Modal";
import { formatUiError } from "../../i18n/errors";
import "./ExtensionManager.css";

export const newOperationId = (): string => crypto.randomUUID();
export const isActiveJob = (job: ExtensionJob): boolean => job.state === "queued" || job.state === "running";

export function ExtensionDialog({ title, children, footer, onClose, width = 780 }: {
  title: string; children: ReactNode; footer?: ReactNode; onClose: () => void; width?: number;
}): JSX.Element {
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const panel = body.current?.closest<HTMLElement>('[role="dialog"]');
    if (!panel) return;
    panel.setAttribute("aria-label", title);
    const trap = (event: KeyboardEvent): void => {
      if (event.key !== "Tab" || !panel.contains(event.target as Node) || document.querySelector("[data-select-popup], [data-help-popover]")) return;
      const focusable = [...panel.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex="0"]')]
        .filter(element => element.tabIndex >= 0 && !element.closest("[hidden]") && element.getAttribute("aria-hidden") !== "true");
      const first = focusable[0], last = focusable.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    panel.addEventListener("keydown", trap);
    return () => panel.removeEventListener("keydown", trap);
  }, [title]);
  return <Modal open onClose={onClose} title={title} width={width} panelClassName="extension-dialog" footer={footer && <div className="extension-manager ext-footer">{footer}</div>}>
    <div ref={body} className="extension-manager ext-dialog-content">{children}</div>
  </Modal>;
}

export function ExtensionError({ error }: { error: unknown }): JSX.Element | null {
  const { t } = useTranslation("extensions");
  return error == null ? null : <div className="ext-error" role="alert">{formatUiError(error, t)}</div>;
}

export function ExtensionReason({ code }: { code?: string }): JSX.Element | null {
  const { t } = useTranslation("extensions");
  return code ? <span>{formatUiError({ errorCode: code }, t)}</span> : null;
}

export function ExtensionStatus({ state }: { state: ExtensionRuntimeState | string }): JSX.Element {
  const { t } = useTranslation("extensions");
  return <span className="ext-status" data-state={state}>
    {state === "loaded" || state === "completed" ? <Check size={12} /> : state === "failed" ? <AlertCircle size={12} /> : null}
    {t(`manager.state.${state}`, { defaultValue: t("manager.state.unverified") })}
  </span>;
}

export function useExtensionJobs(profileId?: string, onSettled?: () => void): {
  jobs: ExtensionJob[]; error: unknown; record: (job: ExtensionJob | null) => void; refresh: () => Promise<void>;
} {
  const [jobs, setJobs] = useState<ExtensionJob[]>([]);
  const [error, setError] = useState<unknown>(null);
  const refreshSequence = useRef(0);
  const settled = useRef(onSettled); settled.current = onSettled;
  const mounted = useRef(true);
  const record = useCallback((job: ExtensionJob | null): void => {
    if (!job || !mounted.current) return;
    if (profileId && !job.items.some(item => item.profileId === profileId) && job.kind === "apply") return;
    setJobs(previous => {
      const existing = previous.find(item => item.jobId === job.jobId);
      if (existing && (existing.updatedAt > job.updatedAt || (existing.updatedAt === job.updatedAt && !isActiveJob(existing) && isActiveJob(job)))) return previous;
      return [job, ...previous.filter(item => item.jobId !== job.jobId)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 25);
    });
    if (!isActiveJob(job)) settled.current?.();
  }, [profileId]);
  const refresh = useCallback(async (): Promise<void> => {
    const sequence = ++refreshSequence.current;
    try {
      const entries = await window.multizen.extensions.listJobs(profileId ? { profileId } : undefined);
      if (mounted.current && sequence === refreshSequence.current) {
        setJobs(previous => {
          const merged = new Map(entries.map(item => [item.jobId, item]));
          for (const item of previous) { const newer = merged.get(item.jobId); if (!newer || item.updatedAt > newer.updatedAt || (item.updatedAt === newer.updatedAt && !isActiveJob(item) && isActiveJob(newer))) merged.set(item.jobId, item); }
          return [...merged.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 25);
        }); setError(null);
      }
    } catch (cause) { if (mounted.current && sequence === refreshSequence.current) setError(cause); }
  }, [profileId]);
  useEffect(() => {
    mounted.current = true;
    setJobs([]);
    void refresh();
    const off = window.multizen.extensions.onJobChanged(record);
    return () => { mounted.current = false; ++refreshSequence.current; off(); };
  }, [record, refresh]);
  const activeIds = jobs.filter(isActiveJob).map(job => job.jobId).join("\0");
  useEffect(() => {
    if (!activeIds) return;
    const timer = window.setInterval(() => {
      void Promise.allSettled(activeIds.split("\0").map(id => window.multizen.extensions.jobStatus(id).then(record)));
    }, 1600);
    return () => window.clearInterval(timer);
  }, [activeIds, record]);
  return { jobs, error, record, refresh };
}

export function ExtensionJobs({ jobs, record, error, refresh, onApply }: ReturnType<typeof useExtensionJobs> & { onApply?: (artifactIds: string[]) => void }): JSX.Element {
  const { t } = useTranslation("extensions");
  const [actionError, setActionError] = useState<unknown>(null);
  const [cancelling, setCancelling] = useState<string>();
  return <div className="extension-manager">
    <div className="ext-toolbar"><span className="ext-name">{t("manager.jobs")}</span><button type="button" className="ext-button ext-button-small btn-ghost" onClick={() => void refresh()} aria-label={t("manager.refresh")}><RefreshCw size={13} /></button></div>
    <ExtensionError error={actionError ?? error} />
    {!jobs.length && <div className="ext-empty">{t("manager.noJobs")}</div>}
    {jobs.slice(0, 12).map(job => {
      const done = job.items.filter(item => item.state !== "queued" && item.state !== "running").length;
      return <div key={job.jobId} className="ext-job">
        <div className="ext-toolbar"><span className="ext-name">{t(`manager.jobKind.${job.kind}`)}</span><ExtensionStatus state={job.state} />
          {isActiveJob(job) && <button type="button" className="ext-button ext-button-small btn-ghost" disabled={job.cancelRequested || cancelling === job.jobId} onClick={async () => {
            setCancelling(job.jobId); setActionError(null);
            try { record(await window.multizen.extensions.cancelJob(job.jobId)); } catch (cause) { setActionError(cause); } finally { setCancelling(undefined); }
          }}>{job.cancelRequested ? t("manager.cancelling") : t("manager.cancelTask")}</button>}
        </div>
        {isActiveJob(job) && <progress className="ext-progress" max={Math.max(job.items.length, 1)} value={done} aria-label={t("manager.progress", { done, total: job.items.length })} />}
        <ul className="ext-job-items" aria-live={isActiveJob(job) ? "polite" : "off"}>{job.items.map(item => <li key={item.itemId}>
          <span>{item.name ?? t(`manager.jobKind.${job.kind}`)}</span><ExtensionStatus state={job.kind !== "apply" && item.state === "pending" ? "completed" : item.state} /><ExtensionReason code={item.reasonCode} />
        </li>)}</ul>
        {job.reasonCode && <p className="ext-meta"><ExtensionReason code={job.reasonCode} /></p>}
        {job.outputPath && <p className="ext-meta"><span>{t("manager.output")}</span><span className="ext-code">{job.outputPath}</span></p>}
        <div className="ext-toolbar mt-2">
          {job.outputPath && job.state === "completed" && <button type="button" className="ext-button ext-button-small btn-ghost" onClick={async () => { try { await window.multizen.extensions.revealOutput(job.jobId); } catch (cause) { setActionError(cause); } }}>{t("manager.revealOutput")}</button>}
          {onApply && job.state === "completed" && job.artifactIds.length > 0 && job.kind !== "apply" && <button type="button" className="ext-button ext-button-small btn-secondary" onClick={() => onApply(job.artifactIds)}>{t("manager.applyResult")}</button>}
        </div>
      </div>;
    })}
  </div>;
}

export function ExtensionLoading(): JSX.Element {
  const { t } = useTranslation("extensions");
  return <div className="ext-empty" role="status"><Loader2 size={15} className="inline animate-spin mr-2" />{t("loading")}</div>;
}
