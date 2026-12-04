import { useTranslation } from "react-i18next";
import { useEffect, useState, type JSX, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import type { BrowserEngine, ChromiumStatus } from "../types";

/**
 * Slim progress bar shown while a browser ENGINE binary downloads on demand.
 * Both engines may download from Settings or on profile launch. Progress stays
 * visible after navigation, without blocking access to the rest of the app.
 */
const ENGINE_LABEL: Partial<Record<BrowserEngine, string>> = {
  camoufox: "Camoufox",
  cloakbrowser: "CloakBrowser",
};

export function EngineDownloadBanner(): JSX.Element | null {
  const { t } = useTranslation("updates");
  const [states, setStates] = useState<Partial<Record<BrowserEngine, ChromiumStatus>>>({});

  useEffect(() => {
    if (!window.multizen) return;
    let alive = true;
    const changed = new Set<BrowserEngine>();
    const off = window.multizen.engine.onDownloadStatus(({ engine, status }) => {
      changed.add(engine);
      setStates((previous) => ({ ...previous, [engine]: status }));
    });
    for (const engine of ["cloakbrowser", "camoufox"] as const) {
      void window.multizen.engine
        .status(engine)
        .then((status) => {
          if (alive && !changed.has(engine))
            setStates((previous) => ({ ...previous, [engine]: status }));
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
      off();
    };
  }, []);

  return (
    <>
      {(["cloakbrowser", "camoufox"] as const).map((engine) => {
        const status = states[engine];
        if (!status) return null;
        const label = ENGINE_LABEL[engine] ?? engine;

        if (status.kind === "downloading") {
          const pct =
            status.bytesTotal > 0
              ? Math.round((status.bytesReceived / status.bytesTotal) * 100)
              : null;
          return (
            <Bar key={engine}>
              <RefreshCw size={13} className="animate-spin text-purple-300 shrink-0" />
              <span>{t("engine.downloading", { engine: label })}</span>
              {pct !== null && <span className="mono text-[11px] text-slate-400">{pct}%</span>}
              <div className="flex-1" />
            </Bar>
          );
        }

        if (
          status.kind === "fetching-manifest" ||
          status.kind === "extracting" ||
          status.kind === "verifying"
        ) {
          return (
            <Bar key={engine}>
              <RefreshCw size={13} className="animate-spin text-purple-300 shrink-0" />
              <span>{t("engine.preparing", { engine: label })}</span>
              <div className="flex-1" />
            </Bar>
          );
        }

        // ready / missing / error → quiet (a failed download surfaces at launch).
        return null;
      })}
    </>
  );
}

function Bar({ children }: { children: ReactNode }): JSX.Element {
  return (
    <div
      className="flex items-center gap-2 px-4 py-2 text-[12.5px] text-slate-200"
      style={{
        background: "rgba(168,85,247,0.06)",
        boxShadow: "inset 0 0 0 1px rgba(168,85,247,0.14)",
      }}
    >
      {children}
    </div>
  );
}
