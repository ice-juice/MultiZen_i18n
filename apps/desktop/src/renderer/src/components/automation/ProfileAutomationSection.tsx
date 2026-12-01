import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { formatUiError } from "../../i18n/errors";
import type { MultizenApi } from "../../types";

type ProfileState = Awaited<ReturnType<MultizenApi["automation"]["profileGet"]>>;
type JevState = Awaited<ReturnType<MultizenApi["jev"]["status"]>>;
type Props = { mode: "existing"; profileId: string }
  | { mode: "draft"; enabled: boolean; disabled?: boolean; onChange: (enabled: boolean) => void };

const reasonLabels: Record<string, string> = {
  JEV_KEY_MISSING: "missingKey",
  JEV_KEY_UNREADABLE: "unreadableKey",
  JEV_AUTH_FAILED: "authFailed",
  JEV_RULES_UNAVAILABLE: "rulesUnavailable",
  JEV_USER_RULES_INVALID: "rulesUnavailable",
  JEV_NETWORK_UNAVAILABLE: "networkUnavailable",
};

/** Consent is saved independently of the profile metadata's debounced form. */
export function ProfileAutomationSection(props: Props): JSX.Element {
  const { t } = useTranslation("profiles");
  const profileId = props.mode === "existing" ? props.profileId : undefined;
  const [policy, setPolicy] = useState<ProfileState | null>(null);
  const [jev, setJev] = useState<JevState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const sequence = useRef(0);
  const writing = useRef(false);
  const refreshPending = useRef(false);
  const mounted = useRef(false);

  const reload = useCallback(async () => {
    if (writing.current) { refreshPending.current = true; return; }
    refreshPending.current = false;
    const request = ++sequence.current;
    setLoading(true);
    setError(null);
    try {
      if (profileId) {
        if (!window.multizen?.automation) throw { errorCode: "AUTOMATION_UNAVAILABLE" };
        const next = await window.multizen.automation.profileGet(profileId);
        if (mounted.current && request === sequence.current) setPolicy(next);
      } else if (window.multizen?.jev) {
        const next = await window.multizen.jev.status();
        if (mounted.current && request === sequence.current) setJev(next);
      }
    } catch (cause) {
      if (mounted.current && request === sequence.current) {
        setError(cause);
        setPolicy(null);
      }
    } finally {
      if (mounted.current && request === sequence.current) setLoading(false);
    }
  }, [profileId]);

  useEffect(() => {
    mounted.current = true;
    setPolicy(null);
    void reload();
    const focus = () => void reload();
    window.addEventListener("focus", focus);
    const unsubscribe = window.multizen?.jev?.onChanged?.(() => void reload());
    return () => {
      mounted.current = false;
      ++sequence.current;
      window.removeEventListener("focus", focus);
      unsubscribe?.();
    };
  }, [reload]);

  async function change(enabled: boolean): Promise<void> {
    if (props.mode === "draft") {
      props.onChange(enabled);
      return;
    }
    if (!policy || writing.current) return;
    writing.current = true;
    setBusy(true);
    setError(null);
    const request = ++sequence.current;
    try {
      const next = await window.multizen.automation.profileSet(props.profileId, policy.revision, enabled);
      if (mounted.current && request === sequence.current) setPolicy(next);
    } catch (cause) {
      if (mounted.current && request === sequence.current) setError(cause);
      // A rejected or lost save must never be retried against a stale revision.
      // Read back after both CAS conflicts and persistence/transport failures.
      try {
        const current = await window.multizen.automation.profileGet(props.profileId);
        if (mounted.current && request === sequence.current) setPolicy(current);
      } catch {
        if (mounted.current && request === sequence.current) setPolicy(null);
      }
    } finally {
      writing.current = false;
      if (mounted.current && request === sequence.current) {
        setBusy(false);
        if (refreshPending.current) void reload();
      }
    }
  }

  const enabled = props.mode === "draft" ? props.enabled : policy?.config.jevEnabled === true;
  let status = "standard";
  if (enabled) {
    if (props.mode === "existing" && policy) {
      status = policy.effectiveMode === "jev"
        ? policy.availability === "ready" ? "ready" : "readyUnverified"
        : reasonLabels[policy.reason ?? ""] ?? "unavailable";
    } else if (!jev) status = "draftEnabled";
    else if (!jev.credential.configured) status = "missingKey";
    else if (!jev.credential.readable) status = "unreadableKey";
    else if (jev.credential.lastTest?.reasonCode === "JEV_AUTH_FAILED") status = "authFailed";
    else if (!jev.rules.jev_available) status = "rulesUnavailable";
    else if (!jev.network.available) status = "networkUnavailable";
    else status = jev.credential.lastTest?.status === "passed" ? "ready" : "readyUnverified";
  }
  // Runtime settlement takes precedence over saved consent/availability: an
  // off switch does not prove a previously dispatched action has completed.
  const runtime = props.mode === "existing" ? policy?.runtime : undefined;
  if (runtime && runtime.unresolvedActions > 0) status = "outcomeUnknown";
  else if (runtime?.jobState === "cancelling") status = "cancelling";
  else if (runtime?.jobState === "running") status = "running";

  return (
    <section className="space-y-4 text-[12px] text-slate-400" aria-label={t("automation.title")}>
      <div>
        <h3 className="font-medium text-[14px] text-slate-100">{t("automation.title")}</h3>
        <p className="mt-1.5 leading-relaxed">{t("automation.description")}</p>
      </div>
      <label className="flex items-start gap-3 cursor-pointer rounded-xl border border-white/10 p-3">
        <input
          type="checkbox"
          checked={enabled}
          disabled={props.mode === "existing" ? loading || busy || !policy : props.disabled}
          onChange={event => void change(event.target.checked)}
          className="mt-0.5 h-4 w-4 accent-purple-500"
        />
        <span>
          <span className="block font-medium text-slate-200">{t("automation.enable")}</span>
          <span className="block mt-1 text-[11px] leading-relaxed">{t("automation.enableHint")}</span>
        </span>
      </label>
      <div role="status" aria-live="polite" className="rounded-lg bg-white/[0.03] px-3 py-2.5 leading-relaxed">
        {busy ? <span className="flex items-center gap-2"><Loader2 size={13} className="animate-spin" />{t("status.saving")}</span>
          : loading && props.mode === "existing" ? t("automation.loading")
          : props.mode === "existing" && !policy ? t("automation.statusUnknown")
          : t(`automation.state.${status}`)}
      </div>
      {policy?.diagnostic && <p className="text-amber-300">{t("automation.configInvalid")}</p>}
      <p className="text-[11px] leading-relaxed">{t(props.mode === "draft" ? "automation.draftHint" : "automation.immediateHint")}</p>
      {error !== null && (
        <div role="alert" className="space-y-2 text-amber-300">
          <p>{formatUiError(error, t)}</p>
          <button type="button" className="btn-secondary rounded-lg px-3 py-1.5" onClick={() => void reload()} disabled={busy || loading}>
            {t("automation.refresh")}
          </button>
        </div>
      )}
    </section>
  );
}
