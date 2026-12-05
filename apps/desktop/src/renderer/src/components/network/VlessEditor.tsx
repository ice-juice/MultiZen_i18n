import { Select } from "../atoms/Select";
import { useEffect,useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import type { VlessInput, VlessSummary, VlessConfig } from "@multizen/types";
import { Modal } from "../atoms/Modal";
import { networkInput, networkButton } from "./ProxyEditor";
import { formatUiError } from "../../i18n/errors";
export function VlessEditor({
  node,
  onClose,
  onSaved,
}: {
  node?: VlessSummary;
  onClose(): void;
  onSaved(): void;
}): JSX.Element {
  const { t } = useTranslation("proxy");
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
  async function save() {
    setBusy(true);
    setError(null);
    try {
      await window.multizen.xray.saveNode(form, node?.id, node?.revision);
      onSaved();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      open
      title={t(node ? "xray.editNode" : "xray.newNode")}
      onClose={() => {
        if (!busy) onClose();
      }}
      width={640}
    >
      <div className="max-h-[70vh] overflow-auto p-5 space-y-3">
        <fieldset disabled={busy} className="space-y-3">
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
            {field("manager.name", form.name, (v) => setForm((f) => ({ ...f, name: v })))}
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
              onValueChange={(nextValue) =>
                setForm((f) => ({
                  ...f,
                  vless: {
                    version: 1,
                    serverName: f.vless.serverName,
                    fingerprint: "chrome",
                    flow: "",
                    transport: nextValue === "ws" ? "ws" : "tcp",
                    security: nextValue === "reality" ? "reality" : "tls",
                    alpn: nextValue === "ws" ? ["http/1.1"] : [],
                    ...(nextValue === "reality" ? { publicKey: "", shortId: "" } : {}),
                    ...(nextValue === "ws" ? { wsHost: f.host, wsPath: "/" } : {}),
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
              onValueChange={(nextValue) => cfg({ fingerprint: nextValue as VlessConfig["fingerprint"] })}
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
                onValueChange={(nextValue) => cfg({ flow: nextValue as VlessConfig["flow"] })}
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
          <p className="text-xs text-slate-500">{t("xray.nodeChanges")}</p>
          <div className="flex gap-2">
            <button type="button" className={networkButton} onClick={() => void save()}>
              {t("manager.save")}
            </button>
            <button type="button" className={networkButton} onClick={onClose}>
              {t("manager.cancel")}
            </button>
          </div>
          <button
            type="button"
            className={networkButton}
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
