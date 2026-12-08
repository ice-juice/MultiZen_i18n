import { Select } from "../atoms/Select";
import { BrowserPrivacyFields } from "./BrowserPrivacyFields";
import { formatUiError } from "../../i18n/errors";
import { countryNameFromCc } from "../atoms/Flag";
import { useTranslation } from "react-i18next";
import { useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import type { BrowserEngine, BrowserPrivacyApplication, BrowserPrivacyPolicyV1, ProfileNetwork } from "@multizen/types";
import { AlertTriangle, MapPin, RefreshCw } from "lucide-react";
import type {
  DeviceCatalogEntry,
  FingerprintConfig,
  LocaleCatalogEntry,
  ProxyConfig,
  ProxyGeoResult,
} from "../../types";

/**
 * Coherent fingerprint editor — shared between NewProfileSheet and
 * ProfileEditSheet so create + edit have identical UX.
 *
 * Three coherent dropdowns (Device → Locale → Screen) that filter each other.
 * One Regen button that picks a fresh device + locale + screen combo.
 * Read-only UA chip showing the derived User-Agent.
 *
 * If the parent passes a `proxy`, this component additionally shows:
 *   - "Detect from proxy" button next to Locale → probes ipapi.co through
 *      the proxy and auto-suggests matching locale group
 *   - A warning chip when locale country ≠ proxy country
 */

interface Props {
  engine?: BrowserEngine;
  privacyState?: BrowserPrivacyApplication;
  network?: ProfileNetwork;
  fingerprint: FingerprintConfig;
  onChange: (next: FingerprintConfig) => void;
  /** When set, enables the "Detect from proxy" button + coherence warning. */
  proxy?: ProxyConfig | undefined;
}

export function FingerprintForm({ fingerprint, onChange, proxy, network, engine = "cloakbrowser", privacyState }: Props): JSX.Element {
  const { t: tr, i18n } = useTranslation("profiles");
  const [devices, setDevices] = useState<ReadonlyArray<DeviceCatalogEntry>>([]);
  const [locales, setLocales] = useState<ReadonlyArray<LocaleCatalogEntry>>([]);
  const [detecting, setDetecting] = useState(false);
  const [detectError, setDetectError] = useState<{ key: string; params?: Record<string, string> } | { error: unknown } | null>(null);
  const [detected, setDetected] = useState<ProxyGeoResult | null>(null);
  const detectionVersion = useRef(0);
  const networkKey = JSON.stringify(network);
  const latestPrivacy = useRef(fingerprint.privacy);
  latestPrivacy.current = fingerprint.privacy;

  function applyGenerated(next: FingerprintConfig): void {
    const result = { ...next };
    if (latestPrivacy.current === undefined) delete result.privacy;
    else result.privacy = latestPrivacy.current;
    onChange(result);
  }

  function changePrivacy(privacy: BrowserPrivacyPolicyV1): void {
    latestPrivacy.current = privacy;
    onChange({ ...fingerprint, privacy });
  }

  useEffect(() => {
    if (!window.multizen) return;
    void window.multizen.fingerprint.devices().then(setDevices);
    void window.multizen.fingerprint.locales().then(setLocales);
  }, []);

  // Reset detection state when proxy changes
  useEffect(() => {
    detectionVersion.current++;
    setDetected(null);
    setDetectError(null);
    const off = window.multizen?.network?.onChanged(() => { detectionVersion.current++; setDetected(null); setDetectError(null); });
    return () => { detectionVersion.current++; off?.(); };
  }, [proxy?.type, proxy?.host, proxy?.port, proxy?.username, proxy?.password, networkKey]);

  const currentDevice = devices.find((d) => d.family === fingerprint.device);
  const currentLocale = locales.find((l) => l.locale === fingerprint.locale);

  async function regen(): Promise<void> {
    const next = await window.multizen.fingerprint.generate();
    applyGenerated(next);
  }

  async function reconcile(
    patch: Parameters<typeof window.multizen.fingerprint.reconcile>[1],
  ): Promise<void> {
    const next = await window.multizen.fingerprint.reconcile(fingerprint, patch);
    applyGenerated(next);
  }

  async function detectFromProxy(): Promise<void> {
    if (!network && (!proxy || !proxy.host)) return;
    const captured = detectionVersion.current;
    setDetecting(true);
    setDetectError(null);
    try {
      const result = network ? { ok: true as const, ...(await window.multizen.network.testDraft(network)) } : await window.multizen.proxy.detectGeo(proxy!);
      if (captured !== detectionVersion.current) return;
      if (!result.ok) {
        setDetectError({ error: result });
        return;
      }
      setDetected(result.geo);
      // Resolve locale for the proxy's country. Falls back to a culturally
      // adjacent locale for countries that don't have an explicit preset
      // (e.g. Liechtenstein → de-DE, San Marino → it-IT).
      const localeId = await window.multizen.fingerprint.localeForCountry(
        result.geo.country,
      );
      if (captured !== detectionVersion.current) return;
      if (!localeId) {
        setDetectError(
          { key: "fingerprint:noPreset", params: { country: result.geo.country } },
        );
        return;
      }
      const match = locales.find((l) => l.id === localeId);
      if (!match) {
        setDetectError(
          { key: "fingerprint:missingLocale", params: { locale: localeId } },
        );
        return;
      }
      // Use the detected timezone if it's in the locale's allowed list,
      // otherwise the locale's primary timezone.
      const tz = match.timezones.includes(result.geo.timezone)
        ? result.geo.timezone
        : match.timezones[0];
      const next = await window.multizen.fingerprint.reconcile(fingerprint, { localeId: match.id, timezone: tz });
      if (captured === detectionVersion.current) applyGenerated(next);
    } catch (e) {
      if (captured === detectionVersion.current) setDetectError({ error: e });
    } finally {
      setDetecting(false);
    }
  }

  // Proxy-coherence warning: locale country must match detected proxy country.
  const showProxyMismatch =
    detected && fingerprint.country !== detected.country;

  return (
    <div className="space-y-3">
      {/* Top toolbar: actions that operate on the WHOLE fingerprint live
          here so it's visually obvious they aren't tied to any single
          field below. Regen replaces every value with a new coherent
          set; Match proxy aligns locale/timezone with the proxy's geo. */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void regen()}
          className="flex-1 inline-flex items-center justify-center gap-1.5 h-8 text-[12px] font-medium text-purple-200 hover:text-white transition-colors rounded-lg"
          style={{
            background:
              "linear-gradient(180deg, rgba(168,85,247,0.18), rgba(168,85,247,0.10))",
            boxShadow:
              "inset 0 0 0 1px rgba(168,85,247,0.35), 0 1px 0 rgba(255,255,255,0.05)",
          }}
          title={tr("fingerprint:regenerateTitle")}
        >
          <RefreshCw size={12} strokeWidth={2.25} />
          {tr("fingerprint:regenerate")}
        </button>
        {(network ? network.mode !== "direct" : proxy && proxy.host) && (
          <button
            type="button"
            onClick={() => void detectFromProxy()}
            disabled={detecting}
            className="inline-flex items-center gap-1.5 h-8 px-3 text-[12px] font-medium text-slate-300 hover:text-slate-100 transition-colors rounded-lg disabled:opacity-50"
            style={{
              background: "rgba(255,255,255,0.03)",
              boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.08)",
            }}
            title={tr("fingerprint:matchTitle")}
          >
            <MapPin size={12} strokeWidth={2} />
            {detecting ? tr("fingerprint:detecting") : tr("fingerprint:match")}
          </button>
        )}
      </div>

      <Field label={tr("fingerprint:field.device")}>
        <Select
          aria-label={tr("fingerprint:field.device")}
          className="w-full"
          value={fingerprint.device}
          onValueChange={(v) => void reconcile({ device: v as never })}
          options={devices.map((d) => ({ value: d.family, label: tr(`fingerprint:devices.${d.family}`, { defaultValue: d.label }) }))}
        />
      </Field>

      <Field label={tr("fingerprint:field.locale")}>
        <Select
          aria-label={tr("fingerprint:field.locale")}
          className="w-full"
          value={currentLocale?.id ?? fingerprint.locale}
          onValueChange={(v) => void reconcile({ localeId: v })}
          options={locales.map((l) => ({ value: l.id, label: localeDisplayName(l.locale, i18n.resolvedLanguage) }))}
        />
      </Field>

      <Field label={tr("fingerprint:field.timezone")}>
        <Select
          aria-label={tr("fingerprint:field.timezone")}
          className="w-full"
          value={fingerprint.timezone}
          onValueChange={(v) => void reconcile({ timezone: v })}
          options={(currentLocale?.timezones ?? [fingerprint.timezone]).map(
            (tz) => ({ value: tz, label: tz }),
          )}
        />
      </Field>

      <Field label={tr("fingerprint:field.screen")}>
        <Select
          aria-label={tr("fingerprint:field.screen")}
          className="w-full"
          value={`${fingerprint.screen.width}×${fingerprint.screen.height}`}
          onValueChange={(v) => {
            const m = v.match(/^(\d+)×(\d+)$/);
            if (!m) return;
            void reconcile({
              screen: { width: Number(m[1]), height: Number(m[2]) },
            });
          }}
          options={(currentDevice?.screens ?? [
            {
              width: fingerprint.screen.width,
              height: fingerprint.screen.height,
              label: `${fingerprint.screen.width} × ${fingerprint.screen.height}`,
            },
          ]).map((s) => ({
            value: `${s.width}×${s.height}`,
            label: screenDisplayName(s.label, (key) => tr(key)),
          }))}
        />
      </Field>

      <BrowserPrivacyFields engine={engine} device={fingerprint.device} value={fingerprint.privacy} runtimeState={privacyState} onChange={changePrivacy} />

      {/* Computed-UA preview — read-only. This is the result of the
          choices above, not a user input. */}
      <div
        className="px-2.5 py-2 rounded-lg text-[10px] mono text-slate-500 leading-relaxed truncate"
        style={{
          background: "rgba(255,255,255,0.02)",
          boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.05)",
        }}
        title={fingerprint.userAgent}
      >
        <span className="text-slate-600">UA · </span>
        {fingerprint.userAgent ? shortUA(fingerprint.userAgent) : tr("fingerprint:auto")}
      </div>

      {/* Proxy-coherence warnings */}
      {detectError && (
        <div
          className="flex items-start gap-2 px-2.5 py-2 rounded-lg text-[11px] text-amber-300"
          style={{
            background: "rgba(245,158,11,0.06)",
            boxShadow: "inset 0 0 0 1px rgba(245,158,11,0.25)",
          }}
        >
          <AlertTriangle size={12} className="mt-0.5 flex-shrink-0" />
          <span>{"key" in detectError ? tr(detectError.key, detectError.params) : formatUiError(detectError.error, tr)}</span>
        </div>
      )}
      {showProxyMismatch && (
        <div
          className="flex items-start gap-2 px-2.5 py-2 rounded-lg text-[11px] text-amber-300"
          style={{
            background: "rgba(245,158,11,0.06)",
            boxShadow: "inset 0 0 0 1px rgba(245,158,11,0.25)",
          }}
        >
          <AlertTriangle size={12} className="mt-0.5 flex-shrink-0" />
          <span>
            {tr("fingerprint:mismatch", { localeCountry: countryNameFromCc(fingerprint.country, i18n.resolvedLanguage) ?? fingerprint.country, proxyCountry: countryNameFromCc(detected.country, i18n.resolvedLanguage) ?? detected.country })}
          </span>
        </div>
      )}
      {detected && !showProxyMismatch && (
        <div
          className="flex items-start gap-2 px-2.5 py-2 rounded-lg text-[11px] text-emerald-300"
          style={{
            background: "rgba(16,185,129,0.06)",
            boxShadow: "inset 0 0 0 1px rgba(16,185,129,0.25)",
          }}
        >
          <MapPin size={12} className="mt-0.5 flex-shrink-0" />
          <span>
            {tr("fingerprint:coherent", { location: [detected.city, countryNameFromCc(detected.country, i18n.resolvedLanguage) ?? detected.countryName].filter(Boolean).join(", "), ip: detected.ip })}
          </span>
        </div>
      )}
    </div>
  );
}

function Field({
  label,
  children,
  right,
}: {
  label: string;
  children: ReactNode;
  right?: ReactNode;
}): JSX.Element {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <div className="text-[11px] font-medium text-slate-500">{label}</div>
        {right && (
          <>
            <div className="flex-1" />
            {right}
          </>
        )}
      </div>
      {children}
    </div>
  );
}

function shortUA(ua?: string): string {
  if (!ua) return "auto";
  const m = ua.match(/Chrome\/(\d+)\..*\((.*?)\)/);
  if (!m) return ua.slice(0, 48);
  const platform = m[2]?.split(";")[0]?.trim() ?? "";
  return `Chrome ${m[1]} / ${platform}`;
}

/** Display-only names: option values and reconcile inputs remain the catalog IDs. */
function localeDisplayName(locale: string, uiLocale = "en"): string {
  try {
    return `${new Intl.DisplayNames([uiLocale], { type: "language" }).of(locale)} (${locale})`;
  } catch {
    return locale;
  }
}

function screenDisplayName(label: string, translate: (key: string) => string): string {
  return label.replace(/\((default|external|scaled)\)/g, (_, kind: string) => `(${translate(`fingerprint:screen.${kind}`)})`);
}
