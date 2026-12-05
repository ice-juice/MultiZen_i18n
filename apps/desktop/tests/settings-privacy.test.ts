import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SettingsStore, type AppSettings } from "../../../packages/settings-store/src/index";
const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });
it("discards the retired reporting preference on load and rejects its reintroduction by old clients", async () => {
  const directory = mkdtempSync(join(tmpdir(), "mz-retired-setting-")); temporary.push(directory);
  const path = join(directory, "settings.json"); writeFileSync(path, JSON.stringify({ usageReporting: true, uiLanguage: "zh-CN", closeToTray: true }));
  const store = new SettingsStore(path);
  expect(await store.load()).not.toHaveProperty("usageReporting");
  await store.update({ usageReporting: true, closeToTray: false } as Partial<AppSettings>);
  expect(await store.load()).not.toHaveProperty("usageReporting");
  const persisted = JSON.parse(readFileSync(path, "utf8")); expect(persisted).not.toHaveProperty("usageReporting");
  expect(persisted).toMatchObject({ uiLanguage: "zh-CN", closeToTray: false });
});
