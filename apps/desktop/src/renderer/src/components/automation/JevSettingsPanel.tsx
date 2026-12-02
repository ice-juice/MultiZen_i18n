import { useCallback, useEffect, useId, useRef, useState, type JSX } from "react";
import { HelpTip } from "../atoms/HelpTip";
import { useTranslation } from "react-i18next";
import { Sparkles } from "lucide-react";
import { formatUiError } from "../../i18n/errors";
import type { MultizenApi } from "../../types";

type JevState = Awaited<ReturnType<MultizenApi["jev"]["status"]>>;
type EditorMethod = Parameters<MultizenApi["jev"]["rulesOpen"]>[0];
const buttonClass = "btn-secondary rounded-lg px-3 py-2 text-[12px] disabled:opacity-40";

/** Local settings/status reads never run a model test or open an editor. */
export function JevSettingsPanel(): JSX.Element {
  const { t, i18n } = useTranslation("settings");
  const inputId = useId();
  const [state, setState] = useState<JevState | null>(null);
  const [key, setKey] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useRef(false);
  const operation = useRef(false);
  const sequence = useRef(0);

  const refresh = useCallback(async () => {
    if (operation.current) return;
    const request = ++sequence.current;
    setLoading(true);
    try {
      if (!window.multizen?.jev) throw { errorCode: "JEV_UNAVAILABLE" };
      const next = await window.multizen.jev.status();
      if (mounted.current && request === sequence.current) {
        setState(next);
        setError(null);
      }
    } catch (cause) {
      if (mounted.current && request === sequence.current) setError(cause);
    } finally {
      if (mounted.current && request === sequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const focus = () => void refresh();
    window.addEventListener("focus", focus);
    const unsubscribe = window.multizen?.jev?.onChanged?.(() => void refresh());
    return () => {
      mounted.current = false;
      ++sequence.current;
      window.removeEventListener("focus", focus);
      unsubscribe?.();
    };
  }, [refresh]);

  async function run(action: () => Promise<void>): Promise<void> {
    if (operation.current) return;
    operation.current = true;
    ++sequence.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    try { await action(); }
    catch (cause) { if (mounted.current) setError(cause); }
    finally {
      operation.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  async function saveKey(): Promise<void> {
    if (!key.trim()) return;
    await run(async () => {
      const next = await window.multizen.jev.saveKey(key.trim());
      if (mounted.current) {
        setState(next);
        setKey("");
        setNotice("keySaved");
      }
    });
  }

  async function deleteKey(): Promise<void> {
    await run(async () => {
      const next = await window.multizen.jev.deleteKey();
      if (mounted.current) {
        setState(next);
        setKey("");
        setNotice("keyDeleted");
      }
    });
  }

  async function test(): Promise<void> {
    await run(async () => {
      const next = await window.multizen.jev.test();
      if (mounted.current) setState(next);
    });
  }

  async function openRules(method: EditorMethod): Promise<void> {
    await run(async () => {
      const result = await window.multizen.jev.rulesOpen(method);
      if (mounted.current) setNotice(result.status === "opened" ? "rules.opened"
        : result.status === "cancelled" ? "rules.cancelled"
        : result.code === "CHOOSER_UNAVAILABLE" ? "rules.chooserUnavailable" : "rules.openFailed");
    });
  }

  async function revealRules(): Promise<void> {
    await run(async () => {
      const result = await window.multizen.jev.rulesReveal();
      const revealed = result && typeof result === "object" && "status" in result && result.status === "revealed";
      if (mounted.current) setNotice(revealed ? "rules.revealed" : "rules.revealFailed");
    });
  }

  async function reloadRules(): Promise<void> {
    await run(async () => {
      const next = await window.multizen.jev.rulesReload();
      if (mounted.current) setState(next);
    });
  }

  const credential = state?.credential;
  const rules = state?.rules;
  const disabled = busy || loading || !state;
  const testResult = credential?.lastTest;
  const checkedTime = testResult && Number.isFinite(Date.parse(testResult.checkedAt))
    ? new Date(testResult.checkedAt).toLocaleString(i18n.resolvedLanguage) : null;
  const credentialLabel = !credential?.configured ? "keyMissing" : credential.readable ? "keyConfigured" : "keyUnreadable";
  const version = (value: string | null | undefined) => value?.includes("sha256:")
    ? value.split("sha256:").at(-1)!.slice(0, 12) : value || t("jev.rules.none");

  return (
    <section className="rounded-xl border border-white/10 p-4 mb-5 text-[12px] text-slate-400" aria-label={t("jev.title")}>
      <h2 className="flex items-center gap-2 text-[14px] font-medium text-slate-100"><Sparkles size={16} />{t("jev.title")}<HelpTip label={t("jev.title")}>{t("jev.description")} {t("jev.network")}</HelpTip></h2>
      {state && !state.network.available && <p className="mt-2 text-amber-300">{t("jev.networkUnavailable")}</p>}
      {loading && !state && <p role="status" className="mt-3">{t("loading")}</p>}
      {state && (
        <div className="mt-4 space-y-4">
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-[11px]">
            <span>{t("jev.model", { model: state.model })}</span>
            <span role="status">{t(`jev.${credentialLabel}`)}</span>
          </div>
          <div>
            <div className="flex items-center gap-1.5 text-slate-300 mb-1.5"><label htmlFor={inputId}>{t(credential?.configured ? "jev.replaceKey" : "jev.apiKey")}</label><HelpTip label={t("jev.apiKey")}>{t("jev.keyHint")}</HelpTip></div>
            <input
              id={inputId}
              type="password"
              value={key}
              onChange={event => setKey(event.target.value)}
              autoComplete="new-password"
              spellCheck={false}
              disabled={busy}
              placeholder={t("jev.keyPlaceholder")}
              className="w-full rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-slate-200 outline-none focus:border-purple-400/50"
            />
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" className={buttonClass} disabled={disabled || !key.trim()} onClick={() => void saveKey()}>{t(credential?.configured ? "jev.saveReplacement" : "jev.saveKey")}</button>
              <button type="button" className={buttonClass} disabled={disabled || !credential?.configured} onClick={() => void deleteKey()}>{t("jev.deleteKey")}</button>
              <button type="button" className={buttonClass} disabled={disabled || !credential?.readable} onClick={() => void test()}>{t("jev.test")}</button><HelpTip label={t("jev.test")}>{t("jev.testHint")}</HelpTip>
            </div>
            {credential?.readable && <p className="mt-2 text-[11px] text-amber-300">{t("jev.testCost")}</p>}
            <p className="mt-2 text-[11px]" role="status">
              {!testResult ? t("jev.notTested") : t(testResult.status === "passed" ? "jev.testPassed" : "jev.testFailed")}
              {checkedTime && ` · ${checkedTime}`}
              {testResult?.status === "failed" && testResult.reasonCode && ` ${formatUiError({ errorCode: testResult.reasonCode }, t)}`}
            </p>
          </div>
          {rules && (
            <div className="border-t border-white/10 pt-4 space-y-3">
              <h3 className="flex items-center gap-1.5 font-medium text-slate-200">{t("jev.rules.title")}<HelpTip label={t("jev.rules.title")}>{t("jev.rules.description")} {t("jev.rules.newJobs")}</HelpTip></h3>
              <details className="rounded-lg border border-white/10 p-3">
                <summary className="cursor-pointer text-slate-300">{t("jev.rules.viewFactory")}</summary>
                <p className="mt-2 text-[11px]">{t("jev.rules.factoryVersion", { version: version(rules.factory_version) })}</p>
                <pre className="mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed" aria-label={t("jev.rules.factoryReadonly")}>{rules.factory_document ?? t("jev.rules.factoryUnavailable")}</pre>
              </details>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={buttonClass} disabled={disabled} onClick={() => void openRules("system_default")}>{t("jev.rules.openDefault")}</button>
                <button type="button" className={buttonClass} disabled={disabled} onClick={() => void openRules("choose_application")}>{t("jev.rules.chooseApplication")}</button>
                <button type="button" className={buttonClass} disabled={disabled} onClick={() => void revealRules()}>{t("jev.rules.reveal")}</button>
                <button type="button" className={buttonClass} disabled={disabled} onClick={() => void reloadRules()}>{t("jev.rules.reload")}</button>
              </div>
              <div className="space-y-1 text-[11px] leading-relaxed" role="status">
                <p>{t(`jev.rules.state.${rules.validation_status}`)}</p>
                <p>{t("jev.rules.sourceVersion", { version: version(rules.source_revision) })}</p>
                <p>{t("jev.rules.acceptedVersion", { version: version(rules.accepted_user_revision) })}</p>
                {rules.using_last_valid && <p className="text-amber-300">{t("jev.rules.lastValid", { version: version(rules.accepted_user_revision) })}</p>}
                {rules.error && <p className="text-amber-300">{formatUiError({ errorCode: rules.error.code }, t)}</p>}
              </div>
            </div>
          )}
        </div>
      )}
      {busy && <p role="status" className="mt-3">{t("jev.working")}</p>}
      {notice && <p role="status" className="mt-3 leading-relaxed">{t(`jev.${notice}`)}</p>}
      {error !== null && <div role="alert" className="mt-3 text-amber-300">
        <p>{formatUiError(error, t)}</p>
        <button type="button" className={`${buttonClass} mt-2`} disabled={busy || loading} onClick={() => void refresh()}>{t("jev.refresh")}</button>
      </div>}
    </section>
  );
}
