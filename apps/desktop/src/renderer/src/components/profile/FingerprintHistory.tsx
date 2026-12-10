import { useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import type { Profile } from "@multizen/types";
import { Select } from "../atoms/Select";
import { formatUiError } from "../../i18n/errors";

interface Props {
  profileId: string;
  name: string;
  disabled: boolean;
  running: boolean;
  currentRevision: number;
  onBusyChange: (busy: boolean) => void;
  onRestored: (profile: Profile) => void;
  onCreated: () => void;
}

/** These actions operate on saved identities. Copies always start with empty browser data. */
export function FingerprintHistory({ profileId, name, disabled, running, currentRevision, onBusyChange, onRestored, onCreated }: Props): JSX.Element {
  const { t } = useTranslation("fingerprint");
  const [revisions, setRevisions] = useState<Array<{ revision: number; createdAt: string; reason: string }>>([]);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState("");
  const load = async (): Promise<void> => {
    try {
      const values = await window.multizen.fingerprint.revisions(profileId);
      const previous = values.filter(value => value.reason !== "current");
      setRevisions(previous);
      setSelected(previous.length ? String(previous[0]!.revision) : "");
    } catch (e) { setError(e); }
  };
  const restore = async (): Promise<void> => {
    if (busy || disabled || running || selected === "") return;
    setBusy(true); onBusyChange(true); setError(undefined); setNotice("");
    try {
      const restored = await window.multizen.fingerprint.restore(profileId, Number(selected), currentRevision);
      onRestored(restored);
      setNotice(t("identity.restored"));
      await load();
    } catch (e) { setError(e); }
    finally { setBusy(false); onBusyChange(false); }
  };
  const copy = async (): Promise<void> => {
    if (busy || disabled) return;
    setBusy(true); setError(undefined); setNotice("");
    try {
      const created = await window.multizen.profiles.createIdentityCopy(profileId, t("identity.copyName", { name }));
      setNotice(t("identity.created", { name: created.name }));
      onCreated();
    } catch (e) { setError(e); }
    finally { setBusy(false); }
  };
  return <details className="mt-4 space-y-3 border-t border-white/10 pt-3 text-[11px] text-slate-400"
    onToggle={event => { if (event.currentTarget.open) void load(); }}>
    <summary>{t("identity.history")}</summary>
    <p>{t("identity.restoreBoundary")}</p>
    {running && <p className="text-amber-300">{t("identity.stopBeforeRestore")}</p>}
    {disabled && <p>{t("identity.saveFirst")}</p>}
    {revisions.length ? <div className="flex items-center gap-2">
      <Select className="flex-1" aria-label={t("identity.revision")} value={selected} disabled={busy || disabled || running}
        onValueChange={setSelected} options={revisions.map(value => ({ value: String(value.revision),
          label: t("identity.revisionLabel", { revision: value.revision, date: new Date(value.createdAt).toLocaleString() }) }))} />
      <button type="button" className="rounded-md border border-white/15 px-2.5 py-1.5 text-slate-200 disabled:opacity-50"
        disabled={busy || disabled || running || selected === ""} onClick={() => void restore()}>{t("identity.restore")}</button>
    </div> : <p>{t("identity.noHistory")}</p>}
    <p>{t("identity.copyBoundary")}</p>
    <button type="button" className="rounded-md border border-white/15 px-2.5 py-1.5 text-slate-200 disabled:opacity-50"
      disabled={busy || disabled} onClick={() => void copy()}>{t("identity.copy")}</button>
    {error !== undefined && <p role="alert" className="text-amber-300">{formatUiError(error, t)}</p>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}
