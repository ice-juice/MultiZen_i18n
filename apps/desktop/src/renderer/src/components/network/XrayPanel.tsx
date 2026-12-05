import { useEffect, useRef, useState, type JSX } from "react";
import { HelpTip } from "../atoms/HelpTip";
import { useTranslation } from "react-i18next";
import type { VlessSummary, XrayState, XrayPreflightResult } from "@multizen/types";
import { networkButton, networkInput } from "./ProxyEditor";
import { VlessEditor } from "./VlessEditor";
import { formatUiError } from "../../i18n/errors";
import { confirm } from "../atoms/Modal";
import { useXrayCapabilities } from "./useXrayCapabilities";
import { XrayCapabilityNotice } from "./XrayCapabilityNotice";
import { NetworkDiagnostics } from "./NetworkDiagnostics";
export function XrayPanel(): JSX.Element {
  const { t } = useTranslation("proxy");
  const capability = useXrayCapabilities();
  const [preflight, setPreflight] = useState<"unchecked" | "checking" | "passed" | "failed">("unchecked");
  const [preflightResult, setPreflightResult] = useState<XrayPreflightResult | null>(null);
  const [exits, setExits] = useState<Record<string, { generation?: string; nodeRevision?: number; ip: string; country: string }>>({});
  const latest = useRef<XrayState[]>([]);
  const [nodes, setNodes] = useState<VlessSummary[]>([]),
    [instances, setInstances] = useState<
      Array<XrayState & { references: { id: string; name: string }[] }>
    >([]),
    [editor, setEditor] = useState<VlessSummary | "new" | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<unknown>(null),
    [message, setMessage] = useState("");
  useEffect(() => {
    let alive = true;
    let revision = 0;
    const load = () => {
      if (!window.multizen.xray) return;
      const current = ++revision;
      void Promise.all([window.multizen.xray.nodes(), window.multizen.xray.list()])
        .then(([n, i]) => {
          if (alive && current === revision) {
            setNodes(n);
            setInstances(i);
            latest.current = i;
          }
        })
        .catch((e) => {
          if (alive && current === revision) setError(e);
        });
    };
    load();
    const off = window.multizen.network.onChanged(load);
    const offX = window.multizen.xray?.onChanged(load);
    return () => {
      alive = false;
      off();
      offX?.();
    };
  }, []);
  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    setMessage("");
    setPreflightResult(null);
    try {
      await action();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-3 border-t border-white/10 pt-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-1.5 font-medium">{t("xray.instances")}<HelpTip label={t("xray.instances")}>{t("xray.sharedHint")}</HelpTip></h2>
        <button type="button" className={networkButton} onClick={() => setEditor("new")}>{t("xray.newInstance")}</button>
      </div>
      <XrayCapabilityNotice state={capability} compact />
      <>
          <button
            type="button"
            disabled={busy || !capability.canRun}
            className={networkButton}
            onClick={() =>
              void run(async () => {
                setPreflight("checking");
                try {
                  const r = await window.multizen.xray.preflight();
                  setPreflight("passed");
                  setPreflightResult(r);
                } catch (failure) {
                  setPreflight("failed");
                  throw failure;
                }
              })
            }
          >
            {t("xray.preflight")}
          </button>
          <p role="status" className="text-xs text-slate-400">{t(`xray.selfCheck.${preflight}`)}</p>
          {!instances.length && <p className="py-8 text-center text-sm text-slate-500">{t("xray.emptyInstances")}</p>}
          {instances.map((i) => { const node = nodes.find(node => node.id === i.proxyId); const exit = exits[i.id]; const fresh = i.status === "ready" && !i.pending && exit && exit.generation === i.generation && exit.nodeRevision === i.nodeRevision; return (
            <article
              key={i.id}
              aria-label={i.name}
              className="rounded-xl border border-white/10 p-4 space-y-2"
            >
              <div className="flex justify-between">
                <p>
                  {i.name}
                </p>
                <span className="text-xs">{t(`xray.${i.status}`)}</span>
              </div>
              {node && <p className="text-xs text-slate-400 break-all">{node.host}:{node.port} · VLESS {node.vless.transport.toUpperCase()}/{node.vless.security.toUpperCase()}</p>}
              {i.status === "ready" && <p className={`text-xs ${fresh ? "text-emerald-300" : "text-slate-500"}`}>{fresh ? t("xray.exitVerified", { ip: exit.ip, country: exit.country }) : t("xray.exitUntested")}</p>}
              <p className="text-xs text-slate-400">
                {t("xray.consumers", { count: i.consumers.length })}
                {i.pending ? ` · ${t("xray.pending")}` : ""}
              </p>
              {i.consumers.length > 0 && <p className="text-xs text-amber-300">{t("xray.inUseBy", { names: i.consumers.map(c => c.name).join("、") })}</p>}
              <div className="flex flex-wrap gap-2">
                {node && <button type="button" className={networkButton} disabled={busy} onClick={() => setEditor(node)}>{t("xray.editConnection")}</button>}
                {(["enable", "disable", "restart"] as const).map((action) => (
                  <button
                    key={action}
                    type="button"
                    className={networkButton}
                    disabled={
                      busy ||
                      (action !== "disable" && !capability.canRun) ||
                      i.status === "starting" ||
                      i.status === "stopping" ||
                      (action === "enable" && i.status === "ready") ||
                      (action !== "enable" && i.consumers.length > 0)
                    }
                    onClick={() => void run(() => window.multizen.xray.action(i.id, action))}
                  >
                    {t(`xray.${action}`)}
                  </button>
                ))}
                <button
                  type="button"
                  className={networkButton}
                  disabled={busy || !capability.canRun || i.status !== "ready"}
                  onClick={() =>
                    void run(async () => {
                      setExits(previous => { const next = { ...previous }; delete next[i.id]; return next; });
                      const r = await window.multizen.xray.test(i.id);
                      const current = latest.current.find(item => item.id === i.id);
                      if (current?.status === "ready" && current.generation === i.generation && current.nodeRevision === i.nodeRevision && !current.pending) {
                        setExits(previous => ({ ...previous, [i.id]: { generation: i.generation, nodeRevision: i.nodeRevision, ip: r.geo.ip, country: r.geo.countryName } }));
                      }
                    })
                  }
                >
                  {t("manager.test")}
                </button>
                <button
                  type="button"
                  className={networkButton}
                  disabled={busy || i.enabled || i.references.length > 0}
                  onClick={() =>
                    void run(async () => {
                      if (
                        await confirm({
                          title: t("manager.remove"),
                          body: t("manager.confirmRemove", { name: i.name }),
                          destructive: true,
                        })
                      )
                        await window.multizen.xray.delete(i.id);
                    })
                  }
                >
                  {t("manager.remove")}
                </button>
              </div>
              <NetworkDiagnostics disabled={i.status !== "ready"} request={{ scope: "draft", network: { version: 1, mode: "xray", instanceId: i.id }, target: "connectivity" }} />
              <details className="text-xs text-slate-500">
                <summary>{t("xray.details")}</summary>
                <p>
                  {i.port
                    ? `127.0.0.1:${i.port} · PID ${i.pid} · r${i.nodeRevision}`
                    : t("xray.stopped")}
                </p>
                {i.consumers.map((c, index) => (
                  <p key={index}>
                    {c.name} · {t(`xray.consumer_${c.kind}`)}
                  </p>
                ))}
                {i.references.map((r) => (
                  <p key={r.id}>
                    {t("xray.savedReference")}: {r.name}
                  </p>
                ))}
              </details>
              {i.errorCode && (
                <p className="text-xs text-red-400">
                  {formatUiError({ errorCode: i.errorCode }, t)}
                </p>
              )}
            </article>
          ); })}
        </>
      {nodes.some(node => !instances.some(instance => instance.proxyId === node.id)) && <details className="border-t border-white/10 pt-3 text-xs text-slate-400">
        <summary>{t("xray.unassigned")}</summary>
        <div className="mt-3 space-y-2">{nodes.filter(node => !instances.some(instance => instance.proxyId === node.id)).map(node => <div key={node.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white/[0.03] p-3">
          <span>{node.name} · {node.host}:{node.port}</span><div className="flex gap-2">
            <button type="button" className={networkButton} disabled={busy} onClick={() => void run(async () => { await window.multizen.xray.create(node.name, node.id); })}>{t("xray.create")}</button>
            <button type="button" className={networkButton} disabled={busy} onClick={() => setEditor(node)}>{t("manager.edit")}</button>
            <button type="button" className={networkButton} disabled={busy} onClick={() => void run(async () => { if (await confirm({ title: t("manager.remove"), body: t("manager.confirmRemove", { name: node.name }), destructive: true })) await window.multizen.xray.deleteNode(node.id, node.revision); })}>{t("manager.remove")}</button>
          </div>
        </div>)}</div>
      </details>}
      {!!error && (
        <p role="alert" className="text-xs text-red-400">
          {formatUiError(error, t)}
        </p>
      )}
      {message && <p className="text-xs text-emerald-400">{message}</p>}
      {preflightResult && <p className="text-xs text-emerald-400">{t("xray.preflightOk", {
        version: preflightResult.version,
        platform: t(`xray.platformNames.${preflightResult.platform}`, { defaultValue: preflightResult.platform }),
      })}</p>}
      {editor && (
        <VlessEditor
          node={editor === "new" ? undefined : editor}
          createInstance={editor === "new"}
          affectedInstances={editor === "new" ? [] : instances.filter(instance => instance.proxyId === editor.id).map(instance => instance.name)}
          onClose={() => setEditor(null)}
          onSaved={result => { setEditor(null); if (result) setMessage(t(result.instanceReused ? "xray.reusedInstance" : "xray.createdInstance", { name: result.instance.name })); }}
        />
      )}
    </section>
  );
}
