import { useEffect, useId, useState, type JSX, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  FONT_PRESET_COUNTRIES, parseBrowserPrivacyPolicy, browserPrivacyCapabilities,
  type BrowserEngine, type BrowserPrivacyApplication, type BrowserPrivacyPolicyV1, type FontPresetCountry,
} from "@multizen/types";
import { formatUiError } from "../../i18n/errors";
import { Select } from "../atoms/Select";
import { HelpTip } from "../atoms/HelpTip";
import { countryNameFromCc } from "../atoms/Flag";
import { useBrowserPrivacyHost } from "../../lib/useBrowserPrivacyHost";

interface Props {
  engine: BrowserEngine;
  device: string;
  value?: BrowserPrivacyPolicyV1;
  runtimeState?: BrowserPrivacyApplication;
  onChange: (value: BrowserPrivacyPolicyV1) => void;
}

/** Saved choices only. Runtime support is checked again against the actual kernel. */
export function BrowserPrivacyFields({ engine, device, value: rawValue, runtimeState, onChange }: Props): JSX.Element {
  const { t, i18n } = useTranslation("fingerprint");
  let value: BrowserPrivacyPolicyV1 | undefined;
  let invalidPolicy = false;
  try { value = parseBrowserPrivacyPolicy(rawValue); }
  catch { invalidPolicy = true; }
  const host = useBrowserPrivacyHost();
  const [pendingEnabled, setPendingEnabled] = useState(false);
  const prefix = useId();
  const capabilities = browserPrivacyCapabilities(engine, host ?? {}, device);
  const fontRevision = capabilities.fonts.presetRevision;
  const fontsSupported = capabilities.fonts.regionPreset && fontRevision !== undefined;
  const rtcEnabledSupported = capabilities.webrtc.real || capabilities.webrtc.masked;
  const fonts = value?.fonts;
  const fontMode = fonts?.mode === "region-preset" ? fonts.regionSource : "engine-default";
  const rtc = value?.webrtc;
  const rtcEnabled = rtc === "real" || rtc === "masked";
  useEffect(() => { setPendingEnabled(false); }, [engine, rtc]);
  const fontRevisionMismatch = fonts?.mode === "region-preset" && fontRevision !== undefined && fonts.presetRevision !== fontRevision;
  const requestedUnsupported = (fonts?.mode === "region-preset" && (!fontsSupported || fontRevisionMismatch))
    || (rtc !== undefined && !capabilities.webrtc[rtc]);
  const awaitingNextLaunch = runtimeState !== undefined
    && (runtimeState.engine !== engine || policyKey(runtimeState.requested) !== policyKey(value));
  const setFonts = (mode: string): void => {
    const next: BrowserPrivacyPolicyV1 = { ...value, schemaVersion: 1 };
    if (mode === "engine-default") next.fonts = { mode: "engine-default" };
    else if (fontsSupported && fontRevision && mode === "proxy") next.fonts = { mode: "region-preset", regionSource: "proxy", presetRevision: fontRevision };
    else if (fontsSupported && fontRevision && mode === "fixed") next.fonts = { mode: "region-preset", regionSource: "fixed", country: fonts?.mode === "region-preset" && fonts.regionSource === "fixed" ? fonts.country : "US", presetRevision: fontRevision };
    else return;
    onChange(next);
  };
  const setRtc = (mode: string): void => {
    const next: BrowserPrivacyPolicyV1 = { ...value, schemaVersion: 1 };
    if (mode === "legacy") { delete next.webrtc; setPendingEnabled(false); }
    else if (capabilities.webrtc.disabled && mode === "disabled") { next.webrtc = "disabled"; setPendingEnabled(false); }
    // Selecting Enabled only opens the second choice. Real addresses require
    // an explicit selection; an unavailable masked mode never falls back.
    else if (rtcEnabledSupported && mode === "enabled") { setPendingEnabled(true); return; }
    else return;
    onChange(next);
  };
  return <div className="space-y-3 border-t border-white/10 pt-3">
    {invalidPolicy && <div role="alert" className="space-y-2 text-[11px] leading-relaxed text-amber-300">
      <p>{t("privacy.invalidSaved")}</p>
      <button type="button" className="rounded-md border border-white/15 px-2.5 py-1.5 text-slate-200 hover:bg-white/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
        onClick={() => onChange({ schemaVersion: 1 })}>{t("privacy.restoreLegacy")}</button>
    </div>}
    <PrivacyField id={`${prefix}-fonts`} label={t("privacy.fonts")} help={engine === "cloakbrowser" ? t("privacy.cloakFontsUnavailable") : !fontsSupported ? t(host === undefined ? "privacy.checkingPlatform" : "privacy.fontsUnsupported") : t("privacy.fontsHelp")}>
      <Select id={`${prefix}-fonts`} aria-label={t("privacy.fonts")} className="w-full" value={fontMode} onValueChange={setFonts} disabled={invalidPolicy || engine === "cloakbrowser"}
        options={[
          { value: "engine-default", label: t("privacy.fontsDefault") },
          { value: "proxy", label: t("privacy.fontsProxy"), disabled: !fontsSupported },
          { value: "fixed", label: t("privacy.fontsFixed"), disabled: !fontsSupported },
        ]} />
    </PrivacyField>
    {fontMode === "fixed" && <PrivacyField id={`${prefix}-country`} label={t("privacy.fontRegion")}>
      <Select id={`${prefix}-country`} aria-label={t("privacy.fontRegion")} className="w-full" value={fonts?.mode === "region-preset" && fonts.regionSource === "fixed" ? fonts.country : ""}
        disabled={!fontsSupported} onValueChange={country => {
          if (fontsSupported && fontRevision && (FONT_PRESET_COUNTRIES as readonly string[]).includes(country)) onChange({ ...value, schemaVersion: 1, fonts: { mode: "region-preset", regionSource: "fixed", country: country as FontPresetCountry, presetRevision: fontRevision } });
        }} options={FONT_PRESET_COUNTRIES.map(country => ({ value: country, label: countryNameFromCc(country, i18n.resolvedLanguage) ?? country }))} />
    </PrivacyField>}
    {!fontsSupported && <p className="text-[11px] leading-relaxed text-slate-400">{t(host === undefined ? "privacy.checkingPlatform" : "privacy.fontsUnsupported")}</p>}
    {fontRevisionMismatch && <p role="alert" className="text-[11px] leading-relaxed text-amber-300">{t("privacy.fontPresetMismatch")}</p>}
    {fontMode !== "engine-default" && <details className="text-[11px] leading-relaxed text-slate-400">
      <summary className="cursor-pointer">{t("privacy.fontsHelpTitle")}</summary>
      <p className="mt-1">{t("privacy.fontsHelp")}</p>
    </details>}
    {engine === "cloakbrowser" && fontMode !== "engine-default" && !invalidPolicy && <button type="button"
      className="self-start rounded-md border border-white/15 px-2.5 py-1.5 text-[11px] text-slate-200 hover:bg-white/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
      onClick={() => setFonts("engine-default")}>{t("privacy.restoreDefaultFonts")}</button>}
    <PrivacyField id={`${prefix}-rtc`} label={t("privacy.webrtc")}>
      <Select id={`${prefix}-rtc`} aria-label={t("privacy.webrtc")} className="w-full" value={rtcEnabled || pendingEnabled ? "enabled" : rtc === undefined ? "legacy" : "disabled"} onValueChange={setRtc} disabled={invalidPolicy}
        options={[
          { value: "legacy", label: t("privacy.legacy") },
          { value: "disabled", label: t("privacy.disabled"), disabled: !capabilities.webrtc.disabled },
          { value: "enabled", label: t("privacy.enabled"), disabled: !rtcEnabledSupported },
        ]} />
    </PrivacyField>
    {(rtcEnabled || pendingEnabled) && <PrivacyField id={`${prefix}-rtc-mode`} label={t("privacy.webrtcMode")}>
      <Select id={`${prefix}-rtc-mode`} aria-label={t("privacy.webrtcMode")} className="w-full" value={rtcEnabled ? rtc : "pending"} onValueChange={mode => {
        if (mode === "real" && capabilities.webrtc.real) onChange({ ...value, schemaVersion: 1, webrtc: "real" });
      }} options={[
        ...(!rtcEnabled ? [{ value: "pending", label: t("privacy.chooseAddressMode"), disabled: true }] : []),
        { value: "masked", label: t("privacy.maskedPending"), disabled: true },
        { value: "real", label: t("privacy.real"), disabled: !capabilities.webrtc.real },
      ]} />
    </PrivacyField>}
    {pendingEnabled && !rtcEnabled && <p className="text-[11px] leading-relaxed text-slate-400">{t("privacy.chooseBeforeEnabled")}</p>}
    {rtc === "real" && <p role="note" className="text-[11px] leading-relaxed text-amber-300">{t("privacy.realWarning")}</p>}
    {rtc === "masked" && <p role="alert" className="text-[11px] leading-relaxed text-amber-300">{t("privacy.maskedBlocked")}</p>}
    {requestedUnsupported && host !== undefined && <p role="alert" className="text-[11px] leading-relaxed text-amber-300">{t("privacy.unsupportedSaved")}</p>}
    {!capabilities.webrtc.disabled && !rtcEnabledSupported && !requestedUnsupported && <p className="text-[11px] leading-relaxed text-slate-400">{t(host === undefined ? "privacy.checkingPlatform" : "privacy.rtcUnsupported")}</p>}
    {runtimeState && <div role="status" className="space-y-1 text-[11px] leading-relaxed text-slate-400">
      {awaitingNextLaunch && <p>{t("privacy.pendingChanges")}</p>}
      <p>{t("privacy.lastLaunch", { state: t(`privacy.states.${runtimeState.state}`) })}</p>
      {runtimeState.state === "applied" && runtimeState.effective?.webrtc && <p>{t("privacy.effectiveRtc", { mode: t(`privacy.${runtimeState.effective.webrtc === "masked" ? "maskedPending" : runtimeState.effective.webrtc}`) })}</p>}
      {runtimeState.reasonCode && <p className="text-amber-300">{formatUiError({ errorCode: runtimeState.reasonCode }, t)}</p>}
    </div>}
    <p className="text-[11px] leading-relaxed text-slate-400">{t("privacy.nextLaunch")}</p>
  </div>;
}

function policyKey(value?: BrowserPrivacyPolicyV1): string {
  const fonts = value?.fonts;
  return JSON.stringify([value?.schemaVersion, value?.webrtc, fonts?.mode,
    fonts?.mode === "region-preset" ? fonts.regionSource : undefined,
    fonts?.mode === "region-preset" && fonts.regionSource === "fixed" ? fonts.country : undefined,
    fonts?.mode === "region-preset" ? fonts.presetRevision : undefined]);
}

function PrivacyField({ id, label, help, children }: { id: string; label: string; help?: string; children: ReactNode }): JSX.Element {
  return <div className="flex flex-col gap-1.5"><div className="flex items-center gap-1.5"><label htmlFor={id} className="text-[11px] font-medium text-slate-400">{label}</label>{help && <HelpTip label={label}>{help}</HelpTip>}</div>{children}</div>;
}
