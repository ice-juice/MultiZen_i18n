import { formatUiError } from "../../i18n/errors";
import { useTranslation } from "react-i18next";
import { DEFAULT_SEARCH_PROVIDER, isSearchProviderId, normalizeProfileNetwork, defaultBrowserPrivacyPolicy, extensionFamilyForEngine, type ProfileNetwork, type SearchProviderId } from "@multizen/types";
import { ProfileNetworkSection } from "../network/ProfileNetworkSection";
import { ProfileAutomationSection } from "../automation/ProfileAutomationSection";
import { useEffect, useRef, useState, type JSX, type KeyboardEvent } from "react";
import { Kbd } from "../atoms";
import { FingerprintForm } from "./FingerprintForm";
import { ExtensionsSection } from "./ExtensionsSection";
import { useExtensionDraft } from "./useExtensionDraft";
import { EmojiField } from "./EmojiField";
import { BrowserSection, DEFAULT_START_URL } from "./BrowserSection";
import { SearchProviderSelect } from "./SearchProviderSection";
import { useBrowserPrivacyHost } from "../../lib/useBrowserPrivacyHost";
import type { BrowserEngine, FingerprintConfig } from "../../types";
import {
  Field,
  Input,
  SHEET_HEIGHT,
  SectionRail,
  type SectionId,
} from "./profileSheetKit";

interface Props {
  onCancel: () => void;
  onCreated: (id: string, autoLaunch: boolean) => void;
  /**
   * Reports whether the user has modified anything that would be lost on
   * close. The parent uses this to decide whether to prompt before
   * dismissing.
   */
  onDirtyChange?: (dirty: boolean) => void;
}

/**
 * Create-profile sheet. Wears the same Discord-settings layout as the edit
 * sheet (shared rail + controls via profileSheetKit) so create and edit feel
 * identical. Unlike edit there's nothing to autosave yet, so a bottom action
 * bar commits the whole draft with Create / Create & launch.
 */
