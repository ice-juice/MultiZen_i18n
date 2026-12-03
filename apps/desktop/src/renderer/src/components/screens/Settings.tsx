import { useTranslation } from "react-i18next";
import { useCallback, useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import {
  Boxes,
  Check,
  Chrome,
  Copy,
  DownloadCloud,
  Eye,
  EyeOff,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Zap,
} from "lucide-react";
import { Pill } from "../atoms";
import { LanguageSwitcher } from "./LanguageSwitcher";
import { JevSettingsPanel } from "../automation/JevSettingsPanel";
import type { TFunction } from "i18next";
import { relativeTime } from "../../lib/relativeTime";
import { formatUiError } from "../../i18n/errors";
import { DEFAULT_SEARCH_PROVIDER, SEARCH_PROVIDERS, isSearchProviderId, type SearchProviderId } from "@multizen/types";
import type {
  AppSettings,
  ChromiumStatus,
  EngineUpdateStatus,
  SandboxStatus,
  SystemInfo,
  UpdateStatus,
} from "../../types";

interface Props {
  onOpenProxy?: () => void;
  onImport: () => void;
}

export function Settings({ onImport, onOpenProxy }: Props): JSX.Element {
  const { t, i18n } = useTranslation("settings");
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [proxyNames, setProxyNames] = useState<Record<string, string>>({});
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [copied, setCopied] = useState(false);
  const [tokenCopied, setTokenCopied] = useState(false);
  const [tokenShown, setTokenShown] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);
  const [lastChecked, setLastChecked] = useState<number>(0);
  const [chromiumStatus, setChromiumStatus] = useState<ChromiumStatus | null>(null);
  const [engineUpdateStatus, setEngineUpdateStatus] = useState<EngineUpdateStatus | null>(null);
  const [sandbox, setSandbox] = useState<SandboxStatus | null>(null);
  const [sandboxBusy, setSandboxBusy] = useState(false);
  const [sandboxCmdCopied, setSandboxCmdCopied] = useState(false);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchError, setSearchError] = useState<unknown>(null);
  const [searchUnknown, setSearchUnknown] = useState(false);
  const searchWriting = useRef(false);

  useEffect(() => {
    if (!window.multizen) return;
    void window.multizen.settings.get().then(setSettings);
    void window.multizen.network?.list().then(items => setProxyNames(Object.fromEntries(items.map(p => [p.id, p.name])))).catch(() => {});
    void window.multizen.system.info().then(setInfo);
    void window.multizen.update.status().then(setUpdateStatus);
    void window.multizen.update.lastChecked().then(setLastChecked);
    void window.multizen.chromium.status().then(setChromiumStatus);
    void window.multizen.engineUpdate.status().then(setEngineUpdateStatus);
    void window.multizen.sandbox.status().then(setSandbox);
    const offChromium = window.multizen.chromium.onStatus(setChromiumStatus);
    const offEngineUpdate = window.multizen.engineUpdate.onStatus(setEngineUpdateStatus);
    // Refresh "last checked" on every status change too, so a background
    // auto-check updates the label live while Settings is open.
    const offUpdate = window.multizen.update.onStatus((s) => {
      setUpdateStatus(s);
      void window.multizen.update.lastChecked().then(setLastChecked);
    });
    return () => {
      offChromium();
      offEngineUpdate();
      offUpdate();
    };
  }, []);

  async function patch(p: Partial<AppSettings>): Promise<void> {
    if (!settings) return;
    const next = await window.multizen.settings.update(p);
    setSettings(next);
  }

  async function refreshSearchDefault(): Promise<void> {
    if (searchWriting.current) return;
    searchWriting.current = true; setSearchBusy(true);
    try {
      const current = await window.multizen.settings.get();
      if (!isSearchProviderId(current.defaultSearchProvider)) throw { errorCode: "SEARCH_DEFAULT_LOAD_FAILED" };
      setSettings(previous => previous ? { ...previous, defaultSearchProvider: current.defaultSearchProvider } : previous);
      setSearchUnknown(false); setSearchError(null);
    } catch (cause) { setSearchUnknown(true); setSearchError(cause); }
    finally { searchWriting.current = false; setSearchBusy(false); }
  }

  async function changeSearchDefault(provider: SearchProviderId): Promise<void> {
    if (!settings || searchWriting.current || provider === settings.defaultSearchProvider) return;
    searchWriting.current = true; setSearchBusy(true); setSearchError(null);
    try {
      const next = await window.multizen.settings.update({ defaultSearchProvider: provider });
      if (!isSearchProviderId(next.defaultSearchProvider)) throw { errorCode: "SEARCH_DEFAULT_LOAD_FAILED" };
      setSettings(previous => previous ? { ...previous, defaultSearchProvider: next.defaultSearchProvider } : previous);
      setSearchUnknown(false);
    } catch (cause) {
      setSearchError(cause);
      try {
        const current = await window.multizen.settings.get();
        if (!isSearchProviderId(current.defaultSearchProvider)) throw { errorCode: "SEARCH_DEFAULT_LOAD_FAILED" };
        setSettings(previous => previous ? { ...previous, defaultSearchProvider: current.defaultSearchProvider } : previous);
        setSearchUnknown(false);
      } catch { setSearchUnknown(true); }
    } finally { searchWriting.current = false; setSearchBusy(false); }
  }

  async function checkForUpdates(): Promise<void> {
    await window.multizen.update.check();
    setLastChecked(await window.multizen.update.lastChecked());
  }

  async function checkEngineForUpdates(): Promise<void> {
    // install() = check + stage the newer version (applies on next launch).
    setEngineUpdateStatus(await window.multizen.engineUpdate.install());
  }

  async function runSandboxSetup(): Promise<void> {
    setSandboxBusy(true);
    try {
      setSandbox(await window.multizen.sandbox.setup());
    } finally {
      setSandboxBusy(false);
    }
  }

  function copyMcpUrl(): void {
    if (!info?.mcpHttpUrl) return;
    navigator.clipboard.writeText(info.mcpHttpUrl);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  }

  function copyMcpToken(): void {
    if (!info?.mcpAuthToken) return;
    navigator.clipboard.writeText(info.mcpAuthToken);
    setTokenCopied(true);
    window.setTimeout(() => setTokenCopied(false), 1500);
  }

  if (!settings) {
    return (
      <div className="flex-1 overflow-auto p-8">
        <div className="max-w-[720px] mx-auto text-[13px] text-slate-500">{t("loading")}</div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-auto" style={{ padding: "24px 32px" }}>
      <div className="max-w-[720px] mx-auto">
        <div className="text-lg font-bold tracking-tight text-slate-100 mb-1.5">{t("title")}</div>
        <div className="text-[13px] text-slate-500 mb-5">
          {t("description")}
        </div>

        <div className="mb-4"><LanguageSwitcher /></div>
        <section className="rounded-xl border border-white/10 p-4 mb-4 text-xs text-slate-400">
          <p className="font-medium text-slate-200 mb-1">{t("network.title")}</p>
          <p>{t("network.description")}</p>
          <p className="mt-2 break-all">{settings.appProxyMode === "xray" ? t("proxy:xray.useInstance") : settings.appProxyMode === "catalog" ? `${t("proxy:manager.programCatalog")} · ${proxyNames[settings.appProxyId] ?? t("proxy:manager.missingProxy")}` : settings.appProxyMode === "manual" ? settings.appProxyUrl : settings.appProxyMode === "direct" ? t("proxy:manager.direct") : t("network.system")}</p>
          <button type="button" onClick={onOpenProxy} className="mt-3 rounded-lg bg-purple-500/20 px-3 py-2 text-purple-200">{t("proxy:manager.openManager")}</button>
        </section>

        <LifecycleSettings
          closeToTray={settings.closeToTray}
          onCloseToTraySaved={(enabled) => setSettings((current) => current ? { ...current, closeToTray: enabled } : current)}
        />

        <Row
          icon={<Zap size={16} strokeWidth={1.5} />}
          title={t("mcp.title")}
          desc={t("mcp.description")}
        >
          <div className="flex gap-2 items-center flex-wrap">
            <Pill kind={info?.mcpHttpUrl ? "running" : "idle"} dot={!!info?.mcpHttpUrl}>
              {info?.mcpHttpUrl ? t("mcp.running" , { port: settings.mcpHttpPort }) : t("off")}
            </Pill>

            {info?.mcpHttpUrl && (
              <div
                className="flex-1 min-w-[260px] flex items-center gap-2"
                style={{
                  padding: "8px 12px",
                  borderRadius: 10,
                  background: "rgba(255,255,255,0.03)",
                  boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.06)",
                }}
              >
                <span className="flex-1 mono text-[12px] text-slate-300 truncate">
                  {info.mcpHttpUrl}
                </span>
                <button
                  type="button"
                  onClick={copyMcpUrl}
                  className="text-purple-400 hover:text-purple-300 transition-colors"
                  aria-label={t("copyUrl")}
                >
                  {copied ? <Check size={13} /> : <Copy size={13} />}
                </button>
              </div>
            )}
          </div>

          {info?.mcpAuthToken && (
            <div className="mt-2">
              <div className="text-[11px] text-slate-500 mb-1">
                {t("mcp.tokenHint")}
              </div>
              <div
                className="flex items-center gap-2"
                style={{
                  padding: "8px 12px",
                  borderRadius: 10,
                  background: "rgba(255,255,255,0.03)",
                  boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.06)",
                }}
              >
                <span className="flex-1 mono text-[12px] text-slate-300 truncate">
                  {tokenShown ? info.mcpAuthToken : "•".repeat(24)}
                </span>
                <button
                  type="button"
                  onClick={() => setTokenShown((v) => !v)}
                  className="text-slate-400 hover:text-slate-200 transition-colors"
                  aria-label={tokenShown ? t("hideToken") : t("revealToken")}
                >
                  {tokenShown ? <EyeOff size={13} /> : <Eye size={13} />}
                </button>
                <button
                  type="button"
                  onClick={copyMcpToken}
                  className="text-purple-400 hover:text-purple-300 transition-colors"
                  aria-label={t("copyToken")}
                >
                  {tokenCopied ? <Check size={13} /> : <Copy size={13} />}
                </button>
              </div>
            </div>
          )}

          <label className="flex items-center gap-2.5 mt-3 text-[12px] text-slate-400 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.mcpHttpEnabled}
              onChange={(e) => void patch({ mcpHttpEnabled: e.target.checked })}
              className="w-3.5 h-3.5 rounded accent-purple-500"
            />
            {t("mcp.autoStart")}
          </label>
        </Row>

        <JevSettingsPanel />

        <Row icon={<Search size={16} strokeWidth={1.5} />} title={t("search.title")} desc={t("search.description")}>
          <label className="flex flex-col gap-2 text-[12px] text-slate-400">
            <span>{t("search.label")}</span>
            <select value={searchUnknown ? "unknown" : settings.defaultSearchProvider ?? DEFAULT_SEARCH_PROVIDER} disabled={searchBusy || searchUnknown}
              onChange={event => { if (isSearchProviderId(event.target.value)) void changeSearchDefault(event.target.value); }}
              className="h-9 w-full max-w-[260px] rounded-lg bg-[#1d1d25] px-2.5 text-slate-200 disabled:opacity-50">
              {searchUnknown && <option value="unknown" disabled>{t("search.unknown")}</option>}
              {SEARCH_PROVIDERS.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
            </select>
          </label>
          {searchBusy && <p role="status" className="mt-2 text-[11px] text-slate-500">{t("search.saving")}</p>}
          {searchError !== null && <div role="alert" className="mt-2 space-y-1 text-[11px] text-amber-300">
            <p>{formatUiError(searchError, t)}</p>
            <button type="button" disabled={searchBusy} className="btn-ghost rounded px-2 py-1" onClick={() => void refreshSearchDefault()}>{t("search.refresh")}</button>
          </div>}
        </Row>

        <Row
          icon={<Chrome size={16} strokeWidth={1.5} />}
          title={t("engine.title")}
          desc={t("engine.description")}
        >
          <div className="grid gap-2 sm:grid-cols-2">
            {engineOptions.map((option) => {
              const selected = settings.browserEngine === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => void patch({ browserEngine: option.value })}
                  className="text-left p-3 rounded-lg transition-colors"
                  style={{
                    boxShadow: selected
                      ? "inset 0 0 0 1px rgba(168,85,247,0.45)"
                      : "inset 0 0 0 1px rgba(255,255,255,0.07)",
                    background: selected ? "rgba(168,85,247,0.08)" : "rgba(255,255,255,0.025)",
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-medium text-slate-100">{option.label}</span>
                    {selected && <Pill kind="running">{t("engine.active")}</Pill>}
                  </div>
                  <div className="text-[11px] text-slate-500 mt-1 leading-relaxed">
                    {t(option.description)}
                  </div>
                </button>
              );
            })}
          </div>

          <div className="mt-3 flex items-center gap-2.5 flex-wrap">
            <span className="text-[12px] text-slate-400">
              {chromiumStatus?.kind === "ready"
                ? t("engine.installed", { version: chromiumStatus.version })
                : t("engine.missing")}
            </span>
            <button
              type="button"
              className="btn-secondary px-3 py-[7px] text-[12px] rounded-[9px] inline-flex items-center gap-1.5"
              onClick={() => void checkEngineForUpdates()}
              disabled={
                engineUpdateStatus?.kind === "checking" ||
                engineUpdateStatus?.kind === "downloading"
              }
            >
              <RefreshCw
                size={12}
                className={
                  engineUpdateStatus?.kind === "checking" ||
                  engineUpdateStatus?.kind === "downloading"
                    ? "animate-spin"
                    : ""
                }
              />
              {t("updates.check")}
            </button>
            <span className="text-[12px] text-slate-400">
              {engineUpdateLabel(engineUpdateStatus, t)}
            </span>
          </div>
          <label className="flex items-center gap-2.5 mt-3 text-[12px] text-slate-400 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.engineAutoUpdate}
              onChange={(e) => void patch({ engineAutoUpdate: e.target.checked })}
              className="w-3.5 h-3.5 rounded accent-purple-500"
            />
            {t("engine.autoUpdate")}
          </label>
        </Row>

        {sandbox && sandbox.state !== "n/a" && sandbox.state !== "not-restricted" && (
          <Row
            icon={<ShieldAlert size={16} strokeWidth={1.5} />}
            title={t("sandbox.title")}
            desc={t("sandbox.description")}
          >
            <div className="flex items-center gap-2.5 flex-wrap">
              {sandbox.state === "active" ? (
                <Pill kind="running" dot>
                  {t("sandbox.on")}
                </Pill>
              ) : (
                <>
                  <Pill kind="idle">
                    {sandbox.state === "declined"
                      ? t("sandbox.declined")
                      : sandbox.state === "unsupported"
                        ? t("sandbox.unavailable")
                        : t("sandbox.needsSetup")}
                  </Pill>
                  {sandbox.state !== "unsupported" && (
                    <button
                      type="button"
                      className="btn-secondary px-3 py-[7px] text-[12px] rounded-[9px]"
                      onClick={() => void runSandboxSetup()}
                      disabled={sandboxBusy}
                    >
                      {sandboxBusy ? t("sandbox.settingUp") : t("sandbox.setup")}
                    </button>
                  )}
                </>
              )}
            </div>
            {sandbox.reasonCode && (
              <div className="text-[11px] text-slate-500 mt-2 leading-relaxed">
                {t(sandbox.reasonCode === "downloadFirst" ? "sandbox.downloadFirst" : `sandbox.reason.${sandbox.reasonCode}`, { ns: "native", defaultValue: t("sandbox.unavailable") })}
              </div>
            )}
            {sandbox.manualCommand && (
              <div className="mt-2">
                <div className="text-[11px] text-slate-600 mb-1">{t("sandbox.manual")}</div>
                <div
                  className="flex items-center gap-2"
                  style={{
                    padding: "8px 12px",
                    borderRadius: 10,
                    background: "rgba(255,255,255,0.03)",
                    boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.06)",
                  }}
                >
                  <span className="flex-1 mono text-[12px] text-slate-300 truncate">
                    {sandbox.manualCommand}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(sandbox.manualCommand ?? "");
                      setSandboxCmdCopied(true);
                      window.setTimeout(() => setSandboxCmdCopied(false), 1500);
                    }}
                    className="text-purple-400 hover:text-purple-300 transition-colors"
                    aria-label={t("copyCommand")}
                  >
                    {sandboxCmdCopied ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                </div>
              </div>
            )}
          </Row>
        )}

        <Row
          icon={<Boxes size={16} strokeWidth={1.5} />}
          title={t("archives.title")}
          desc={t("archives.description")}
        >
          <div className="flex gap-2">
            <button
              type="button"
              className="btn-secondary px-3 py-[7px] text-[12px] rounded-[9px]"
              onClick={onImport}
            >
              {t("archives.import")}
            </button>
            <a
              href="https://github.com/ice-juice/MultiZen_i18n#archives"
              target="_blank"
              rel="noopener"
              className="btn-ghost px-3 py-[7px] text-[12px] rounded-[9px]"
            >
              {t("archives.docs")}
            </a>
          </div>
        </Row>

        <Row
          icon={<DownloadCloud size={16} strokeWidth={1.5} />}
          title={t("updates.title")}
          desc={
            info?.platform === "darwin"
              ? t("updates.mac")
              : t("updates.other")
          }
        >
          <div className="flex items-center gap-2.5 flex-wrap">
            <button
              type="button"
              className="btn-secondary px-3 py-[7px] text-[12px] rounded-[9px] inline-flex items-center gap-1.5"
              onClick={() => void checkForUpdates()}
              disabled={updateStatus?.kind === "checking"}
            >
              <RefreshCw
                size={12}
                className={updateStatus?.kind === "checking" ? "animate-spin" : ""}
              />
              {t("updates.check")}
            </button>
            <span className="text-[12px] text-slate-400">{updateLabel(updateStatus, t)}</span>
          </div>
          <div className="text-[11px] text-slate-600 mt-2">
            {t("updates.lastChecked", { time: relativeTime(lastChecked ? new Date(lastChecked).toISOString() : undefined, i18n.resolvedLanguage) })}
          </div>
          <label className="flex items-center gap-2.5 mt-3 text-[12px] text-slate-400 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.autoUpdate}
              onChange={(e) => void patch({ autoUpdate: e.target.checked })}
              className="w-3.5 h-3.5 rounded accent-purple-500"
            />
            {t("updates.autoCheck")}
          </label>
        </Row>

        <Row
          icon={<ShieldCheck size={16} strokeWidth={1.5} />}
          title={t("usage.title")}
          desc={t("usage.description")}
        >
          <label className="flex items-center gap-2.5 text-[12px] text-slate-400 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.usageReporting}
              onChange={(e) => void patch({ usageReporting: e.target.checked })}
              className="w-3.5 h-3.5 rounded accent-purple-500"
            />
            {t("usage.send")}
          </label>
          <div className="text-[11px] text-slate-600 mt-2 leading-relaxed">
            {t("usage.details")}
          </div>
        </Row>

        <Row icon={<Sparkles size={16} strokeWidth={1.5} />} title={t("about")} desc="">
          <div className="mono text-[12px] text-slate-400 leading-relaxed">
            MultiZen v{info?.appVersion ?? "0.0.0"} · {info?.platform ?? "—"} · Electron{" "}
            {electronVersion()}
          </div>
        </Row>
      </div>
    </div>
  );
}

