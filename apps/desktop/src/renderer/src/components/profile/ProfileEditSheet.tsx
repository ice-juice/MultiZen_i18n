import { formatUiError } from "../../i18n/errors";
import { useTranslation } from "react-i18next";
import { normalizeProfileNetwork, type BrowserPrivacyApplication, type ProfileNetwork } from "@multizen/types";
import { ProfileNetworkSection } from "../network/ProfileNetworkSection";
import { ProfileAutomationSection } from "../automation/ProfileAutomationSection";
import { ProfileNumberBadge } from "./ProfileNumberBadge";
import { useEffect, useRef, useState, type JSX } from "react";
import { Check, Loader2, TriangleAlert } from "lucide-react";
import type {
  BrowserEngine,
  FingerprintConfig,
  Profile,
  ProxyConfig,
  UpdateProfileInput,
} from "../../types";
import { FingerprintForm } from "./FingerprintForm";
import { FingerprintHistory } from "./FingerprintHistory";
import { ExtensionsSection } from "./ExtensionsSection";
import { EmojiField } from "./EmojiField";
import { BrowserSection } from "./BrowserSection";
import { SearchProviderSection } from "./SearchProviderSection";
import {
  Field,
  Input,
  SHEET_HEIGHT,
  SectionRail,
  Textarea,
  type SectionId,
} from "./profileSheetKit";

/**
 * Edit an existing profile. Discord-settings-style: a left rail switches
 * sections, only the content pane scrolls, and edits AUTOSAVE (debounced) so
 * there is no Save button and no discard prompt. A pending save is flushed on
 * close so the last keystroke is never lost. Extensions save themselves live
 * (their own IPC), so they sit outside the form's autosave.
 */

interface FormState {
  network?: ProfileNetwork;
  name: string;
  notes: string;
  tagsRaw: string;
  /** Custom emoji avatar; undefined = auto (classifier-derived default). */
  icon: string | undefined;
  /** Start page ("" = app default). */
  startUrl: string;
  /** Engine that runs this profile. `undefined` = not pinned (inherits the app
   *  default); kept undefined so an unrelated edit doesn't silently pin it. */
  engine: BrowserEngine | undefined;
  proxyEnabled: boolean;
  proxyType: "http" | "socks5";
  proxyHost: string;
  proxyPort: string;
  proxyUsername: string;
  proxyPassword: string;
  fingerprint: FingerprintConfig;
}

function toForm(p: Profile): FormState {
  return {
    network: p.network,
    name: p.name,
    notes: p.notes ?? "",
    tagsRaw: p.tags.join(", "),
    icon: p.icon,
    startUrl: p.startUrl ?? "",
    engine: p.engine, // undefined stays undefined → patch omits it → keeps unset

    proxyEnabled: !!p.proxy,
    proxyType: p.proxy?.type ?? "http",
    proxyHost: p.proxy?.host ?? "",
    proxyPort: p.proxy?.port ? String(p.proxy.port) : "",
    proxyUsername: p.proxy?.username ?? "",
    proxyPassword: "",
    fingerprint: p.fingerprint,
  };
}

/** null → cannot save (with reason); otherwise the field is fine. */
function validate(f: FormState): string | null {
  if (f.network) { try { normalizeProfileNetwork(f.network); } catch { return "proxy:manager.missingProxy"; } }
  if (!f.name.trim()) return "profiles:validation.nameRequired";
  if (f.proxyEnabled && !f.proxyHost.trim()) return "profiles:validation.proxyRequired";
  return null;
}

function toPatch(f: FormState): UpdateProfileInput {
  return {
    name: f.name.trim(),
    notes: f.notes || undefined,
    tags: f.tagsRaw.split(",").map((s) => s.trim()).filter(Boolean),
    icon: f.icon ?? null, // null clears a custom icon (revert to derived default)
    startUrl: f.startUrl.trim() || null, // null → app default start page
    engine: f.engine,
    proxy: f.network ? null : undefined,
    network: f.network,
    fingerprint: f.fingerprint,
  };
}

type SaveStatus =
  | { kind: "saved" }
  | { kind: "saving" }
  | { kind: "error"; message: unknown; validationKey?: string };

const AUTOSAVE_MS = 600;

interface Props {
  profile: Profile;
  /** Whether the profile is currently running — locks the engine picker,
   *  since the engine can't change under a live browser. */
  isRunning?: boolean;
  isLaunching?: boolean;
  /** Fired after each successful autosave so the host can refresh the list. */
  onSaved?: () => void;
}

