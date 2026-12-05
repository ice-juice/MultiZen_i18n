import { Select } from "../atoms/Select";
import { useEffect, useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import type { AppProxyMode, AppSettings } from "@multizen/settings-store";
import { formatUiError } from "../../i18n/errors";
import type { AppProxyTestResult } from "../../../../shared/appNetwork";
import { AppProxyTestStatus } from "./AppProxyTestStatus";

/** Shared by Settings and the blocking first-run download screen. */
export function AppProxySettings({ initialSettings }: { initialSettings?: Pick<AppSettings, "appProxyMode" | "appProxyUrl"> }): JSX.Element {
  const { t } = useTranslation("settings");
  const [mode, setMode] = useState<AppProxyMode>("system");
  const [url, setUrl] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const [testResult, setTestResult] = useState<AppProxyTestResult | null>(null);

  useEffect(() => {
    let active = true;
    void (initialSettings ? Promise.resolve(initialSettings) : window.multizen.settings.get()).then((settings) => {
      if (!active) return;
      setMode(settings.appProxyMode ?? "system");
      setUrl(settings.appProxyUrl ?? "");
      setLoaded(true);
    }).catch((reason) => { if (active) setError(reason); });
    return () => { active = false; };
  }, []);

  function changed(): void { setDirty(true); setSaved(false); setTestResult(null); setError(null); }
  async function save(): Promise<void> {
    setBusy(true); setError(null); setTestResult(null); setSaved(false);
    try {
      const settings = await window.multizen.settings.update({ appProxyMode: mode, ...(mode === "manual" ? { appProxyUrl: url } : {}) });
      setMode(settings.appProxyMode); setUrl(settings.appProxyUrl);
      setDirty(false); setSaved(true);
    } catch (reason) { setError(reason); }
    finally { setBusy(false); }
  }
  async function test(): Promise<void> {
    setBusy(true); setError(null); setTestResult(null); setSaved(false);
    try { setTestResult(await window.multizen.settings.testProxy()); }
    catch (reason) { setError(reason); }
    finally { setBusy(false); }
  }

  return (
    <section className="rounded-xl border border-white/10 bg-white/[0.02] p-4 mb-4 text-[12px]">
      <h3 className="font-semibold text-slate-200 mb-1">{t("network.title")}</h3>
      <p className="text-slate-400 mb-3">{t("network.description")}</p>
      <fieldset disabled={!loaded || busy} className="space-y-3">
        <label className="block text-slate-300">
          {t("network.mode")}
          <Select aria-label={t("network.mode")} value={mode}
            onValueChange={(nextValue) => { setMode(nextValue as AppProxyMode); changed(); }}
            className="block w-full mt-1 rounded-lg border border-white/10 bg-slate-900 p-2">
            <option value="system">{t("network.system")}</option>
            <option value="direct">{t("network.direct")}</option>
            <option value="manual">{t("network.manual")}</option>
          </Select>
        </label>
        {mode === "manual" && <label className="block text-slate-300">
          {t("network.url")}
          <input aria-label={t("network.url")} value={url} autoComplete="off" spellCheck={false}
            placeholder="http://127.0.0.1:7890"
            onChange={(event) => { setUrl(event.target.value); changed(); }}
            className="block w-full mt-1 rounded-lg border border-white/10 bg-slate-900 p-2 font-mono" />
          <span className="block mt-1 text-slate-500">{t("network.urlHint")}</span>
        </label>}
        <div className="flex gap-2 flex-wrap">
          <button type="button" disabled={!dirty || (mode === "manual" && !url.trim())}
            onClick={() => void save()} className="rounded-lg bg-purple-500/20 text-purple-200 px-3 py-2 disabled:opacity-40">
            {t("network.save")}
          </button>
          <button type="button" disabled={dirty} onClick={() => void test()}
            className="rounded-lg bg-white/5 text-slate-300 px-3 py-2 disabled:opacity-40">{t("network.test")}</button>
        </div>
      </fieldset>
      <p className="text-slate-500 mt-2">{t("network.hint")}</p>
      <div aria-live="polite" className="mt-2">
        {busy && <p className="text-slate-400">{t("network.busy")}</p>}
        {saved && <p className="text-emerald-400">{t("network.saved")}</p>}
        {testResult !== null && <AppProxyTestStatus result={testResult} />}
        {!!error && <p role="alert" className="text-red-400">{formatUiError(error, t)}</p>}
      </div>
    </section>
  );
}
