import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { I18nextProvider, useTranslation } from "react-i18next";
import type { LanguageApi, LanguageSnapshot, UiLanguage } from "../../../shared/i18n/types";
import i18n from "./index";

const fallback: LanguageSnapshot = { preference: "system", systemLocale: "en", resolvedLanguage: "en", revision: -1 };
interface LanguageState {
  snapshot: LanguageSnapshot;
  saving: boolean;
  error: string | null;
  setLanguage: (language: UiLanguage) => Promise<void>;
  reload: () => Promise<void>;
}
const Context = createContext<LanguageState | null>(null);
export function useLanguage(): LanguageState {
  const state = useContext(Context);
  if (!state) throw new Error("LanguageProvider is required");
  return state;
}

function readSnapshot(api: LanguageApi): Promise<LanguageSnapshot> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Language read timed out")), 5000);
    api.get().then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export function LanguageProvider({ children, api = window.multizen?.language }: { children: ReactNode; api?: LanguageApi }) {
  const [snapshot, updateSnapshot] = useState<LanguageSnapshot>(fallback);
  const current = useRef<LanguageSnapshot>(fallback);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const uncertain = useRef(false);
  const alive = useRef(true);
  const [saved, setSaved] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearSaved = useCallback(() => {
    if (savedTimer.current !== null) clearTimeout(savedTimer.current);
    savedTimer.current = null;
    if (alive.current) setSaved(false);
  }, []);
  const announceSaved = useCallback(() => {
    if (!alive.current) return;
    clearSaved();
    setSaved(true);
    savedTimer.current = setTimeout(() => {
      savedTimer.current = null;
      if (alive.current) setSaved(false);
    }, 2500);
  }, [clearSaved]);

  const apply = useCallback((next: LanguageSnapshot) => {
    if (!alive.current || next.revision < current.current.revision) return;
    current.current = next;
    // Static resources make this update synchronous; no resource HTTP requests.
    void i18n.changeLanguage(next.resolvedLanguage);
    document.documentElement.lang = next.resolvedLanguage;
    updateSnapshot(next);
  }, []);

  const reload = useCallback(async () => {
    clearSaved();
    if (!api) {
      if (current.current.revision < 0) apply(fallback);
      setError("language.loadFailed");
      setReady(true);
      return;
    }
    try {
      const next = await readSnapshot(api);
      apply(next);
      uncertain.current = false;
      if (alive.current) setError(null);
    } catch {
      if (current.current.revision < 0) apply(fallback);
      if (alive.current) setError(uncertain.current ? "language.saveUnknown" : "language.loadFailed");
    } finally { if (alive.current) setReady(true); }
  }, [api, apply, clearSaved]);

  useEffect(() => {
    alive.current = true;
    const off = api?.onChanged((next) => { apply(next); });
    void reload();
    return () => {
      alive.current = false;
      if (savedTimer.current !== null) clearTimeout(savedTimer.current);
      savedTimer.current = null;
      off?.();
    };
  }, [api, apply, reload]);

  const setLanguage = useCallback(async (preference: UiLanguage) => {
    if (!api || busy.current || uncertain.current) return;
    if (preference === current.current.preference && preference !== "system") return;
    busy.current = true;
    clearSaved();
    setSaving(true);
    setError(null);
    const before = current.current;
    try {
      apply(await api.set(preference));
      if (current.current.preference === preference) announceSaved();
    } catch {
      // A reply may be lost after persistence. Read authority; never undo it.
      try {
        const actual = await readSnapshot(api);
        apply(actual);
        // An event may have arrived after this read was captured. Judge the
        // newest accepted authority, never a reply rejected as stale by apply.
        const confirmed = current.current;
        if (confirmed.preference === preference && confirmed.revision > before.revision) announceSaved();
        else if (alive.current) setError("language.saveFailed");
      } catch {
        uncertain.current = true;
        if (alive.current) setError("language.saveUnknown");
      }
    } finally {
      busy.current = false;
      if (alive.current) setSaving(false);
    }
  }, [api, apply, clearSaved, announceSaved]);

  return <I18nextProvider i18n={i18n}>
    <Context.Provider value={{ snapshot, saving, error, setLanguage, reload }}>
      {ready ? <><LanguageNotice />{saved && <LanguageSavedNotice />}{children}</> : <div role="status" aria-label="MultiZen" className="h-screen grid place-items-center">MultiZen <span aria-hidden="true">…</span></div>}
    </Context.Provider>
  </I18nextProvider>;
}

function LanguageSavedNotice() {
  const { t } = useTranslation("common");
  return <div role="status" aria-live="polite" aria-atomic="true" className="pointer-events-none fixed bottom-3 right-3 z-[180] rounded-lg bg-slate-900 border border-emerald-500/40 px-3 py-2 text-xs text-emerald-200 shadow-lg">
    {t("language.saved")}
  </div>;
}

function LanguageNotice() {
  const { error, reload } = useLanguage();
  const { t } = useTranslation("common");
  if (!error) return null;
  return <div role="alert" className="fixed bottom-3 left-3 right-3 z-[200] rounded-lg bg-slate-900 border border-amber-500/50 px-4 py-3 text-sm text-amber-100 flex gap-3 items-center">
    <span className="flex-1">{t(error)}</span>
    <button type="button" className="underline shrink-0" onClick={() => void reload()}>{t("language.retry")}</button>
  </div>;
}
