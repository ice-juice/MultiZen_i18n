import { useEffect, useRef, useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import { Download, Upload, RefreshCw } from "lucide-react";
import type { KernelTransferStatus } from "@multizen/types";
import type { TFunction } from "i18next";
import type { BrowserEngine, ChromiumStatus, EngineUpdateStatus } from "../../types";
import { formatUiError } from "../../i18n/errors";

const engines = [
  { value: "cloakbrowser", label: "CloakBrowser", description: "engine.cloakbrowser" },
  { value: "camoufox", label: "Camoufox", description: "engine.camoufox" },
] as const;

interface Props {
  defaultEngine: BrowserEngine;
  onSelect: (engine: BrowserEngine) => Promise<void>;
  onOpenProxy?: () => void;
}

export function EngineManagement({ defaultEngine, onSelect, onOpenProxy }: Props): JSX.Element {
  const { t } = useTranslation("settings");
  const [statuses, setStatuses] = useState<Partial<Record<BrowserEngine, ChromiumStatus>>>({});
  const [readErrors, setReadErrors] = useState<Partial<Record<BrowserEngine, boolean>>>({});
  const [pending, setPending] = useState<Partial<Record<BrowserEngine, boolean>>>({});
  const [transfers, setTransfers] = useState<Partial<Record<BrowserEngine, KernelTransferStatus>>>({});
  const [transferPending, setTransferPending] = useState<Partial<Record<BrowserEngine, boolean>>>({});
  const [transferErrors, setTransferErrors] = useState<Partial<Record<BrowserEngine, unknown>>>({});
  const transferLocks = useRef(new Set<BrowserEngine>());
  const [update, setUpdate] = useState<EngineUpdateStatus | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [selectionBusy, setSelectionBusy] = useState(false);
  const [selectionError, setSelectionError] = useState<unknown>(null);
  const downloads = useRef(new Set<BrowserEngine>());
  const revisions = useRef({ cloakbrowser: 0, camoufox: 0 });
  const updating = useRef(false);
  const selecting = useRef(false);
  const alive = useRef(false);

  async function read(engine: BrowserEngine): Promise<void> {
    const revision = revisions.current[engine];
    setReadErrors((prev) => ({ ...prev, [engine]: false }));
    try {
      const status = await window.multizen.engine.status(engine);
      // An initial snapshot must not overwrite newer progress received via IPC.
      if (alive.current && revisions.current[engine] === revision) {
        setStatuses((prev) => ({ ...prev, [engine]: status }));
      }
    } catch {
      if (alive.current && revisions.current[engine] === revision) {
        setReadErrors((prev) => ({ ...prev, [engine]: true }));
      }
    }
  }

  useEffect(() => {
    alive.current = true;
    const off = window.multizen.engine.onDownloadStatus(({ engine, status }) => {
      revisions.current[engine]++;
      setReadErrors((prev) => ({ ...prev, [engine]: false }));
      setStatuses((prev) => ({ ...prev, [engine]: status }));
    });
    const transferChanged = new Set<BrowserEngine>();
    const offTransfer = window.multizen.engine.onTransferStatus(({ engine, status }) => {
      transferChanged.add(engine);
      setTransfers(previous => ({ ...previous, [engine]: status }));
    });
    for (const engine of engines) {
      void window.multizen.engine.transferStatus(engine.value).then(status => {
        if (alive.current && !transferChanged.has(engine.value)) setTransfers(previous => ({ ...previous, [engine.value]: status }));
      }).catch(() => {});
    }
    let updateChanged = false;
    const offUpdate = window.multizen.engineUpdate.onStatus((status) => {
      updateChanged = true;
      setUpdate(status);
    });
    void window.multizen.engineUpdate
      .status()
      .then((status) => {
        if (alive.current && !updateChanged) setUpdate(status);
      })
      .catch(() => {});
    for (const engine of engines) void read(engine.value);
    return () => {
      alive.current = false;
      off();
      offTransfer();
      offUpdate();
    };
  }, []);

  async function download(engine: BrowserEngine): Promise<void> {
    if (downloads.current.has(engine)) return;
    downloads.current.add(engine);
    revisions.current[engine]++;
    setPending((prev) => ({ ...prev, [engine]: true }));
    try {
      const status = await window.multizen.engine.download(engine);
      if (alive.current) setStatuses((prev) => ({ ...prev, [engine]: status }));
    } catch {
      if (alive.current)
        setStatuses((prev) => ({ ...prev, [engine]: { kind: "error", message: "" } }));
    } finally {
      downloads.current.delete(engine);
      if (alive.current) setPending((prev) => ({ ...prev, [engine]: false }));
    }
  }

  async function select(engine: BrowserEngine): Promise<void> {
    if (selecting.current) return;
    selecting.current = true;
    setSelectionBusy(true);
    setSelectionError(null);
    try {
      await onSelect(engine);
    } catch (error) {
      if (alive.current) setSelectionError(error);
    } finally {
      selecting.current = false;
      if (alive.current) setSelectionBusy(false);
    }
  }

  async function transfer(engine: BrowserEngine, action: "exportPackage" | "importPackage"): Promise<void> {
    if (transferLocks.current.has(engine)) return;
    transferLocks.current.add(engine); setTransferPending(previous => ({ ...previous, [engine]: true }));
    setTransferErrors(previous => ({ ...previous, [engine]: undefined }));
    try {
      const result = await window.multizen.engine[action](engine);
      if (!result.cancelled) await read(engine);
    } catch (error) {
      if (alive.current) setTransferErrors(previous => ({ ...previous, [engine]: error }));
    } finally {
      transferLocks.current.delete(engine);
      if (alive.current) setTransferPending(previous => ({ ...previous, [engine]: false }));
    }
  }

  async function checkUpdate(): Promise<void> {
    if (updating.current) return;
    updating.current = true;
    setUpdateBusy(true);
    try {
      const status = await window.multizen.engineUpdate.install();
      if (alive.current) setUpdate(status);
    } catch {
      if (alive.current) setUpdate({ kind: "error", message: "" });
    } finally {
      updating.current = false;
      if (alive.current) setUpdateBusy(false);
    }
  }

  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        {engines.map(({ value, label, description }) => {
          const status = statuses[value];
          const selected = defaultEngine === value;
          const ready = status?.kind === "ready";
          const transferStatus = transfers[value];
          const transferring = transferPending[value] || transferStatus?.kind === "exporting" || transferStatus?.kind === "importing";
          const downloading =
            pending[value] ||
            (status &&
              ["fetching-manifest", "downloading", "verifying", "extracting"].includes(
                status.kind,
              ));
          const busy = transferring || downloading;
          const failed = status?.kind === "error";
          const version = ready
            ? value === "cloakbrowser" && update?.kind === "staged"
              ? update.version
              : status.version
            : "";
          const updatingEngine =
            value === "cloakbrowser" &&
            (updateBusy || update?.kind === "checking" || update?.kind === "downloading");
          return (
            <section
              key={value}
              aria-label={label}
              className="rounded-lg border border-white/10 bg-white/[0.025] p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-medium text-slate-100">{label}</span>
                {selected && (
                  <span className="rounded px-2 py-0.5 text-[10px] bg-purple-500/15 text-purple-300">
                    {t("engine.active")}
                  </span>
                )}
              </div>
              <p className="mt-1 text-[11px] text-slate-500 leading-relaxed">{t(description)}</p>
              <div
                role="status"
                className={`mt-3 flex items-center gap-2 text-[12px] ${ready ? "text-emerald-300" : "text-amber-300"}`}
              >
                <span
                  aria-hidden="true"
                  className={`h-2 w-2 shrink-0 rounded-full ${ready ? "bg-emerald-400 shadow-[0_0_6px_#34d399]" : "bg-amber-400"}`}
                />
                <span>
                  {readErrors[value]
                    ? t("engine.readFailed")
                    : ready
                      ? t("engine.installed", { version })
                      : installLabel(status, t)}
                </span>
              </div>
              {status?.kind === "downloading" && status.bytesTotal > 0 && (
                <progress
                  aria-label={t("engine.progress", { engine: label })}
                  value={status.bytesReceived}
                  max={status.bytesTotal}
                  className="mt-2 h-1 w-full accent-purple-500"
                />
              )}
              {failed && (
                <p role="alert" className="mt-2 text-[11px] text-amber-300">
                  {status?.kind === "error" && status.errorCode ? formatUiError(status, t) : t("ENGINE_DOWNLOAD_FAILED", { ns: "errors" })}
                </p>
              )}
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {readErrors[value] ? (
                  <button
                    type="button"
                    className="btn-secondary rounded-lg px-3 py-2 text-[12px]"
                    onClick={() => void read(value)}
                  >
                    {t("engine.refreshStatus")}
                  </button>
                ) : (
                  status &&
                  !ready &&
                  status.kind !== "dev-system" && (
                    <button
                      type="button"
                      disabled={!!busy}
                      className="btn-secondary inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-[12px] disabled:opacity-50"
                      onClick={() => void download(value)}
                    >
                      {downloading ? (
                        <RefreshCw size={12} className="animate-spin" />
                      ) : (
                        <Download size={12} />
                      )}
                      {downloading
                        ? t("engine.installing")
                        : failed
                          ? t("engine.retryDownload")
                          : t("engine.download")}
                    </button>
                  )
                )}
                {ready && value === "cloakbrowser" && (
                  <button
                    type="button"
                    disabled={!!updatingEngine || !!transferring}
                    onClick={() => void checkUpdate()}
                    className="btn-secondary inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-[12px] disabled:opacity-50"
                  >
                    <RefreshCw size={12} className={updatingEngine ? "animate-spin" : ""} />
                    {t("updates.check")}
                  </button>
                )}
                {!selected && (
                  <button
                    type="button"
                    disabled={selectionBusy}
                    onClick={() => void select(value)}
                    className="btn-ghost rounded-lg px-2 py-2 text-[12px] text-slate-300 disabled:opacity-50"
                  >
                    {t("engine.setDefault")}
                  </button>
                )}
                <button type="button" disabled={!!busy || !!updatingEngine} onClick={() => void transfer(value, "importPackage")}
                  className="btn-secondary inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-[12px] disabled:opacity-50">
                  <Upload size={12} />{t("engine.importPackage")}
                </button>
                {ready && <button type="button" disabled={!!busy || !!updatingEngine} onClick={() => void transfer(value, "exportPackage")}
                  className="btn-secondary inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-[12px] disabled:opacity-50">
                  <Download size={12} />{t("engine.exportPackage")}
                </button>}
                {failed && onOpenProxy && (
                  <button
                    type="button"
                    onClick={onOpenProxy}
                    className="btn-ghost rounded-lg px-2 py-2 text-[12px]"
                  >
                    {t("proxy:manager.openManager")}
                  </button>
                )}
              </div>
              {transferStatus && transferStatus.kind !== "idle" && <p role={transferStatus.kind === "error" ? "alert" : "status"}
                className={`mt-2 break-all text-[11px] ${transferStatus.kind === "error" ? "text-amber-300" : "text-slate-400"}`}>
                {transferLabel(transferStatus, t)}
              </p>}
              {transferErrors[value] != null && transferStatus?.kind !== "error" && <p role="alert" className="mt-2 text-[11px] text-amber-300">{formatUiError(transferErrors[value], t)}</p>}
              {value === "cloakbrowser" && ready && (
                <p className="mt-2 text-[11px] text-slate-400" role="status">
                  {engineUpdateLabel(update, t)}
                </p>
              )}
            </section>
          );
        })}
      </div>
      {selectionError !== null && (
        <p role="alert" className="mt-2 text-[11px] text-amber-300">
          {formatUiError(selectionError, t)}
        </p>
      )}
    </>
  );
}

