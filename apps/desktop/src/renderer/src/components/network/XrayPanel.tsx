import { useEffect, useState, type JSX } from "react";
import { HelpTip } from "../atoms/HelpTip";
import { useTranslation } from "react-i18next";
import type { VlessSummary, XrayState, XrayPreflightResult } from "@multizen/types";
import { networkButton, networkInput } from "./ProxyEditor";
import { VlessEditor } from "./VlessEditor";
import { formatUiError } from "../../i18n/errors";
import { confirm } from "../atoms/Modal";
import { useXrayCapabilities } from "./useXrayCapabilities";
import { XrayCapabilityNotice } from "./XrayCapabilityNotice";
export function XrayPanel({ nodesOnly = false }: { nodesOnly?: boolean }): JSX.Element {
  const { t } = useTranslation("proxy");
  const capability = useXrayCapabilities();
  const [preflight, setPreflight] = useState<"unchecked" | "checking" | "passed" | "failed">("unchecked");
  const [preflightResult, setPreflightResult] = useState<XrayPreflightResult | null>(null);
  const [nodes, setNodes] = useState<VlessSummary[]>([]),
    [instances, setInstances] = useState<
      Array<XrayState & { references: { id: string; name: string }[] }>
    >([]),
    [editor, setEditor] = useState<VlessSummary | "new" | null>(null);
  const [name, setName] = useState(""),
    [proxyId, setProxyId] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<unknown>(null),
    [message, setMessage] = useState("");
  useEffect(() => {
    let alive = true;
    const load = () => {
      if (!window.multizen.xray) return;
      void Promise.all([window.multizen.xray.nodes(), window.multizen.xray.list()])
        .then(([n, i]) => {
          if (alive) {
            setNodes(n);
            setInstances(i);
          }
        })
        .catch((e) => {
          if (alive) setError(e);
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
      <div className="flex justify-between">
        <h2 className="flex items-center gap-1.5 font-medium">{t(nodesOnly ? "xray.nodes" : "xray.instances")}<HelpTip label={t(nodesOnly ? "xray.nodes" : "xray.instances")}>{t(nodesOnly ? "xray.nodeChanges" : "xray.sharedHint")}</HelpTip></h2>
        <button type="button" className={networkButton} onClick={() => setEditor("new")}>
          {t("xray.newNode")}
        </button>
      </div>
      <XrayCapabilityNotice state={capability} />
      {nodesOnly ? (
        <div className="space-y-2">
          {nodes.map((n) => (
            <article
              className="rounded-xl border border-white/10 p-4 space-y-2"
              key={n.id}
              aria-label={n.name}
            >
              <p>
                {n.name}{" "}
                <span className="text-xs text-purple-300">
                  VLESS · {n.vless.transport.toUpperCase()}/{n.vless.security.toUpperCase()}
                </span>
              </p>
              <p className="text-xs text-slate-400">
                {n.host}:{n.port} · {t("xray.revision", { value: n.revision })}
              </p>
              <div className="flex gap-2">
                <button type="button" className={networkButton} onClick={() => setEditor(n)}>
                  {t("manager.edit")}
                </button>
                <button
                  type="button"
                  className={networkButton}
                  disabled={busy || instances.some((i) => i.proxyId === n.id)}
                  onClick={() =>
                    void run(async () => {
                      if (
                        await confirm({
                          title: t("manager.remove"),
                          body: t("manager.confirmRemove", { name: n.name }),
                          destructive: true,
                        })
                      )
                        await window.multizen.xray.deleteNode(n.id, n.revision);
                    })
                  }
                >
                  {t("manager.remove")}
                </button>
              </div>
            </article>
          ))}
        </div>
      ) : (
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
          <div className="grid grid-cols-3 gap-2">
            <input
              aria-label={t("xray.instanceName")}
              className={networkInput}
              placeholder={t("xray.instanceName")}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <select
              aria-label={t("xray.selectNode")}
              className={networkInput}
              value={proxyId}
              onChange={(e) => setProxyId(e.target.value)}
            >
              <option value="">{t("xray.selectNode")}</option>
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className={networkButton}
              disabled={busy || !name.trim() || !proxyId}
              onClick={() =>
                void run(async () => {
                  await window.multizen.xray.create(name, proxyId);
                  setName("");
                })
              }
            >
              {t("xray.create")}
            </button>
          </div>
          {instances.map((i) => (
            <article
              key={i.id}
              aria-label={i.name}
              className="rounded-xl border border-white/10 p-4 space-y-2"
            >
              <div className="flex justify-between">
                <p>
                  {i.name} · <span className="text-xs text-purple-300">{i.nodeName}</span>
                </p>
                <span className="text-xs">{t(`xray.${i.status}`)}</span>
              </div>
              <p className="text-xs text-slate-400">
                {t("xray.consumers", { count: i.consumers.length })}
                {i.pending ? ` · ${t("xray.pending")}` : ""}
              </p>
              <div className="flex flex-wrap gap-2">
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
                      const r = await window.multizen.xray.test(i.id);
                      setMessage(`${i.name}: ${r.geo.ip} · ${r.geo.countryName}`);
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
          ))}
        </>
      )}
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
          onClose={() => setEditor(null)}
          onSaved={() => setEditor(null)}
        />
      )}
    </section>
  );
}