interface StartupState {
  supported: boolean;
  enabled: boolean;
  errorCode?: string;
}

function LifecycleSettings({ closeToTray, onCloseToTraySaved }: {
  closeToTray: boolean;
  onCloseToTraySaved: (enabled: boolean) => void;
}): JSX.Element {
  const { t } = useTranslation("settings");
  const alive = useRef(true);
  const trayLock = useRef(false);
  const startupLock = useRef(false);
  const [trayBusy, setTrayBusy] = useState(false);
  const [trayError, setTrayError] = useState<unknown>(null);
  const [startup, setStartup] = useState<StartupState | null>(null);
  const [startupBusy, setStartupBusy] = useState(true);
  const [startupReadError, setStartupReadError] = useState<unknown>(null);
  const [startupError, setStartupError] = useState<unknown>(null);

  const readStartup = useCallback(async () => {
    if (startupLock.current) return;
    startupLock.current = true;
    setStartupBusy(true);
    setStartupError(null);
    setStartupReadError(null);
    try {
      const next = window.multizen?.startup
        ? await window.multizen.startup.get()
        : { supported: false, enabled: false };
      if (alive.current) {
        setStartup(next);
        if (next.errorCode && next.errorCode !== "STARTUP_UNSUPPORTED") setStartupReadError(next);
      }
    } catch {
      if (alive.current) setStartupReadError({ errorCode: "STARTUP_READ_FAILED" });
    } finally {
      startupLock.current = false;
      if (alive.current) setStartupBusy(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void readStartup();
    return () => { alive.current = false; };
  }, [readStartup]);

  async function changeTray(enabled: boolean): Promise<void> {
    if (trayLock.current) return;
    trayLock.current = true;
    setTrayBusy(true);
    setTrayError(null);
    try {
      const next = await window.multizen.settings.update({ closeToTray: enabled });
      if (alive.current) {
        onCloseToTraySaved(next.closeToTray);
        if (next.closeToTray !== enabled) setTrayError({ errorCode: "SETTINGS_SAVE_FAILED" });
      }
    } catch (error) {
      // A lost response is not proof the disk write failed. Read once, never
      // replay the mutation; keep the last confirmed value if reading fails.
      try {
        const actual = await window.multizen.settings.get();
        if (alive.current) {
          onCloseToTraySaved(actual.closeToTray);
          if (actual.closeToTray !== enabled) setTrayError(error);
        }
      } catch {
        if (alive.current) setTrayError({ errorCode: "SETTINGS_SAVE_FAILED" });
      }
    } finally {
      trayLock.current = false;
      if (alive.current) setTrayBusy(false);
    }
  }

  async function changeStartup(enabled: boolean): Promise<void> {
    if (startupLock.current || !startup?.supported || startupReadError) return;
    startupLock.current = true;
    setStartupBusy(true);
    setStartupError(null);
    try {
      const next = await window.multizen.startup.set(enabled);
      if (alive.current) {
        setStartup(next);
        if (next.errorCode === "STARTUP_READ_FAILED" || next.errorCode === "STARTUP_APPROVAL_REQUIRED") setStartupReadError(next);
        else if (next.errorCode) setStartupError(next);
        else if (next.enabled !== enabled) setStartupError({ errorCode: "STARTUP_READBACK_MISMATCH" });
      }
    } catch {
      try {
        const actual = await window.multizen.startup.get();
        if (alive.current) {
          setStartup(actual);
          if (actual.errorCode) setStartupReadError(actual);
          else if (actual.enabled !== enabled) setStartupError({ errorCode: "STARTUP_WRITE_FAILED" });
        }
      } catch {
        if (alive.current) setStartupReadError({ errorCode: "STARTUP_READ_FAILED" });
      }
    } finally {
      startupLock.current = false;
      if (alive.current) setStartupBusy(false);
    }
  }

  return <Row icon={<Zap size={16} strokeWidth={1.5} />} title={t("lifecycle.title")} desc={t("lifecycle.description")}>
    <div className="space-y-4">
      <div>
        <label className="flex items-center gap-2.5 text-[12px] text-slate-300 cursor-pointer">
          <input type="checkbox" checked={!!closeToTray} disabled={trayBusy}
            onChange={(event) => void changeTray(event.target.checked)} className="w-3.5 h-3.5 rounded accent-purple-500 disabled:opacity-50" />
          {t("lifecycle.closeToTray")}
        </label>
        <p className="text-[11px] text-slate-500 mt-1.5 leading-relaxed">{t("lifecycle.closeToTrayHint")}</p>
        {trayBusy && <p role="status" className="text-[11px] text-slate-400 mt-1">{t("lifecycle.saving")}</p>}
        {trayError != null && <p role="alert" className="text-[11px] text-red-300 mt-1">{formatUiError(trayError, t)}</p>}
      </div>
      <div>
        <label className="flex items-center gap-2.5 text-[12px] text-slate-300 cursor-pointer">
          <input type="checkbox" checked={startup?.enabled ?? false}
            disabled={startupBusy || !startup?.supported || startupReadError != null}
            onChange={(event) => void changeStartup(event.target.checked)} className="w-3.5 h-3.5 rounded accent-purple-500 disabled:opacity-50" />
          {t("lifecycle.startAtLogin")}
        </label>
        <p className="text-[11px] text-slate-500 mt-1.5 leading-relaxed">{t("lifecycle.startAtLoginHint")}</p>
        {startupBusy && <p role="status" className="text-[11px] text-slate-400 mt-1">{t("lifecycle.saving")}</p>}
        {!startupBusy && startup && !startup.supported && <p className="text-[11px] text-slate-500 mt-1">{t("lifecycle.unsupported")}</p>}
        {startupReadError != null && <div className="flex items-center gap-2 mt-1">
          <p role="alert" className="text-[11px] text-red-300">{formatUiError(startupReadError, t)}</p>
          <button type="button" disabled={startupBusy} onClick={() => void readStartup()} className="text-[11px] text-purple-300 underline disabled:opacity-50">{t("lifecycle.retry")}</button>
        </div>}
        {startupError != null && <p role="alert" className="text-[11px] text-red-300 mt-1">{formatUiError(startupError, t)}</p>}
      </div>
    </div>
  </Row>;
}

const engineOptions: Array<{
  value: AppSettings["browserEngine"];
  label: string;
  description: string;
}> = [
  {
    value: "cloakbrowser",
    label: "CloakBrowser",
    description: "engine.cloakbrowser",
  },
  {
    value: "camoufox",
    label: "Camoufox",
    description: "engine.camoufox",
  },
];

function electronVersion(): string {
  // Vite injects nothing useful here; just use a stable string for now.
  return "33";
}

function updateLabel(status: UpdateStatus | null, t: TFunction): string {
  switch (status?.kind) {
    case "checking":
      return t("updates.checking");
    case "up-to-date":
      return t("updates.latest");
    case "available":
      return t("updates.available", { version: status.version });
    case "downloading":
      return t("updates.downloading", { version: status.version, percent: status.percent });
    case "ready":
      return t("updates.ready", { version: status.version });
    case "error":
      return t("updates.failed", { message: formatUiError(status, t) });
    default:
      return "";
  }
}

function engineUpdateLabel(status: EngineUpdateStatus | null, t: TFunction): string {
  switch (status?.kind) {
    case "checking":
      return t("updates.checking");
    case "up-to-date":
      return t("engine.latest");
    case "available":
      return t("updates.available", { version: status.version });
    case "downloading": {
      const pct =
        status.bytesTotal > 0
          ? Math.round((status.bytesReceived / status.bytesTotal) * 100)
          : 0;
      return t("updates.downloading", { version: status.version, percent: pct });
    }
    case "staged":
      return t("engine.staged", { version: status.version });
    case "error":
      return t("updates.failed", { message: formatUiError(status, t) });
    default:
      return "";
  }
}

function Row({
  icon,
  title,
  desc,
  children,
}: {
  icon: ReactNode;
  title: string;
  desc: ReactNode;
  children?: ReactNode;
}): JSX.Element {
  return (
    <div
      className="flex items-start gap-3.5"
      style={{
        padding: "16px 0",
        borderBottom: "1px solid rgba(255,255,255,0.04)",
      }}
    >
      <div
        className="flex items-center justify-center flex-shrink-0"
        style={{
          width: 36,
          height: 36,
          borderRadius: 10,
          background: "rgba(168,85,247,0.10)",
          boxShadow: "inset 0 0 0 1px rgba(168,85,247,0.18)",
          color: "#c084fc",
        }}
      >
        {icon}
      </div>
      <div className="flex-1">
        <div className="text-[13px] font-semibold text-slate-100">{title}</div>
        {desc && (
          <div className="text-[12px] text-slate-500 mt-1 leading-relaxed max-w-[480px]">
            {desc}
          </div>
        )}
        {children && <div className="mt-2.5">{children}</div>}
      </div>
    </div>
  );
}
