import { Select } from "../atoms/Select";
import { HelpTip } from "../atoms/HelpTip";
import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import type { CatalogProxySummary, ProxyUsage } from "@multizen/types";
import type { AppSettings, ProfileSummary, ProxyGeoResult } from "../../types";
import { ProxyEditor, networkInput, networkButton } from "../network/ProxyEditor";
import { confirm } from "../atoms/Modal";
import { formatUiError } from "../../i18n/errors";
import { usePersistedState } from "../../lib/persisted";
import {XrayPanel} from "../network/XrayPanel";
import {XraySelector} from "../network/XraySelector";
import type { AppProxyTestResult } from "../../../../shared/appNetwork";
import { AppProxyTestStatus } from "./AppProxyTestStatus";
import { NetworkDiagnostics } from "../network/NetworkDiagnostics";

type Entry = CatalogProxySummary & { usage: ProxyUsage[] };
type Result = { revision: number; at: number; geo?: ProxyGeoResult; error?: unknown; stale?: boolean };
const recent = new Map<string, Result>();

export function ProxyManagement({ compact = false, initialTab = "catalog" }: { compact?: boolean; initialTab?: "catalog" | "program" | "instances" }): JSX.Element {
  const { t, i18n } = useTranslation("proxy");
  const [tab, setTab] = usePersistedState(compact ? "proxyBootstrapTab" : "proxyTab", initialTab);
  const [items, setItems] = useState<Entry[]>([]);
  const [legacy, setLegacy] = useState<ProfileSummary[]>([]);
  const [query, setQuery] = usePersistedState("proxySearch", "");
  const [type, setType] = usePersistedState("proxyType", "");
  const [status, setStatus] = usePersistedState("proxyStatus", "");
  const [usage, setUsage] = usePersistedState("proxyUsage", "");
  const [editor, setEditor] = useState<Entry | "new" | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [, redraw] = useState(0);
  const mounted = useRef(true);
  const load = useCallback(async () => {
    try {
      const [proxies, profiles] = await Promise.all([window.multizen.network.list(), window.multizen.profiles.list()]);
      if (mounted.current) { setItems(proxies); setLegacy(profiles.filter(p => p.proxy && !p.network)); }
    } catch (reason) { if (mounted.current) setError(reason); }
  }, []);
  useEffect(() => {
    mounted.current = true; void load(); const off = window.multizen.network.onChanged(() => void load());
    return () => { mounted.current = false; off(); };
  }, [load]);
  function testState(proxy: Entry): string {
    const test = recent.get(proxy.id);
    return !test ? "untested" : test.revision !== proxy.revision || test.stale ? "stale" : test.error ? "failed" : "success";
  }
  const filtered = items.filter(p => (!query || `${p.name} ${p.host}`.toLowerCase().includes(query.toLowerCase())) && (!type || p.type === type) && (!status || testState(p) === status) && (!usage || (usage === "used" ? p.usage.length > 0 : !p.usage.length)));
  async function test(proxy: Entry): Promise<void> {
    setBusyId(proxy.id); setError(null);
    try { const result = await window.multizen.network.testCatalog(proxy.id); recent.set(proxy.id, { ...result, at: Date.now() }); }
    catch (reason) { recent.set(proxy.id, { revision: proxy.revision, at: Date.now(), error: reason }); }
    finally { if (mounted.current) { setBusyId(null); redraw(n => n + 1); } }
  }
  async function remove(proxy: Entry): Promise<void> {
    if (!await confirm({ title: t("manager.remove"), body: t("manager.confirmRemove", { name: proxy.name }), destructive: true, confirmLabel: t("manager.remove") })) return;
    setBusyId(proxy.id); setError(null);
    try { await window.multizen.network.delete(proxy.id, proxy.revision); recent.delete(proxy.id); await load(); }
    catch (reason) { setError(reason); }
    finally { setBusyId(null); }
  }
  return <div className={compact ? "text-slate-200" : "flex-1 overflow-auto px-8 py-6 text-slate-200"}>
    <div className="max-w-5xl mx-auto space-y-4">
      <h1 className="text-lg font-semibold">{t("manager.title")}</h1>
      <div role="tablist" aria-label={t("manager.title")} className="flex gap-2 border-b border-white/10 pb-3">{(["catalog", "program", "instances"] as const).map(value => <button type="button" role="tab" aria-selected={tab === value} key={value} onClick={() => setTab(value)} className={`${networkButton} ${tab === value ? "bg-purple-500/20 text-purple-200" : ""}`}>{t(`manager.${value}`)}</button>)}</div>
      {!!error && <p role="alert" className="text-sm text-red-400">{formatUiError(error, t)}</p>}
      {tab === "instances"?<XrayPanel/>:tab === "program" ? <ProgramNetworkPanel onNew={() => setEditor("new")} /> : <>
        <div className="flex gap-2 items-center"><input className={`${networkInput} flex-1`} aria-label={t("manager.search")} placeholder={t("manager.search")} value={query} onChange={e => setQuery(e.target.value)} /><button type="button" className={`${networkButton} shrink-0 bg-purple-500/20 text-purple-200`} onClick={() => setEditor("new")}>{t("manager.new")}</button></div>
        <div className="mz-proxy-filters flex flex-wrap gap-2">
          <Select aria-label={t("manager.allTypes")} className={networkButton} value={type} onValueChange={selectedValue => setType(selectedValue)}><option value="">{t("manager.allTypes")}</option>{["http", "https", "socks5"].map(v => <option key={v} value={v}>{v.toUpperCase()}</option>)}</Select>
          <Select aria-label={t("manager.allStatus")} className={networkButton} value={status} onValueChange={selectedValue => setStatus(selectedValue)}><option value="">{t("manager.allStatus")}</option>{["untested", "success", "failed", "stale"].map(v => <option key={v} value={v}>{t(`manager.${v}`)}</option>)}</Select>
          <Select aria-label={t("manager.allUsage")} className={networkButton} value={usage} onValueChange={selectedValue => setUsage(selectedValue)}><option value="">{t("manager.allUsage")}</option><option value="used">{t("manager.inUse")}</option><option value="unused">{t("manager.unused")}</option></Select>
          <button type="button" className={networkButton} onClick={() => { setQuery(""); setType(""); setStatus(""); setUsage(""); }}>{t("manager.reset")}</button>
          <HelpTip label={t("manager.lastTest")}>{t("manager.freshnessInfo")}</HelpTip>
        </div>
        {!filtered.length && <div className="py-10 text-center text-sm text-slate-500"><p>{t(items.length ? "manager.noMatch" : "manager.empty")}</p>{items.length > 0 && <button type="button" className={`${networkButton} mt-3`} onClick={() => { setQuery(""); setType(""); setStatus(""); setUsage(""); }}>{t("manager.clearFilters")}</button>}</div>}
        <div className="space-y-2">{filtered.map(proxy => {
          const last = recent.get(proxy.id); const testStatus = testState(proxy);
          return <article key={proxy.id} className="rounded-xl border border-white/10 p-4" aria-label={proxy.name}>
            <div className="flex justify-between gap-3 flex-wrap"><div className="min-w-0"><h2 className="font-medium text-sm break-words">{proxy.name} <span className="ml-2 text-xs text-purple-300">{proxy.type.toUpperCase()}</span></h2><p className="mt-1 text-xs font-mono text-slate-400 break-all">{proxy.host}:{proxy.port}</p><p className="text-xs text-slate-500 mt-1">{t("manager.authentication")}: {t(proxy.hasAuth ? "manager.authYes" : "manager.authNo")} · {t("manager.usageHint", { count: proxy.usage.length })}</p></div>
              <div className="flex gap-1 items-start"><button type="button" className={networkButton} disabled={!!busyId} onClick={() => void test(proxy)}>{busyId === proxy.id ? t("manager.busy") : t("manager.test")}</button><button type="button" className={networkButton} disabled={!!busyId} onClick={() => setEditor(proxy)}>{t("manager.edit")}</button><button type="button" className={networkButton} disabled={!!busyId || proxy.usage.length > 0} onClick={() => void remove(proxy)}>{t("manager.remove")}</button></div>
            </div>
            <div className="mt-2 text-xs text-slate-400" aria-live="polite">{t("manager.lastTest")}: {t(`manager.${testStatus}`)} {last && new Date(last.at).toLocaleTimeString(i18n.resolvedLanguage)}{last?.geo && testStatus === "success" && <span className="ml-2 text-emerald-400">{last.geo.ip} · {last.geo.countryName} · {t("manager.ms", { value: last.geo.latencyMs ?? 0 })}</span>}{last?.error && testStatus === "failed" ? <p className="text-red-400 mt-1">{formatUiError(last.error, t)}</p> : null}</div>
            {proxy.usage.length > 0 && <details className="mt-2 text-xs text-slate-500"><summary className="cursor-pointer">{t("manager.usedBy")}</summary><ul className="mt-1 space-y-1">{proxy.usage.map((u, index) => <li key={`${u.kind}-${u.id}-${index}`}>{u.name || t("manager.busy")} · {t(u.role === "upstream" ? "manager.upstream" : "manager.exit")}</li>)}</ul></details>}
            <div className="mt-3"><NetworkDiagnostics request={{ scope: "catalog", proxyId: proxy.id, target: "connectivity" }} /></div>
          </article>;
        })}</div>
        {legacy.length > 0 && <section className="border-t border-white/10 pt-4"><h2 className="text-sm font-medium mb-2">{t("manager.legacyList")}</h2>{legacy.map(profile => <div key={profile.id} className="flex items-center justify-between gap-2 py-2 text-xs"><span>{profile.name} · {profile.proxy?.host}:{profile.proxy?.port}</span><button type="button" className={networkButton} disabled={!!busyId} onClick={() => { setBusyId(profile.id); void window.multizen.network.adoptProfile(profile.id, profile.name).then(load).catch(setError).finally(() => setBusyId(null)); }}>{t("manager.adopt")}</button></div>)}</section>}

      </>}
      {editor && <ProxyEditor proxy={editor === "new" ? undefined : editor} onClose={() => setEditor(null)} onSaved={() => { setEditor(null); void load(); }} />}
    </div>
  </div>;
}

