import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { SettingsStore, type UiLanguage } from "../../../packages/settings-store/src/index";
import { LanguageService } from "../src/main/LanguageService";
import { resolveLanguage } from "../src/shared/i18n/resolveLanguage";

const fault = vi.hoisted(() => ({ rename: false }));
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    renameSync: (...args: Parameters<typeof original.renameSync>) => {
      if (fault.rename) throw Object.assign(new Error("fixture: locked target"), { code: "EPERM" });
      return original.renameSync(...args);
    },
  };
});

const roots: string[] = [];
function fixture(raw?: unknown) {
  const root = mkdtempSync(join(tmpdir(), "multizen-language-test-"));
  roots.push(root);
  const path = join(root, "settings.json");
  if (raw !== undefined) writeFileSync(path, typeof raw === "string" ? raw : JSON.stringify(raw));
  return { root, path, store: new SettingsStore(path) };
}
afterEach(() => {
  fault.rename = false;
  for (const root of roots.splice(0)) {
    expect(resolve(root).startsWith(resolve(tmpdir()) + sep)).toBe(true);
    expect(root.split(sep).at(-1)).toMatch(/^multizen-language-test-/);
    rmSync(root, { recursive: true, force: true });
  }
});

describe("display locale resolution", () => {
  it.each([
    ["en", "en"], ["en-GB", "en"], ["zh", "zh-CN"], ["zh-CN", "zh-CN"],
    ["zh-SG", "zh-CN"], ["zh-TW", "zh-TW"], ["zh-HK", "zh-TW"], ["zh-MO", "zh-TW"],
    ["zh-Hans-TW", "zh-CN"], ["zh-Hant-CN", "zh-TW"], ["zh-Hant-HK", "zh-TW"],
    ["fr-FR", "en"], ["", "en"], ["not_a_locale", "en"],
  ])("resolves system %s to %s", (system, expected) => expect(resolveLanguage("system", system)).toBe(expected));
  it("explicit application preference wins without touching the profile locale", () => {
    expect(resolveLanguage("zh-TW", "en-US")).toBe("zh-TW");
    expect(resolveLanguage("en", "zh-CN")).toBe("en");
  });
});

describe("durable settings", () => {
  it.each([{}, { uiLanguage: "de" }, { uiLanguage: null }, { uiLanguage: 42 }, [], "null", "{broken"])("loads legacy/invalid settings without a blank UI: %j", async (raw) => {
    expect((await fixture(raw).store.load()).uiLanguage).toBe("system");
  });
  it("persists one field, retains unrelated preferences and reloads", async () => {
    const { store, path } = fixture({ autoUpdate: false, engineAutoUpdate: false, mcpHttpEnabled: false, extraLegacyField: "keep" });
    await store.update({ uiLanguage: "zh-TW" });
    expect(await new SettingsStore(path).load()).toMatchObject({ uiLanguage: "zh-TW", autoUpdate: false, engineAutoUpdate: false, mcpHttpEnabled: false, extraLegacyField: "keep" });
  });
  it("rejects illegal writes before filesystem or cache mutations", async () => {
    const { store, path } = fixture({ uiLanguage: "en" });
    const before = readFileSync(path, "utf8");
    for (const value of ["fr", "", null, undefined, 1, {}, []]) {
      await expect(store.update({ uiLanguage: value as UiLanguage })).rejects.toThrow("Invalid UI language");
    }
    expect(readFileSync(path, "utf8")).toBe(before);
    expect((await store.load()).uiLanguage).toBe("en");
  });
  it("failed Windows-style replacement keeps old disk/cache and removes only its temp", async () => {
    const { store, path, root } = fixture({ uiLanguage: "en" });
    const before = readFileSync(path, "utf8");
    await store.load();
    fault.rename = true;
    await expect(store.update({ uiLanguage: "zh-CN" })).rejects.toMatchObject({ code: "EPERM" });
    expect(readFileSync(path, "utf8")).toBe(before);
    expect((await store.load()).uiLanguage).toBe("en");
    expect(readdirSync(root)).toEqual(["settings.json"]);
    fault.rename = false;
    await store.update({ uiLanguage: "zh-TW" });
    expect((await new SettingsStore(path).load()).uiLanguage).toBe("zh-TW");
  });
  it("serializes concurrent patches without losing unrelated changes", async () => {
    const { store, path } = fixture();
    await Promise.all([
      store.update({ uiLanguage: "zh-CN" }), store.update({ autoUpdate: false }),
      store.update({ uiLanguage: "zh-TW" }), store.update({ mcpHttpEnabled: false }),
    ]);
    expect(await new SettingsStore(path).load()).toMatchObject({ uiLanguage: "zh-TW", autoUpdate: false, mcpHttpEnabled: false });
  });
  it("returns detached snapshots and captures queued patches", async () => {
    const { store } = fixture();
    const loaded = await store.load();
    loaded.uiLanguage = "zh-CN";
    const patch = { uiLanguage: "zh-TW" as UiLanguage };
    const saving = store.update(patch);
    patch.uiLanguage = "en";
    expect((await saving).uiLanguage).toBe("zh-TW");
    expect((await store.load()).uiLanguage).toBe("zh-TW");
  });
});

