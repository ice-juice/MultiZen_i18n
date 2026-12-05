import { Select } from "../atoms/Select";
import { useEffect, useRef, useState, type JSX } from "react";
import { HelpTip } from "../atoms/HelpTip";
import { useTranslation } from "react-i18next";
import type { CatalogProxySummary, ProfileNetwork, ProfileNetworkState, NetworkRouteSummary, ProxyConfig } from "@multizen/types";
import { ProxyEditor, networkInput, networkButton } from "./ProxyEditor";
import { formatUiError } from "../../i18n/errors";
import type { ProxyGeoResult } from "../../types";
import {XraySelector} from "./XraySelector";
import { NetworkDiagnostics } from "./NetworkDiagnostics";

export function routeText(route: NetworkRouteSummary, start: string, end: string): string {
  return [start, ...route.hops.map(p => p.name ? `${p.name} (${p.type.toUpperCase()})` : `${p.type.toUpperCase()} ${p.host}:${p.port}`), end].join(" → ");
}
export function incompleteRoute(value?: ProfileNetwork): "instance" | "upstream" | "exit" | undefined {
  if (value?.mode === "xray" && !value.instanceId) return "instance";
  if (value?.mode === "profile" && !value.proxyId) return "exit";
  if (value?.mode === "chain") {
    if (value.upstream.source === "xray" && !value.upstream.instanceId) return "instance";
    if (value.upstream.source === "catalog" && !value.upstream.proxyId) return "upstream";
    if (!value.exitProxyId) return "exit";
  }
}
export function ProfileNetworkSection({ value, onChange, profileId, legacyProxy, onAdopted }: {
  value?: ProfileNetwork; onChange(value: ProfileNetwork): void; profileId?: string; legacyProxy?: ProxyConfig; onAdopted?(value: ProfileNetwork): void;
}): JSX.Element {
  const { t, i18n } = useTranslation("proxy");
  const [catalog, setCatalog] = useState<CatalogProxySummary[]>([]);
  const [preview, setPreview] = useState<NetworkRouteSummary>();
  const [state, setState] = useState<ProfileNetworkState>();
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<{ geo: ProxyGeoResult; label: string; at: number }>();
  const [busy, setBusy] = useState(false);
  const [addFor, setAddFor] = useState<"upstream" | "exit" | null>(null);
  const generation = useRef(0);
  const identity = JSON.stringify(value);
  const missing = incompleteRoute(value);
  const drafts = useRef(new Map<string, ProfileNetwork>());
  const sources = useRef(new Map<string, Extract<ProfileNetwork, { mode: "chain" }>["upstream"]>());
  useEffect(() => {
    if (value) drafts.current.set(value.mode, value);
    if (value?.mode === "chain") sources.current.set(value.upstream.source, value.upstream);
  }, [identity]);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!window.multizen?.network) return;
    let alive = true;
    const load = (): void => { generation.current++; setResult(undefined); void window.multizen.network.list().then(items => { if (alive) { setCatalog(items); setRevision(r => r + 1); } }).catch(e => { if (alive) setError(e); }); };
    load(); const off = window.multizen.network.onChanged(load);
    return () => { alive = false; generation.current++; off(); };
  }, []);
  useEffect(() => {
    if (!window.multizen?.network) return;
    let alive = true; generation.current++; setResult(undefined); setError(null); setPreview(undefined);
    if (value && !missing) void window.multizen.network.preview(value).then(r => { if (alive) setPreview(r); }).catch(e => { if (alive) setError(e); });
    if (profileId) void window.multizen.network.state(profileId).then(r => { if (alive) setState(r); }).catch(e => { if (alive) setError(e); });
    return () => { alive = false; generation.current++; };
  }, [identity, profileId, revision]);

  function selectMode(mode: string): void {
    const saved = drafts.current.get(mode);
    if (saved) { onChange(saved); return; }
    if(mode==="xray")onChange({version:1,mode:"xray",instanceId:""});
    if (mode === "direct" || mode === "app") onChange({ version: 1, mode });
    if (mode === "profile") onChange({ version: 1, mode, proxyId: "" });
    if (mode === "chain") onChange({ version: 1, mode, upstream: { source: "app" }, exitProxyId: "" });
  }
  function selectSource(source: string): void {
    if (value?.mode !== "chain") return;
    onChange({ ...value, upstream: sources.current.get(source) ?? (source === "app" ? { source: "app" } : source === "xray" ? { source: "xray", instanceId: "" } : { source: "catalog", proxyId: "" }) });
  }
  function select(id: string, role: "exit" | "upstream"): void {
    if (value?.mode === "profile") onChange({ ...value, proxyId: id });
    if (value?.mode === "chain") onChange(role === "exit" ? { ...value, exitProxyId: id } : { ...value, upstream: { source: "catalog", proxyId: id } });
  }
  function selector(role: "exit" | "upstream", id: string): JSX.Element {
    const eligible = catalog.filter(p => role === "upstream" ? !p.hasAuth : p.type !== "https");
    return <div className="flex items-end gap-2"><label className="flex-1 min-w-0 text-xs text-slate-400">{t(role === "upstream" ? "manager.upstream" : "manager.exit")}<Select searchable aria-label={t(role === "upstream" ? "manager.upstream" : "manager.exit")} className={networkInput} value={id} onValueChange={selectedValue => select(selectedValue, role)}><option value="">{t("manager.selectProxy")}</option>{!!id && !eligible.some(p => p.id === id) && <option value={id} disabled>{t("manager.missingProxy")}</option>}{eligible.map(p => <option key={p.id} value={p.id} data-description={`${p.type.toUpperCase()} · ${p.host}:${p.port}`}>{p.name}</option>)}</Select></label><button type="button" className={networkButton} onClick={() => setAddFor(role)}>{t("manager.new")}</button></div>;
  }
  async function test(kind: "draft" | "saved" | "running"): Promise<void> {
    const captured = generation.current; setBusy(true); setError(null); setResult(undefined);
    try {
      const response = kind === "draft" ? await window.multizen.network.testDraft(value) : kind === "saved" ? await window.multizen.network.testSaved(profileId!) : await window.multizen.network.testRunning(profileId!);
      if (captured === generation.current) {
        if ("stale" in response && response.stale) setError({ errorCode: "NETWORK_RESULT_STALE" });
        else setResult({ geo: response.geo, at: Date.now(), label: t(kind === "draft" ? "manager.testDraft" : kind === "saved" ? "manager.savedRoute" : "manager.runningRoute") });
      }
    } catch (reason) { if (captured === generation.current) setError(reason); }
    finally { setBusy(false); }
  }
  return <div className="space-y-3">
    <label className="block text-xs text-slate-400">{t("manager.mode")}<Select aria-label={t("manager.mode")} className={networkInput} value={value?.mode ?? "legacy"} onValueChange={selectedValue => selectMode(selectedValue)}>{!value && <option value="legacy">{t("manager.legacy")}</option>}<option value="direct">{t("manager.direct")}</option><option value="app">{t("manager.app")}</option><option value="profile">{t("manager.single")}</option><option value="chain">{t("manager.chain")}</option><option value="xray">{t("xray.useInstance")}</option></Select></label>
    {value?.mode === "xray" && <XraySelector value={value.instanceId} onChange={instanceId => onChange({ ...value, instanceId })} />}
    {value?.mode === "profile" && selector("exit", value.proxyId)}
    {value?.mode === "chain" && <><label className="block text-xs text-slate-400">{t("manager.chooseSource")}<Select aria-label={t("manager.chooseSource")} className={networkInput} value={value.upstream.source} onValueChange={selectedValue => selectSource(selectedValue)}><option value="app">{t("manager.sourceApp")}</option><option value="catalog">{t("manager.sourceCatalog")}</option><option value="xray">{t("xray.useInstance")}</option></Select></label>{value.upstream.source === "xray" && <XraySelector value={value.upstream.instanceId} onChange={instanceId => onChange({ ...value, upstream: { source: "xray", instanceId } })} />}{value.upstream.source === "catalog" && selector("upstream", value.upstream.proxyId)}{selector("exit", value.exitProxyId)}</>}
    {!value && legacyProxy && profileId && <button type="button" className={networkButton} onClick={() => { setBusy(true); void window.multizen.network.adoptProfile(profileId, `${legacyProxy.type.toUpperCase()} ${legacyProxy.host}:${legacyProxy.port}`).then(p => { if (p.network) { onAdopted?.(p.network); onChange(p.network); } }).catch(setError).finally(() => setBusy(false)); }}>{t("manager.adoptLegacy")}</button>}
    {missing && <p className="text-xs text-slate-400" role="status">{t(`manager.missing_${missing}`)}</p>}
    {preview && <p className="rounded-lg bg-purple-500/10 p-3 text-xs text-purple-200 break-words">{routeText(preview, t("manager.pathEnvironment"), t("manager.pathWebsite"))}</p>}
    {state?.pending && <p className="text-xs text-amber-300">{t("manager.pending")}</p>}
    {state?.running && <p className="text-xs text-slate-400 break-words">{t("manager.runningRoute")}: {routeText(state.running, t("manager.pathEnvironment"), t("manager.pathWebsite"))}</p>}
    <div className="flex flex-wrap gap-2">{value && <button type="button" className={networkButton} disabled={busy || !preview} onClick={() => void test("draft")}>{t("manager.testDraft")}</button>}{profileId && <button type="button" className={networkButton} disabled={busy} onClick={() => void test("saved")}>{t("manager.testSaved")}</button>}{state?.running && <button type="button" className={networkButton} disabled={busy} onClick={() => void test("running")}>{t("manager.testRunning")}</button>}<HelpTip label={t("manager.preview")}>{t("manager.changesNext")} {t("manager.draftOnly")}</HelpTip></div>
    <div aria-live="polite">{busy && <p className="text-xs text-slate-400">{t("manager.busy")}</p>}{!!error && <p role="alert" className="text-xs text-red-400">{formatUiError(error, t)}</p>}{result && <p className="text-xs text-emerald-400">{result.label}: {result.geo.ip} · {[result.geo.city, result.geo.countryName].filter(Boolean).join(", ")} · {t("manager.ms", { value: result.geo.latencyMs ?? 0 })} · {new Date(result.at).toLocaleTimeString(i18n.resolvedLanguage)}</p>}</div>
    {value && <NetworkDiagnostics disabled={!!missing || busy || !preview} request={{ scope: "draft", network: value, target: "connectivity" }} />}
    {state?.running && profileId && <NetworkDiagnostics request={{ scope: "running", profileId, target: "connectivity" }} />}
    {addFor && <ProxyEditor onClose={() => setAddFor(null)} onSaved={proxy => { select(proxy.id, addFor); setCatalog(items => [proxy, ...items]); setAddFor(null); }} />}
  </div>;
}