function programRouteKey(settings: AppSettings): string {
  const mode = settings.appProxyMode;
  return JSON.stringify([mode, mode === "xray" ? settings.appXrayInstanceId : mode === "catalog" ? settings.appProxyId : mode === "manual" ? settings.appProxyUrl : ""]);
}

function ProgramNetworkPanel({ onNew }: { onNew(): void }): JSX.Element {
  const { t } = useTranslation("proxy");
  const [mode, setMode] = useState<AppSettings["appProxyMode"]>("system");
  const [id, setId] = useState("");
  const [instanceId,setInstanceId]=useState("");
  const [url, setUrl] = useState("");
  const [catalog, setCatalog] = useState<Entry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState<"saved" | AppProxyTestResult | null>(null);
  const [affected, setAffected] = useState(0);
  const dirtyRef = useRef(false); const generation = useRef(0);
  const savedRoute = useRef<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = async (): Promise<void> => {
      const current = ++generation.current;
      // A save emits network:changed on a separate IPC channel. Its own
      // refresh must not erase the acknowledgement after the reply arrives.
      setMessage(value => value === "saved" ? value : null);
      try {
        const [settings, proxies] = await Promise.all([window.multizen.settings.get(), window.multizen.network.list()]);
        if (!alive || current !== generation.current) return;
        if (savedRoute.current !== null && savedRoute.current !== programRouteKey(settings)) {
          savedRoute.current = null; setMessage(null);
        }
        setCatalog(proxies);
        if (!dirtyRef.current) { setMode(settings.appProxyMode); setId(settings.appProxyId ?? "");setInstanceId(settings.appXrayInstanceId??""); setUrl(settings.appProxyUrl); }
        setLoaded(true);
      } catch (e) { if (alive && current === generation.current) setError(e); }
    };
    void load(); const off = window.multizen.network.onChanged(() => void load());
    return () => { alive = false; generation.current++; off(); };
  }, []);
  function change(): void { dirtyRef.current = true; setDirty(true); generation.current++; savedRoute.current = null; setMessage(null); setError(null); }
  async function save(): Promise<void> {
    setBusy(true); setError(null); savedRoute.current = null; setMessage(null);
    try {
      const saved = await window.multizen.settings.update({ appProxyMode: mode, ...(mode==="xray"?{appXrayInstanceId:instanceId}:mode === "catalog" ? { appProxyId: id } : mode === "manual" ? { appProxyUrl: url } : {}) });
      generation.current++; savedRoute.current = programRouteKey(saved);
      dirtyRef.current = false; setDirty(false); setMessage("saved");
      const profiles = await window.multizen.profiles.list();
      setAffected(profiles.filter(p => p.isRunning && p.networkState?.pending && (p.network?.mode === "app" || (p.network?.mode === "chain" && p.network.upstream.source === "app"))).length);
    } catch (e) { setError(e); } finally { setBusy(false); }
  }
  async function test(): Promise<void> {
    const current = generation.current; setBusy(true); setMessage(null); setError(null);
    try { const result = await window.multizen.settings.testProxy(); if (current === generation.current) setMessage(result); }
    catch (e) { if (current === generation.current) setError(e); } finally { setBusy(false); }
  }
  return <section className="space-y-3">
    <h2 className="flex items-center gap-1.5 text-sm font-medium">{t("manager.program")}<HelpTip label={t("manager.program")}>{t("settings:network.description")} {t("manager.changesNext")}</HelpTip></h2>
    <fieldset disabled={!loaded || busy} className="space-y-3">
      <label className="block text-xs text-slate-400">{t("manager.mode")}<Select aria-label={t("manager.mode")} className={networkInput} value={mode} onValueChange={selectedValue => { change(); setMode(selectedValue as AppSettings["appProxyMode"]); }}><option value="system">{t("settings:network.system")}</option><option value="direct">{t("manager.direct")}</option><option value="catalog">{t("manager.programCatalog")}</option><option value="xray">{t("xray.useInstance")}</option>{mode === "manual" && <option value="manual">{t("manager.legacyApplication")}</option>}</Select></label>
      {mode==="xray"&&<XraySelector value={instanceId} onChange={v=>{change();setInstanceId(v);}}/>}
      {mode === "catalog" && <div className="flex gap-2 items-end"><label className="flex-1 text-xs text-slate-400">{t("manager.selectProxy")}<Select searchable aria-label={t("manager.selectProxy")} className={networkInput} value={id} onValueChange={selectedValue => { change(); setId(selectedValue); }}><option value="">{t("manager.selectProxy")}</option>{catalog.filter(p => !p.hasAuth).map(p => <option value={p.id} key={p.id} data-description={`${p.type.toUpperCase()} · ${p.host}:${p.port}`}>{p.name}</option>)}</Select></label><button type="button" className={networkButton} onClick={onNew}>{t("manager.new")}</button></div>}
      {mode === "manual" && <div className="rounded-lg bg-white/5 p-3 text-xs space-y-2"><p className="font-mono break-all">{url}</p><button type="button" className={networkButton} onClick={() => { setBusy(true); void window.multizen.network.adoptApplication(t("manager.legacyApplication")).then(settings => { setMode(settings.appProxyMode); setId(settings.appProxyId); dirtyRef.current = false; setDirty(false); }).catch(setError).finally(() => setBusy(false)); }}>{t("manager.adopt")}</button></div>}
      <div className="flex gap-2"><button type="button" className={networkButton} disabled={!dirty || (mode === "xray" && !instanceId) || (mode === "catalog" && !catalog.some(p => p.id === id && !p.hasAuth))} onClick={() => void save()}>{t("manager.save")}</button><button type="button" className={networkButton} disabled={dirty} onClick={() => void test()}>{t("settings:network.test")}</button></div>
    </fieldset>
    {dirty && <p className="text-xs text-amber-300">{t("manager.saveBeforeTest")}</p>}
    {message === "saved" && affected > 0 && <p className="text-xs text-amber-300">{t("manager.affectedRunning", { count: affected })}</p>}
    <div aria-live="polite">{busy && <p className="text-xs text-slate-400">{t("manager.busy")}</p>}{!!error && <p role="alert" className="text-xs text-red-400">{formatUiError(error, t)}</p>}{message === "saved" && <p className="text-xs text-emerald-400">{t("manager.updated")}</p>}{message !== null && typeof message === "object" && <AppProxyTestStatus result={message} />}</div>
  </section>;
}
