import { Select } from "../atoms/Select";
import { useEffect, useRef, useState, type JSX } from "react";
import { HelpTip } from "../atoms/HelpTip";
import { useTranslation } from "react-i18next";
import type { VlessInput, VlessSummary, VlessConfig, XrayCreateResult } from "@multizen/types";
import { Modal } from "../atoms/Modal";
import { networkInput, networkButton } from "./ProxyEditor";
import { formatUiError } from "../../i18n/errors";
import { useXrayCapabilities } from "./useXrayCapabilities";
import { XrayCapabilityNotice } from "./XrayCapabilityNotice";
export function VlessEditor({
  node,
  onClose,
  onSaved,
  createInstance = false,
  affectedInstances = [],
}: {
  node?: VlessSummary;
  onClose(): void;
  onSaved(result?: XrayCreateResult): void;
  createInstance?: boolean;
  affectedInstances?: string[];
}): JSX.Element {
  const { t } = useTranslation("proxy");
  const capability = useXrayCapabilities();
  const [uri, setUri] = useState("");
  const [form, setForm] = useState<VlessInput>({
    type: "vless",
    name: node?.name ?? "",
    host: node?.host ?? "",
    port: node?.port ?? 443,
    uuid: "",
    vless: node?.vless ?? {
      version: 1,
      transport: "tcp",
      security: "tls",
      serverName: "",
      fingerprint: "chrome",
      alpn: [],
      flow: "",
    },
  });
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState("");
  const [independent, setIndependent] = useState(false);
  const [savedInstance, setSavedInstance] = useState<XrayCreateResult>();
  const locked = useRef(false);
  useEffect(()=>{setResult("");setError(null);},[form]);
  const cfg = (patch: Partial<VlessConfig>) =>
    setForm((f) => ({ ...f, vless: { ...f.vless, ...patch } }));
  const field = (label: string, value: string, onChange: (v: string) => void, password = false) => (
    <label className="block text-xs text-slate-400">
      {t(label)}
      <input
        className={networkInput}
        type={password ? "password" : "text"}
        autoComplete={password ? "new-password" : "off"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
  async function save(start = false) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError(null);
    try {
      if (createInstance) {
        const saved = savedInstance ?? await window.multizen.xray.createConfigured(form, independent);
        setSavedInstance(saved);
        if (start) await window.multizen.xray.action(saved.instance.id, "enable");
        onSaved(saved);
      } else {
        await window.multizen.xray.saveNode(form, node?.id, node?.revision);
        onSaved();
      }
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
      locked.current = false;
    }
  }
  return (
    <Modal
      open
      title={<span className="inline-flex items-center gap-1.5">{t(createInstance ? "xray.newInstance" : node ? "xray.editNode" : "xray.newNode")}{node && <HelpTip label={t("xray.editNode")}>{t("xray.nodeChanges")}</HelpTip>}</span>}
      onClose={() => {
        if (!busy) onClose();
      }}
      width={640}
    >
      <div className="max-h-[70vh] overflow-auto p-5 space-y-3">
        <XrayCapabilityNotice state={capability} compact />
        {affectedInstances.length > 0 && <p className="rounded-lg bg-amber-500/10 p-3 text-xs text-amber-200">{t("xray.sharedEdit", { names: affectedInstances.join("、") })}</p>}
        <fieldset disabled={busy || !!savedInstance} className="space-y-3">
          {field("xray.uri", uri, setUri, true)}
          <button
            type="button"
            className={networkButton}
            onClick={() => {
              setError(null);
              void window.multizen.xray
                .parse(uri.trim())
                .then((f) => {
                  setForm(f);
                  setUri("");
                })
                .catch(setError);
            }}
          >
            {t("xray.parse")}
          </button>
          <div className="grid grid-cols-2 gap-3">
            {field(createInstance ? "xray.instanceName" : "manager.name", form.name, (v) => setForm((f) => ({ ...f, name: v })))}
            {field("field.host", form.host, (v) => setForm((f) => ({ ...f, host: v })))}
          </div>
          <div className="grid grid-cols-2 gap-3">
            {field("field.port", String(form.port), (v) =>
              setForm((f) => ({ ...f, port: Number(v) })),
            )}
            {field("xray.uuid", form.uuid ?? "", (v) => setForm((f) => ({ ...f, uuid: v })), true)}
          </div>
          {node && <p className="text-xs text-slate-500">{t("xray.keepUuid")}</p>}
          <label className="block text-xs text-slate-400">
            {t("xray.protocol")}
            <Select
              aria-label={t("xray.protocol")}
              className={networkInput}
              value={
                form.vless.security === "reality"
                  ? "reality"
                  : form.vless.transport === "ws"
                    ? "ws"
                    : "tls"
              }
              onValueChange={(selectedValue) =>
                setForm((f) => ({
                  ...f,
                  vless: {
                    version: 1,
                    serverName: f.vless.serverName,
                    fingerprint: "chrome",
                    flow: "",
                    transport: selectedValue === "ws" ? "ws" : "tcp",
                    security: selectedValue === "reality" ? "reality" : "tls",
                    alpn: selectedValue === "ws" ? ["http/1.1"] : [],
                    ...(selectedValue === "reality" ? { publicKey: "", shortId: "" } : {}),
                    ...(selectedValue === "ws" ? { wsHost: f.host, wsPath: "/" } : {}),
                  },
                }))
              }
            >
              <option value="tls">VLESS · TCP/TLS</option>
              <option value="reality">VLESS · TCP/REALITY</option>
              <option value="ws">VLESS · WebSocket/TLS</option>
            </Select>
          </label>
          {field("xray.sni", form.vless.serverName, (v) => cfg({ serverName: v }))}
          <label className="block text-xs text-slate-400">
            {t("xray.fingerprint")}
            <Select
              aria-label={t("xray.fingerprint")}
              className={networkInput}
              value={form.vless.fingerprint}
              onValueChange={(selectedValue) => cfg({ fingerprint: selectedValue as VlessConfig["fingerprint"] })}
            >
              {["chrome", "firefox", "safari", "edge"].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </Select>
          </label>
          {form.vless.transport === "tcp" && (
            <label className="block text-xs text-slate-400">
              Flow
              <Select
                aria-label="Flow"
                className={networkInput}
                value={form.vless.flow}
                onValueChange={(selectedValue) => cfg({ flow: selectedValue as VlessConfig["flow"] })}
              >
                <option value="">{t("xray.none")}</option>
                <option value="xtls-rprx-vision">xtls-rprx-vision</option>
              </Select>
            </label>
          )}
          {form.vless.security === "reality" ? (
            <>
              {field("xray.publicKey", form.vless.publicKey ?? "", (v) => cfg({ publicKey: v }))}
              {field("xray.shortId", form.vless.shortId ?? "", (v) => cfg({ shortId: v }))}
            </>
          ) : (
            field("xray.alpn", form.vless.alpn.join(","), (v) =>
              cfg({ alpn: v ? v.split(",") : [] }),
            )
          )}
          {form.vless.transport === "ws" && (
            <>
              {field("xray.wsHost", form.vless.wsHost ?? "", (v) => cfg({ wsHost: v }))}
              {field("xray.wsPath", form.vless.wsPath ?? "/", (v) => cfg({ wsPath: v }))}
            </>
          )}
          {createInstance && <details className="text-xs text-slate-400"><summary>{t("xray.advanced")}</summary><label className="mt-3 flex items-start gap-2"><input type="checkbox" checked={independent} onChange={event => setIndependent(event.target.checked)} /><span>{t("xray.independent")}<span className="mt-1 block text-slate-500">{t("xray.independentHint")}</span></span></label></details>}
          <button
            type="button"
            className={networkButton}
            disabled={!capability.canRun}
            onClick={() => {
              setBusy(true);
              setError(null);
              setResult("");
              void window.multizen.xray
                .testNode(form, node?.id)
                .then((r) => setResult(`${r.geo.ip} · ${r.geo.countryName}`))
                .catch(setError)
                .finally(() => setBusy(false));
            }}
          >
            {t("manager.testDraft")}
          </button>
        </fieldset>
        {savedInstance && <p role="status" className="text-xs text-amber-300">{t("xray.savedBeforeStart", { name: savedInstance.instance.name })}</p>}
        <div className="flex flex-wrap justify-end gap-2 border-t border-white/10 pt-4">
          <button type="button" className={networkButton} disabled={busy} onClick={onClose}>{t(savedInstance ? "xray.close" : "manager.cancel")}</button>
          {!savedInstance && <button type="button" className={networkButton} disabled={busy} onClick={() => void save()}>{t(createInstance ? "xray.saveInstance" : "manager.save")}</button>}
          {createInstance && <button type="button" className={`${networkButton} bg-purple-500/15 text-purple-200`} disabled={busy || !capability.canRun} onClick={() => void save(true)}>{t(savedInstance ? "xray.retryStart" : "xray.saveAndStart")}</button>}
        </div>
        {result && <p className="text-xs text-emerald-400">{result}</p>}
        {!!error && (
          <p role="alert" className="text-xs text-red-400">
            {formatUiError(error, t)}
          </p>
        )}
      </div>
    </Modal>
  );
}