function transferLabel(status: KernelTransferStatus, t: TFunction): string {
  if (status.kind === "exported") return t("engine.exported", { file: status.fileName });
  if (status.kind === "imported") return t("engine.imported", { version: status.version });
  if (status.kind === "error") return formatUiError(status, t);
  if (status.kind === "idle") return "";
  if (status.kind === "exporting" && status.phase === "reading") return t("engine.exportReading", { megabytes: Math.floor(status.completedBytes / 1024 ** 2) });
  const text = status.kind === "exporting" ? t("engine.exporting") : status.phase === "confirming" ? t("engine.confirmingImport") : t("engine.importing");
  return status.totalBytes > 0 ? `${text} ${Math.min(100, Math.round(status.completedBytes / status.totalBytes * 100))}%` : text;
}

function installLabel(status: ChromiumStatus | undefined, t: TFunction): string {
  switch (status?.kind) {
    case "missing":
      return t("engine.missing");
    case "error":
      return status.errorCode ? t("engine.unavailable") : t("engine.failed");
    case "fetching-manifest":
      return t("engine.resolving");
    case "downloading":
      return status.bytesTotal > 0
        ? t("engine.downloading", {
            percent: Math.min(100, Math.round((status.bytesReceived / status.bytesTotal) * 100)),
          })
        : t("engine.installing");
    case "verifying":
      return t("engine.verifying");
    case "extracting":
      return t("engine.extracting");
    case "dev-system":
      return t("engine.devSystem");
    default:
      return t("engine.loading");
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
    case "downloading":
      return t("updates.downloading", {
        version: status.version,
        percent:
          status.bytesTotal > 0 ? Math.round((status.bytesReceived / status.bytesTotal) * 100) : 0,
      });
    case "staged":
      return t("engine.staged", { version: status.version });
    case "error":
      return t("updates.failed", { message: formatUiError(status, t) });
    default:
      return "";
  }
}
