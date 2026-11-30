import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CATALOG_CATEGORIES, CATALOG_EXTENSIONS } from "../src/renderer/src/data/extensionCatalog";
import { deviceCatalog } from "../../../packages/profile-manager/src/fingerprint";
import i18n from "../src/renderer/src/i18n";
import { formatBytes, formatNumber, formatTime, relativeTime } from "../src/renderer/src/i18n/formatters";

beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-18T12:00:00.000Z")); });
afterEach(async () => { vi.restoreAllMocks(); await i18n.changeLanguage("en"); });

describe("display locale formatters", () => {
  it.each([
    ["en", "2 min. ago"], ["zh-CN", "2分钟前"], ["zh-TW", "2 分鐘前"],
  ])("formats the same timestamp in %s without changing its value", (locale, expected) => {
    const timestamp = "2026-11-18T11:58:00.000Z";
    expect(relativeTime(timestamp, locale)).toBe(expected);
    expect(timestamp).toBe("2026-11-18T11:58:00.000Z");
  });
  it("uses the current UI language when none is passed, independently of previous calls", async () => {
    await i18n.changeLanguage("en");
    const timestamp = "2026-11-18T11:58:00.000Z";
    expect(relativeTime(timestamp)).toBe("2 min. ago");
    await i18n.changeLanguage("zh-CN");
    expect(relativeTime(timestamp)).toBe("2分钟前");
    expect(relativeTime(timestamp, "en")).toBe("2 min. ago");
    await i18n.changeLanguage("zh-TW");
    expect(relativeTime(timestamp)).toBe("2 分鐘前");
  });
  it.each(["en", "zh-CN", "zh-TW"])("handles absent and invalid relative timestamps in %s", (locale) => {
    const expected = i18n.t("time.never", { ns: "common", lng: locale });
    expect(relativeTime(undefined, locale)).toBe(expected);
    expect(relativeTime("not-a-date", locale)).toBe(i18n.t("time.invalid", { ns: "common", lng: locale }));
    expect(relativeTime("2026-11-18T12:01:00.000Z", locale)).toBe(i18n.t("time.justNow", { ns: "common", lng: locale }));
  });
  it.each(["en", "zh-CN", "zh-TW"])("uses a localized invalid-time message instead of exposing malformed data in %s", (locale) => {
    expect(i18n.exists("time.invalid", { ns: "common", lng: locale })).toBe(true);
    expect(formatTime("malformed timestamp", locale)).toBe(i18n.t("time.invalid", { ns: "common", lng: locale }));
  });
  it("formats calendar dates and wall-clock time without applying any profile timezone", () => {
    const localDate = new Date(2024, 0, 2, 13, 4, 5).toISOString();
    expect(relativeTime(localDate, "en")).toBe("1/2/2024");
    expect(relativeTime(localDate, "zh-CN")).toBe("2024/1/2");
    expect(relativeTime(localDate, "zh-TW")).toBe("2024/1/2");
    expect(formatTime(localDate, "en")).toBe("13:04:05");
    expect(formatTime(localDate, "zh-CN")).toBe("13:04:05");
    expect(formatTime(localDate, "zh-TW")).toBe("13:04:05");
  });
  it.each(["en", "zh-CN", "zh-TW"])("formats numeric display values and sizes in %s, keeping invalid sizes safe", (locale) => {
    expect(formatNumber(1234567.89, locale)).toBe("1,234,567.89");
    expect(formatNumber(0.125, locale, { style: "percent", maximumFractionDigits: 1 })).toBe("12.5%");
    expect(formatBytes(0, locale)).toBe("0 B");
    expect(formatBytes(1536, locale)).toBe("1.5 KB");
    expect(formatBytes(1024 ** 3, locale)).toBe("1 GB");
    expect(formatBytes(-1, locale)).toBe("—");
    expect(formatBytes(Number.NaN, locale)).toBe("—");
    expect(formatBytes(Number.POSITIVE_INFINITY, locale)).toBe("—");
  });
});


describe("dynamic catalog message coverage", () => {
  it.each(["en", "zh-CN", "zh-TW"])("resolves actual extension and device catalog keys in %s without fallback", (locale) => {
    const ownMessage = (namespace: string, key: string) => {
      const value = i18n.getResource(locale, namespace, key);
      expect(value, `${locale}/${namespace}/${key}`).toBeTypeOf("string");
      expect(String(value).trim().length).toBeGreaterThan(0);
    };
    for (const category of CATALOG_CATEGORIES) ownMessage("extensions", category.labelKey);
    for (const extension of CATALOG_EXTENSIONS) ownMessage("extensions", extension.descriptionKey);
    for (const device of deviceCatalog()) {
      ownMessage("fingerprint", `devices.${device.family}`);
      for (const screen of device.screens) {
        for (const match of screen.label.matchAll(/\((default|external|scaled)\)/g)) ownMessage("fingerprint", `screen.${match[1]}`);
      }
    }
  });
});