function serviceFixture() {
  const disk = fixture();
  const hooks = { onSettings: vi.fn(), onLanguage: vi.fn(), onAutoUpdateChanged: vi.fn(), onEngineAutoUpdateChanged: vi.fn() };
  let system = "en-US";
  const service = new LanguageService({ store: disk.store, getSystemLocale: () => system, ...hooks });
  return { ...disk, service, hooks, setSystem: (value: string) => { system = value; } };
}
describe("language service commit boundary", () => {
  it("publishes only language data, increments revisions and does not trigger updaters", async () => {
    const { service, hooks } = serviceFixture();
    await service.initialize();
    const snapshot = await service.set("zh-CN");
    expect(snapshot).toEqual({ preference: "zh-CN", systemLocale: "en-US", resolvedLanguage: "zh-CN", revision: 1 });
    expect(hooks.onLanguage).toHaveBeenLastCalledWith(snapshot);
    expect(hooks.onAutoUpdateChanged).not.toHaveBeenCalled();
    expect(hooks.onEngineAutoUpdateChanged).not.toHaveBeenCalled();
    await service.set("zh-CN");
    expect(hooks.onLanguage).toHaveBeenCalledTimes(2); // initialize + real change
  });
  it("generic settings writes share validation and the language change stream", async () => {
    const { service, hooks } = serviceFixture();
    await service.initialize();
    await service.updateSettings({ uiLanguage: "zh-TW", usageReporting: false });
    expect((await service.get()).resolvedLanguage).toBe("zh-TW");
    await expect(service.updateSettings({ uiLanguage: "bad" as UiLanguage })).rejects.toThrow();
    expect(hooks.onLanguage).toHaveBeenCalledTimes(2);
  });
  it("notifies each updater only when its own preference changes", async () => {
    const { service, hooks } = serviceFixture();
    await service.initialize();
    await service.updateSettings({ autoUpdate: true, mcpHttpEnabled: false });
    expect(hooks.onAutoUpdateChanged).not.toHaveBeenCalled();
    await service.updateSettings({ autoUpdate: false });
    expect(hooks.onAutoUpdateChanged).toHaveBeenCalledTimes(1);
    expect(hooks.onEngineAutoUpdateChanged).not.toHaveBeenCalled();
    await service.updateSettings({ engineAutoUpdate: false });
    expect(hooks.onEngineAutoUpdateChanged).toHaveBeenCalledTimes(1);
  });
  it("failure does not emit or commit a new snapshot; the next write still succeeds", async () => {
    const { service, hooks } = serviceFixture();
    const before = await service.initialize();
    fault.rename = true;
    await expect(service.set("zh-TW")).rejects.toThrow();
    expect(await service.get()).toEqual(before);
    expect(hooks.onLanguage).toHaveBeenCalledTimes(1);
    fault.rename = false;
    expect((await service.set("zh-CN")).revision).toBe(1);
  });
  it("get reconciles a committed write whose caller discarded the reply", async () => {
    const { service } = serviceFixture();
    await service.initialize();
    const response = service.set("zh-TW");
    const observed = await service.get();
    await response;
    expect(observed).toMatchObject({ preference: "zh-TW", resolvedLanguage: "zh-TW", revision: 1 });
  });
  it("follow-system re-reads the locale and script wins over region", async () => {
    const { service, setSystem } = serviceFixture();
    await service.initialize();
    setSystem("zh-Hant-CN");
    expect(await service.set("system")).toMatchObject({ resolvedLanguage: "zh-TW", revision: 1 });
  });
  it("concurrent language and unrelated patches preserve final state/revision order", async () => {
    const { service, path, hooks } = serviceFixture();
    await service.initialize();
    await Promise.all([service.set("zh-CN"), service.updateSettings({ mcpHttpEnabled: false }), service.set("en")]);
    expect((await service.get()).revision).toBe(2);
    expect(await new SettingsStore(path).load()).toMatchObject({ uiLanguage: "en", mcpHttpEnabled: false });
    expect(hooks.onLanguage.mock.calls.map(([s]) => s.revision)).toEqual([0, 1, 2]);
  });
});