export function ProfileEditSheet({ profile, isRunning = false, isLaunching = false, onSaved }: Props): JSX.Element {
  const { t: tr } = useTranslation("profiles");
  const [section, setSection] = useState<SectionId>("general");
  const [form, setForm] = useState<FormState>(() => toForm(profile));
  const [status, setStatus] = useState<SaveStatus>({ kind: "saved" });
  const [identityActionBusy, setIdentityActionBusy] = useState(false);
  const [privacyState, setPrivacyState] = useState<BrowserPrivacyApplication | undefined>(profile.privacyState);
  // The opening snapshot only initializes a different profile. Subsequent
  // runtime changes come from the sequenced reads below, not stale props.
  useEffect(() => { setPrivacyState(profile.privacyState); }, [profile.id]);
  // Runtime refreshes never replace the editor draft. Sequence guards prevent
  // an earlier launch response from overwriting a later stop/failure result.
  useEffect(() => {
    let active = true;
    let sequence = 0;
    const refresh = async (): Promise<void> => {
      if (!window.multizen?.profiles?.get) return;
      const request = ++sequence;
      try {
        const latest = await window.multizen.profiles.get(profile.id);
        if (active && request === sequence) setPrivacyState(latest?.privacyState);
      } catch { /* Keep last-launch history when a temporary IPC read fails. */ }
    };
    const onFocus = (): void => { void refresh(); };
    const onVisible = (): void => { if (document.visibilityState !== "hidden") void refresh(); };
    const off = window.multizen?.profiles?.onRunningChanged?.(change => {
      if (change.profileId === profile.id) void refresh();
    });
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    void refresh();
    return () => {
      active = false; ++sequence; off?.();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [profile.id, isRunning, isLaunching]);
  // The app-wide default engine, for DISPLAY only: an unpinned profile
  // (form.engine === undefined) shows the default as selected but is never
  // persisted to it unless the user actually picks an engine.
  const [defaultEngine, setDefaultEngine] = useState<BrowserEngine>("cloakbrowser");
  useEffect(() => {
    if (!window.multizen) return;
    void window.multizen.settings.get().then((s) => setDefaultEngine(s.browserEngine));
  }, []);
  const shownEngine: BrowserEngine = form.engine ?? defaultEngine;

  // JSON of the last-persisted form; edits that match it don't trigger a save.
  const savedRef = useRef<string>(JSON.stringify(toForm(profile)));
  // Always-current form + profile id for the flush-on-unmount cleanup.
  const latestRef = useRef<{ form: FormState; id: string }>({ form, id: profile.id });
  latestRef.current = { form, id: profile.id };
  const timerRef = useRef<number | null>(null);
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const savedFingerprintRef = useRef(profile.fingerprint);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const failedDraftRef = useRef<string | null>(null);

  // Re-initialize when a different profile is opened.
  useEffect(() => {
    const f = toForm(profile);
    setForm(f);
    savedRef.current = JSON.stringify(f);
    savedFingerprintRef.current = profile.fingerprint;
    setStatus({ kind: "saved" });
    setSection("general");
  }, [profile.id]);

  function persist(f: FormState, id = profile.id): Promise<void> {
    // Save serially and carry the last acknowledged identity revision forward.
    // A newer local draft keeps its values; remote writers still trigger CAS.
    const save = async (): Promise<void> => {
      setStatus({ kind: "saving" });
      try {
        const previous = savedFingerprintRef.current;
        const draft = f.fingerprint;
        const fingerprint = draft.seed === undefined || draft.seed === previous.seed
          ? { ...draft, seed: previous.seed ?? id, identity: previous.identity }
          : draft;
        const updated = await window.multizen.profiles.update(id, { ...toPatch(f), fingerprint }, previous.identity?.revision ?? 0);
        const savedFingerprint = updated.fingerprint;
        savedFingerprintRef.current = savedFingerprint;
        savedRef.current = JSON.stringify({ ...f, fingerprint: savedFingerprint });
        setForm(current => {
          if (latestRef.current.id !== id) return current;
          if (JSON.stringify(current) === JSON.stringify(f)) return { ...current, fingerprint: savedFingerprint };
          if (current.fingerprint.seed === draft.seed) {
            return { ...current, fingerprint: { ...current.fingerprint, seed: savedFingerprint.seed, identity: savedFingerprint.identity } };
          }
          return current;
        });
        setStatus({ kind: "saved" });
        failedDraftRef.current = null;
        onSavedRef.current?.();
      } catch (e) {
        failedDraftRef.current = JSON.stringify(f);
        setStatus({ kind: "error", message: e });
      }
    };
    const pending = saveQueueRef.current.then(save, save);
    saveQueueRef.current = pending;
    return pending;
  }

  // Debounced autosave: fire AUTOSAVE_MS after the last change, only when the
  // form actually changed and is valid.
  useEffect(() => {
    if (JSON.stringify(form) === savedRef.current) return; // nothing new
    const invalid = validate(form);
    if (invalid) {
      setStatus({ kind: "error", message: invalid, validationKey: invalid });
      return;
    }
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => void persist(form), AUTOSAVE_MS);
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
    // persist is stable enough; we intentionally depend only on `form`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form]);

  // Flush a pending, valid change on unmount so closing never drops the last
  // edit. Chain onSaved so the profile list re-reads AFTER the write lands —
  // otherwise a close-within-debounce leaves the card showing the stale value.
  useEffect(() => {
    return () => {
      const { form: f, id } = latestRef.current;
      if (failedDraftRef.current !== JSON.stringify(f) && JSON.stringify(f) !== savedRef.current && !validate(f)) {
        void persist(f, id);
      }
    };
  }, []);

  function update<K extends keyof FormState>(key: K, value: FormState[K]): void {
    setForm((f) => ({ ...f, [key]: value }));
  }

  // Extension operations target the persisted engine, not a pending picker edit.
  const savedEngine: BrowserEngine = (JSON.parse(savedRef.current) as FormState).engine ?? defaultEngine;
  const extensionConfigurationPending = shownEngine !== savedEngine;

  return (
    <div className="flex" style={{ height: SHEET_HEIGHT }}>
      <SectionRail
        section={section}
        onSelect={setSection}
        disabled={identityActionBusy}
        badges={{ general: !form.name.trim() }}
        footer={<StatusPill status={status} />}
      />

      {/* Content pane — only this scrolls */}
      <div className="flex-1 min-w-0 overflow-y-auto px-5 py-4">
        {section === "general" && (
          <div className="space-y-3">
            <ProfileNumberBadge number={profile.profileNumber} profileId={profile.id} />
            <div className="flex gap-2.5 items-end">
              <Field label={tr("profiles:field.icon")}>
                <EmojiField
                  value={form.icon}
                  onChange={(v) => update("icon", v)}
                  name={form.name}
                  tags={form.tagsRaw.split(",").map((s) => s.trim()).filter(Boolean)}
                  id={profile.id}
                />
              </Field>
              <div className="grid grid-cols-2 gap-2.5 flex-1 min-w-0">
                <Field label={tr("profiles:field.name")}>
                  <Input autoFocusHint value={form.name} onChange={(v) => update("name", v)} />
                </Field>
                <Field label={tr("profiles:field.tags")}>
                  <Input
                    value={form.tagsRaw}
                    onChange={(v) => update("tagsRaw", v)}
                    placeholder={tr("profiles:placeholder.tags")}
                  />
                </Field>
              </div>
            </div>
            <Field label={tr("profiles:field.notes")}>
              <Textarea value={form.notes} onChange={(v) => update("notes", v)} rows={3} />
            </Field>
          </div>
        )}

        {section === "browser" && (
          <BrowserSection
            startUrl={form.startUrl}
            onStartUrl={(v) => update("startUrl", v)}
            engine={shownEngine}
            onEngine={(v) => update("engine", v)}
            engineDisabled={isRunning || isLaunching}
            engineDisabledReason={tr("profiles:browser.locked")}
            searchControl={<SearchProviderSection key={profile.id} profileId={profile.id} isRunning={isRunning} isLaunching={isLaunching} onSaved={onSaved} />}
          />
        )}

        {section === "proxy" && <ProfileNetworkSection value={form.network} onChange={value => update("network", value)} profileId={profile.id} legacyProxy={profile.proxy} />}

        {section === "automation" && <ProfileAutomationSection key={profile.id} mode="existing" profileId={profile.id} />}

        {section === "extensions" && (
          <ExtensionsSection profileId={profile.id} engine={savedEngine} isRunning={isRunning} operationsLocked={isLaunching || identityActionBusy} configurationPending={extensionConfigurationPending}
            onBindingsChanged={() => { if (extensionConfigurationPending) void persist(form); else onSaved?.(); }} />
        )}

        {section === "fingerprint" && (
          <>
          <fieldset disabled={identityActionBusy}>
          <FingerprintForm
            engine={shownEngine}
            privacyState={privacyState}
            fingerprint={form.fingerprint}
            onChange={(fp) => update("fingerprint", fp)}
            proxy={form.network ? undefined : profile.proxy}
            network={form.network}
          />
          </fieldset>
          <FingerprintHistory key={profile.id} profileId={profile.id} name={form.name}
            disabled={status.kind !== "saved" || JSON.stringify(form) !== savedRef.current}
            running={isRunning || isLaunching}
            currentRevision={savedFingerprintRef.current.identity?.revision ?? 0}
            onBusyChange={setIdentityActionBusy}
            onRestored={restored => {
              const next = { ...latestRef.current.form, fingerprint: restored.fingerprint };
              savedFingerprintRef.current = restored.fingerprint;
              savedRef.current = JSON.stringify(next);
              setForm(next);
              onSavedRef.current?.();
            }} onCreated={() => onSavedRef.current?.()} />
          </>
        )}
      </div>
    </div>
  );
}

function StatusPill({ status }: { status: SaveStatus }): JSX.Element {
  const { t: tr } = useTranslation("profiles");
  if (status.kind === "saving") {
    return (
      <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
        <Loader2 size={11} className="animate-spin" /> {tr("profiles:status.saving")}
      </div>
    );
  }
  if (status.kind === "error") {
    return (
      <div className="flex items-start gap-1.5 text-[11px] text-amber-400/90 leading-snug">
        <TriangleAlert size={11} className="shrink-0 mt-[1px]" />
        <span>{status.validationKey ? tr(status.validationKey) : formatUiError(status.message, tr)}</span>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
      <Check size={11} className="text-emerald-400/80" /> {tr("profiles:status.saved")}
    </div>
  );
}