export function NewProfileSheet({ onCancel, onCreated, onDirtyChange }: Props): JSX.Element {
  const { t: tr } = useTranslation("profiles");
  const [section, setSection] = useState<SectionId>("general");
  const [name, setName] = useState("");
  const [tagsRaw, setTagsRaw] = useState("");
  const [icon, setIcon] = useState<string | undefined>(undefined);
  const [startUrl, setStartUrl] = useState(DEFAULT_START_URL);
  const [searchProvider, setSearchProvider] = useState<SearchProviderId>();
  const [initialSearchProvider, setInitialSearchProvider] = useState<SearchProviderId>();
  const [searchDefaultsLoading, setSearchDefaultsLoading] = useState(true);
  const [searchDefaultsError, setSearchDefaultsError] = useState<unknown>(null);
  const [defaultsRetry, setDefaultsRetry] = useState(0);
  const searchEdited = useRef(false);
  // New profiles default to CloakBrowser (the app's default engine this phase);
  // the create IPC also falls back to the default when this is unset.
  const [engine, setEngine] = useState<BrowserEngine>("cloakbrowser");
  const [jevEnabled, setJevEnabled] = useState(false);
  const [network, setNetwork] = useState<ProfileNetwork>({ version: 1, mode: "direct" });
  const [notes, setNotes] = useState("");
  const extensionDraft = useExtensionDraft();
  const { extensions, setExtensions } = extensionDraft;
  const [fingerprint, setFingerprint] = useState<FingerprintConfig | null>(null);
  const privacyHost = useBrowserPrivacyHost();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ key: string } | { cause: unknown } | null>(null);

  // Parsed tags, used both for the create call and to feed the emoji classifier.
  const tagList = tagsRaw.split(",").map((s) => s.trim()).filter(Boolean);

  // Auto-generate a fingerprint preset on mount so the create call always
  // has one and the regen button has something to replace.
  useEffect(() => {
    if (!window.multizen) return;
    void window.multizen.fingerprint.generate().then(setFingerprint);
  }, []);

  const fingerprintReady = fingerprint !== null;
  useEffect(() => {
    const defaults = defaultBrowserPrivacyPolicy(engine, privacyHost ?? {});
    if (defaults) setFingerprint(current => current && current.privacy === undefined
      ? { ...current, privacy: defaults }
      : current);
  }, [engine, privacyHost, fingerprintReady]);

  // A create form snapshots the default once; later settings/language changes
  // must not overwrite a choice the user has already made in this draft.
  useEffect(() => {
    let active = true;
    setSearchDefaultsLoading(true); setSearchDefaultsError(null);
    void (async () => {
      try {
        if (!window.multizen?.settings?.get) throw { errorCode: "SEARCH_DEFAULT_LOAD_FAILED" };
        const settings = await window.multizen.settings.get();
        const provider = settings.defaultSearchProvider ?? DEFAULT_SEARCH_PROVIDER;
        if (!isSearchProviderId(provider)) throw { errorCode: "SEARCH_PROVIDER_INVALID" };
        if (active && !searchEdited.current) { setSearchProvider(provider); setInitialSearchProvider(provider); }
      } catch (cause) { if (active) setSearchDefaultsError(cause); }
      finally { if (active) setSearchDefaultsLoading(false); }
    })();
    return () => { active = false; };
  }, [defaultsRetry]);

  // Track "dirty" — anything the user typed that's not the default. The
  // freshly-generated fingerprint isn't user input so we ignore it.
  const dirtyRef = useRef(false);
  useEffect(() => {
    const dirty =
      name.trim() !== "" ||
      tagsRaw.trim() !== "" ||
      icon !== undefined ||
      notes.trim() !== "" ||
      startUrl.trim() !== DEFAULT_START_URL ||
      extensions.length > 0 || jevEnabled || searchProvider !== initialSearchProvider || fingerprint?.privacy !== undefined;
    const networkDirty = network.mode !== "direct";
    if ((dirty || networkDirty) !== dirtyRef.current) {
      dirtyRef.current = dirty || networkDirty;
      onDirtyChange?.(dirty || networkDirty);
    }
  }, [name, tagsRaw, icon, notes, startUrl, network, extensions, jevEnabled, searchProvider, initialSearchProvider, fingerprint?.privacy, onDirtyChange]);

  const extensionFamilyMismatch = extensions.some(entry => entry.enabled && (entry.family ?? "chromium") !== extensionFamilyForEngine(engine));
  const canSubmit = name.trim() !== "" && !busy && !extensionDraft.busy && !extensionDraft.error && !extensionFamilyMismatch && !searchDefaultsLoading && searchDefaultsError === null && searchProvider !== undefined;

  async function submit(autoLaunch: boolean): Promise<void> {
    if (busy || extensionDraft.busy || extensionFamilyMismatch || searchDefaultsLoading || searchDefaultsError !== null || searchProvider === undefined) return;
    if (!name.trim()) {
      setError({ key: "profiles:validation.nameRequired" });
      setSection("general");
      return;
    }
    try {
      normalizeProfileNetwork(network);
    } catch {
      setError({ key: "proxy:manager.missingProxy" });
      setSection("proxy");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await extensionDraft.refresh();
      const created = await window.multizen.profiles.create({
        name: name.trim(),
        tags: tagList,
        icon,
        notes: notes.trim() || undefined,
        startUrl: startUrl.trim() || undefined,
        searchProvider,
        engine,
        network,
        fingerprint: fingerprint ?? undefined,
        extensions: extensions.length > 0 ? extensions : undefined,
      }, { jevEnabled });
      // The persisted profile now protects its artifacts. A cleanup failure must
      // not turn a completed create into an apparent failure and duplicate it.
      void extensionDraft.release().catch(() => {});
      onCreated(created.id, autoLaunch);
    } catch (e) {
      setError({ cause: e });
      setBusy(false);
    }
  }

  // ⌘⏎ / Ctrl+⏎ anywhere in the sheet → Create & launch (matches the hint on
  // the primary button).
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canSubmit) {
      e.preventDefault();
      void submit(true);
    }
  }

  return (
    <div className="flex flex-col" style={{ height: SHEET_HEIGHT }} onKeyDown={onKeyDown}>
      <div className="flex flex-1 min-h-0">
        <SectionRail
          section={section}
          onSelect={setSection}
          badges={{ general: name.trim() === "", extensions: extensionFamilyMismatch || !!extensionDraft.error }}
        />

        {/* Content pane — only this scrolls */}
        <div className="flex-1 min-w-0 overflow-y-auto px-5 py-4">
          {section === "general" && (
            <div className="space-y-3">
              <div className="flex gap-2.5 items-end">
                <Field label={tr("profiles:field.icon")}>
                  <EmojiField value={icon} onChange={setIcon} name={name} tags={tagList} />
                </Field>
                <div className="grid grid-cols-2 gap-2.5 flex-1 min-w-0">
                  <Field label={tr("profiles:field.name")}>
                    <Input
                      autoFocusHint
                      value={name}
                      onChange={(v) => {
                        setName(v);
                        setError(null); // clear a stale "…required" as they fix it
                      }}
                      placeholder={tr("profiles:placeholder.name")}
                    />
                  </Field>
                  <Field label={tr("profiles:field.tags")}>
                    <Input
                      value={tagsRaw}
                      onChange={setTagsRaw}
                      placeholder={tr("profiles:placeholder.tagsOptional")}
                    />
                  </Field>
                </div>
              </div>
              <Field label={tr("profiles:field.notes")}>
                <textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder={tr("profiles:placeholder.notes")}
                  rows={3}
                  className="w-full px-2.5 py-2 rounded-lg bg-white/[0.03] text-[12px] text-slate-200 placeholder:text-slate-600 outline-none focus:bg-white/[0.05] transition-colors resize-none"
                  style={{
                    boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.08)",
                    fontFamily: "var(--font-sans)",
                  }}
                />
              </Field>
            </div>
          )}

          {section === "browser" && (
            <BrowserSection
              startUrl={startUrl}
              onStartUrl={setStartUrl}
              engine={engine}
              onEngine={setEngine}
              searchControl={<div className="space-y-2">
                <SearchProviderSelect value={searchProvider} disabled={busy || searchDefaultsLoading || searchDefaultsError !== null}
                  onChange={value => { if (value !== null) { searchEdited.current = true; setSearchProvider(value); } }} />
                <p className="text-[11px] leading-relaxed text-slate-500">{tr("search.description")}</p>
                <p className="text-[11px] leading-relaxed text-slate-500">{tr(searchDefaultsLoading ? "search.loadingDefaults" : "search.draftHint")}</p>
              </div>}
            />
          )}

          {section === "proxy" && <ProfileNetworkSection value={network} onChange={setNetwork} />}

          {section === "automation" && <ProfileAutomationSection mode="draft" enabled={jevEnabled} disabled={busy} onChange={setJevEnabled} />}

          {/* Extensions — staged into the shared store and passed to create. */}
          {section === "extensions" && (
            <ExtensionsSection
              profileId={null}
              engine={engine}
              operationsLocked={busy || extensionDraft.busy}
              staged={extensions}
              onStagedChange={setExtensions}
              onStageArtifacts={extensionDraft.stageArtifacts}
            />
          )}

          {section === "fingerprint" &&
            (fingerprint ? (
              <FingerprintForm
                engine={engine}
                fingerprint={fingerprint}
                onChange={setFingerprint}
                network={network}
              />
            ) : (
              <div className="text-[11px] text-slate-600">{tr("profiles:status.loadingPreset")}</div>
            ))}
        </div>
      </div>

      {/* Action bar — always visible below the rail + content. */}
      <div
        className="shrink-0 flex flex-wrap items-center gap-3 px-5 py-3"
        style={{ borderTop: "1px solid rgba(255,255,255,0.06)" }}
      >
        <div className="flex-1 min-w-[120px] text-[11px] leading-snug text-red-400">
          {error && ("key" in error ? tr(error.key) : formatUiError(error.cause, tr))}
          {extensionFamilyMismatch && <button type="button" className="text-amber-300 text-left" onClick={() => setSection("extensions")}>{tr("extensions:manager.draftFamilyMismatch")}</button>}
          {extensionDraft.error != null && <div role="alert"><p>{formatUiError(extensionDraft.error, tr)}</p><button type="button" className="btn-ghost rounded px-2 py-1" onClick={() => void extensionDraft.refresh().catch(() => {})}>{tr("extensions:manager.refresh")}</button></div>}
          {searchDefaultsLoading && <p role="status" className="text-slate-500">{tr("search.loadingDefaults")}</p>}
          {searchDefaultsError !== null && <div role="alert" className="space-y-1">
            <p>{tr("search.defaultsUnavailable")}</p>
            <button type="button" className="btn-ghost rounded px-2 py-1" disabled={searchDefaultsLoading || busy} onClick={() => setDefaultsRetry(value => value + 1)}>{tr("search.retryDefaults")}</button>
          </div>}
        </div>
        <button
          type="button"
          className="btn-ghost px-3 py-[7px] text-[12px] rounded-[9px]"
          onClick={onCancel}
          disabled={busy}
        >
          {tr("profiles:action.cancel")}
        </button>
        <button
          type="button"
          disabled={!canSubmit}
          onClick={() => void submit(false)}
          className="btn-secondary px-3 py-[7px] text-[12px] rounded-[9px]"
        >
          {tr("profiles:action.create")}
        </button>
        <button
          type="button"
          disabled={!canSubmit}
          onClick={() => void submit(true)}
          className="btn-brand px-3 py-[7px] text-[12px] rounded-[9px]"
        >
          {busy ? "…" : tr("profiles:action.createLaunch")}
          <Kbd variant="on-brand">⌘ ⏎</Kbd>
        </button>
      </div>
    </div>
  );
}
