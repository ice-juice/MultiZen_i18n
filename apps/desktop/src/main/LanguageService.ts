import { isUiLanguage, type AppSettings, type UiLanguage } from "@multizen/settings-store";
import type { LanguageSnapshot } from "../shared/i18n/types";
import { resolveLanguage } from "../shared/i18n/resolveLanguage";

interface Dependencies {
  store: { load(): Promise<AppSettings>; update(patch: Partial<AppSettings>): Promise<AppSettings> };
  getSystemLocale(): string;
  onSettings(settings: AppSettings): void;
  onLanguage(snapshot: LanguageSnapshot): void;
  onAutoUpdateChanged(): void;
  onEngineAutoUpdateChanged(): void;
}

/** One commit path for language:set and settings:update; side effects run only
 * after durable persistence and only for the preference that actually changed. */
export class LanguageService {
  private snapshot: LanguageSnapshot | null = null;
  private queue: Promise<void> = Promise.resolve();
  constructor(private readonly deps: Dependencies) {}

  async initialize(): Promise<LanguageSnapshot> {
    const settings = await this.deps.store.load();
    const systemLocale = this.readSystemLocale();
    this.snapshot = { preference: settings.uiLanguage, systemLocale, resolvedLanguage: resolveLanguage(settings.uiLanguage, systemLocale), revision: 0 };
    this.deps.onSettings(settings);
    this.deps.onLanguage({ ...this.snapshot });
    return { ...this.snapshot };
  }

  async get(): Promise<LanguageSnapshot> {
    // Wait for any durable write already accepted before observing its result.
    await this.queue;
    if (!this.snapshot) return this.initialize();
    return { ...this.snapshot };
  }

  async set(preference: UiLanguage): Promise<LanguageSnapshot> {
    if (!isUiLanguage(preference)) throw new Error("Invalid UI language");
    const result = await this.enqueue({ uiLanguage: preference });
    return result.language;
  }

  async updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    return (await this.enqueue(patch)).settings;
  }

  private enqueue(patch: Partial<AppSettings>): Promise<{ settings: AppSettings; language: LanguageSnapshot }> {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) return Promise.reject(new Error("Invalid settings patch"));
    if (Object.prototype.hasOwnProperty.call(patch, "uiLanguage") && !isUiLanguage(patch.uiLanguage)) return Promise.reject(new Error("Invalid UI language"));
    const captured = { ...patch };
    const result = this.queue.then(async () => {
      if (!this.snapshot) await this.initialize();
      const before = await this.deps.store.load();
      const settings = await this.deps.store.update(captured);
      this.deps.onSettings(settings);
      const previous = this.snapshot!;
      const systemLocale = captured.uiLanguage === "system" ? this.readSystemLocale() : previous.systemLocale;
      const resolvedLanguage = resolveLanguage(settings.uiLanguage, systemLocale);
      if (settings.uiLanguage !== previous.preference || resolvedLanguage !== previous.resolvedLanguage || systemLocale !== previous.systemLocale) {
        this.snapshot = { preference: settings.uiLanguage, systemLocale, resolvedLanguage, revision: previous.revision + 1 };
        this.deps.onLanguage({ ...this.snapshot });
      }
      if (settings.autoUpdate !== before.autoUpdate) this.deps.onAutoUpdateChanged();
      if (settings.engineAutoUpdate !== before.engineAutoUpdate) this.deps.onEngineAutoUpdateChanged();
      return { settings, language: { ...this.snapshot! } };
    });
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  private readSystemLocale(): string {
    try { return this.deps.getSystemLocale() || "en"; } catch { return "en"; }
  }
}
