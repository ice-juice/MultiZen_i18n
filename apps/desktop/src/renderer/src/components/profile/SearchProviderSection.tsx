import { Select } from "../atoms/Select";
import { useCallback, useEffect, useId, useRef, useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import { SEARCH_PROVIDERS, isSearchProviderId, type ProfileSearchStatus, type SearchProviderId } from "@multizen/types";
import { formatUiError } from "../../i18n/errors";

export function SearchProviderSelect({ value, onChange, disabled, allowUnmanaged = false }: {
  value: SearchProviderId | null | undefined;
  onChange: (value: SearchProviderId | null) => void;
  disabled?: boolean;
  allowUnmanaged?: boolean;
}): JSX.Element {
  const { t } = useTranslation("profiles");
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-[11px] font-medium text-slate-500">{t("search.label")}</label>
      <Select id={id} value={value === undefined ? "unknown" : value ?? "unmanaged"} disabled={disabled}
        className="w-full px-2.5 h-9 rounded-lg bg-[#1d1d25] text-[12px] text-slate-200 outline-none disabled:opacity-50"
        style={{ boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.08)" }}
        onValueChange={nextValue => {
          if (allowUnmanaged && nextValue === "unmanaged") onChange(null);
          else if (isSearchProviderId(nextValue)) onChange(nextValue);
        }}>
        {value === undefined && <option value="unknown" disabled>{t("search.choose")}</option>}
        {allowUnmanaged && <option value="unmanaged">{t("search.unmanaged")}</option>}
        {SEARCH_PROVIDERS.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
      </Select>
    </div>
  );
}

/** Owns only the search field, so stale metadata autosaves cannot re-enable management. */
export function SearchProviderSection({ profileId, isRunning = false, isLaunching = false, onSaved }: {
  profileId: string;
  isRunning?: boolean;
  isLaunching?: boolean;
  onSaved?: () => void;
}): JSX.Element {
  const { t } = useTranslation("profiles");
  const [status, setStatus] = useState<ProfileSearchStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [pendingChoice, setPendingChoice] = useState<SearchProviderId | null>();
  const [readError, setReadError] = useState<unknown>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  const sequence = useRef(0), mounted = useRef(false), writing = useRef(false), refreshPending = useRef(false);
  const onSavedRef = useRef(onSaved); onSavedRef.current = onSaved;

  const read = useCallback(async (): Promise<ProfileSearchStatus> => {
    if (!window.multizen?.profiles?.searchState) throw { errorCode: "SEARCH_STATE_UNAVAILABLE" };
    return window.multizen.profiles.searchState(profileId);
  }, [profileId]);

  const reload = useCallback(async () => {
    if (writing.current) { refreshPending.current = true; return; }
    const request = ++sequence.current;
    refreshPending.current = false;
    setLoading(true); setReadError(null);
    try {
      const next = await read();
      if (mounted.current && request === sequence.current) setStatus(next);
    } catch (cause) {
      if (mounted.current && request === sequence.current) { setStatus(null); setReadError(cause); }
    } finally {
      if (mounted.current && request === sequence.current) setLoading(false);
    }
  }, [read]);

  useEffect(() => {
    mounted.current = true;
    setStatus(null); setReadError(null); setSaveError(null);
    const offSearch = window.multizen?.profiles?.onSearchChanged?.(id => { if (id === profileId) void reload(); });
    const offRunning = window.multizen?.profiles?.onRunningChanged?.(change => { if (change.profileId === profileId) void reload(); });
    return () => { mounted.current = false; ++sequence.current; offSearch?.(); offRunning?.(); };
  }, [profileId, reload]);

  useEffect(() => { void reload(); }, [reload, isRunning, isLaunching]);

  async function change(value: SearchProviderId | null): Promise<void> {
    if (!status || loading || writing.current) return;
    if ((status.managed ? status.savedProvider : null) === value) return;
    writing.current = true; setBusy(true); setPendingChoice(value); setSaveError(null); setReadError(null);
    const request = ++sequence.current;
    let writeError: unknown = null;
    try {
      await window.multizen.profiles.update(profileId, { searchProvider: value });
      onSavedRef.current?.();
    } catch (cause) { writeError = cause; }
    try {
      // Also read after a lost save acknowledgement; never replay an uncertain write.
      const current = await read();
      if (mounted.current && request === sequence.current) setStatus(current);
    } catch (cause) {
      if (mounted.current && request === sequence.current) { setStatus(null); setReadError(cause); }
    } finally {
      writing.current = false;
      if (mounted.current && request === sequence.current) {
        setBusy(false); setSaveError(writeError);
        if (refreshPending.current) void reload();
      }
    }
  }

  const application = status?.application;
  const name = (id: SearchProviderId | undefined): string => SEARCH_PROVIDERS.find(provider => provider.id === id)?.name ?? t("search.unknownProvider");
  const value = busy ? pendingChoice : !status ? undefined : status.managed ? status.savedProvider : null;
  const actualName = application?.actualName ?? (application?.actualProvider ? name(application.actualProvider) : undefined);
  const statusError = application?.reasonCode ? { errorCode: application.reasonCode } : null;
  const previous = status?.isRunning === false ? status.lastAttempt : undefined;
  const lastAttempt = previous && (previous.state === "failed" || previous.state === "unsupported" || previous.state === "unverified") ? previous : undefined;
  const lastAttemptError = lastAttempt?.reasonCode ? { errorCode: lastAttempt.reasonCode } : null;
  return (
    <section className="space-y-2.5" aria-label={t("search.title")}>
      <SearchProviderSelect value={value} onChange={next => void change(next)} allowUnmanaged disabled={loading || busy || !status} />
      <p className="text-[11px] leading-relaxed text-slate-500">{t("search.description")}</p>
      <div role="status" aria-live="polite" className="space-y-1 text-[11px] leading-relaxed text-slate-400">
        {busy ? <p>{t("status.saving")}</p> : loading ? <p>{t("search.loading")}</p> : !status ? <p>{t("search.unknownState")}</p> : <>
          <p>{t("search.saved", { provider: status.managed ? name(status.savedProvider) : t("search.unmanaged") })}</p>
          {status.isRunning && application ? <>
            <p>{t(`search.state.${application.state}`, { provider: actualName ?? name(application.requestedProvider) })}</p>
            {application.state === "failed" && <p>{actualName ? t("search.observed", { provider: actualName }) : t("search.actualUnknown")}</p>}
            {status.appliesOnNextLaunch && <p className="text-amber-300">{t(status.managed ? "search.nextLaunch" : "search.nextUnmanaged")}</p>}
          </> : <p>{isLaunching ? t("search.launching") : status.managed ? t("search.nextLaunch") : t("search.unmanagedHint")}</p>}
          {lastAttempt && <>
            <p>{t(`search.lastAttempt.${lastAttempt.state}`)}</p>
            {lastAttempt.requestedProvider && <p>{t("search.lastAttempt.requested", { provider: name(lastAttempt.requestedProvider) })}</p>}
          </>}
        </>}
      </div>
      {application?.state === "applied" && status?.isRunning && <p className="text-[10px] leading-relaxed text-slate-500">{t("search.launchSnapshot")}</p>}
      {(readError !== null || saveError !== null || statusError !== null || lastAttemptError !== null) && <div role="alert" className="space-y-1 text-[11px] leading-relaxed text-amber-300">
        {readError !== null && <p>{formatUiError(readError, t)}</p>}
        {saveError !== null && <p>{formatUiError(saveError, t)}</p>}
        {statusError !== null && <p>{formatUiError(statusError, t)}</p>}
        {lastAttemptError !== null && <p>{t("search.lastAttempt.reason", { reason: formatUiError(lastAttemptError, t) })}</p>}
      </div>}
      <button type="button" className="btn-ghost rounded-lg px-2 py-1 text-[11px]" onClick={() => { setSaveError(null); void reload(); }} disabled={busy || loading}>
        {t("search.refresh")}
      </button>
    </section>
  );
}
